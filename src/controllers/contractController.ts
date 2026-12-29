import { Response } from 'express';
import prisma from '../config/database';
import { createAuditLog } from '../services/auditService';
import { sendContractConfirmation, sendContractSubmittedForApprovalNotification } from '../services/notificationService';
import {
  unenrollManagedDeviceForContract,
  safelyEvaluateManagedDeviceForContract,
  enrollManagedDeviceForContract,
  linkManagedDeviceToContract,
  findClaimableManagedDevice,
  claimManagedDeviceForContract,
  requestManagedDeviceUnlock,
  requestStandaloneInventoryDeviceLock,
} from '../services/deviceControlPolicyService';
import { evaluateContractSubmissionGuardrails } from '../services/contractReviewService';
import { PENALTY_KIND, recomputePenaltyOutstanding, clearPenaltiesOnContractClose, OWED_PENALTY_WHERE } from '../services/penaltyService';
import { AuthenticatedRequest, AdminUserPayload, PaymentFrequency } from '../types';
import bcrypt from 'bcryptjs';
import {
  generateContractNumber,
  calculateInstallmentSchedule,
  calculateEndDate,
  getNextDueDate,
  isOverdue,
  calculatePenalty,
  sanitizePhoneNumber,
  roundMoney as roundMoneyShared,
  penaltyPercentageProblem,
  MAX_PENALTY_PERCENTAGE,
} from '../utils/helpers';
import { uploadToSupabase, deleteFromSupabase } from '../services/storageService';
import { hasAnyPermission, hasPermission, PERMISSIONS } from '../constants/permissions';
import { resolveContractScope, applyCreatorScope, scopeAllows } from '../services/scopeService';
import { isSellingAgentRole } from '../constants/roles';
import { notifyPayTrigger } from '../services/payTrigger/events';
import { getTemporaryUnlockOffer } from '../services/paidUnlockService';

async function canViewAnyContract(adminUser: AdminUserPayload | undefined, contractCreatedById: string | null | undefined): Promise<boolean> {
  const scope = await resolveContractScope(adminUser);
  return scopeAllows(scope, contractCreatedById);
}

type ContractCreateDeviceUnlockStatus = 'skipped' | 'succeeded' | 'pending';

interface ContractCreateDeviceUnlockResult {
  requested: boolean;
  attempted: boolean;
  status: ContractCreateDeviceUnlockStatus;
  message: string;
  dryRun?: boolean;
  transactionId?: string | null;
  via?: 'existing_contract_device' | 'linked_standalone_device' | 'auto_enrolled_contract_device' | 'awaiting_approval_enrollment';
}

function isTruthyFormValue(value: unknown): boolean {
  return value === true || value === 'true' || value === '1' || value === 1;
}

async function handleContractCreateDeviceUnlock(options: {
  contractId: string;
  inventoryItemId: string;
  contractStatus: string;
  unlockRequested: boolean;
  inventoryWasLocked: boolean;
}): Promise<{
  deviceUnlock: ContractCreateDeviceUnlockResult;
  enrollmentHandled: boolean;
  skipAutoEnroll: boolean;
}> {
  const {
    contractId,
    inventoryItemId,
    contractStatus,
    unlockRequested,
    inventoryWasLocked,
  } = options;

  if (!unlockRequested) {
    return {
      deviceUnlock: {
        requested: false,
        attempted: false,
        status: 'skipped',
        message: 'Unlock not requested during contract creation.',
      },
      enrollmentHandled: false,
      skipAutoEnroll: false,
    };
  }

  if (!inventoryWasLocked) {
    return {
      deviceUnlock: {
        requested: true,
        attempted: false,
        status: 'skipped',
        message: 'Unlock skipped because the device was not locked when the contract was created.',
      },
      enrollmentHandled: false,
      skipAutoEnroll: false,
    };
  }

  let enrollmentHandled = false;
  let skipAutoEnroll = false;
  let via: ContractCreateDeviceUnlockResult['via'] = 'existing_contract_device';

  try {
    const standaloneManagedDevice = await findClaimableManagedDevice(inventoryItemId, contractId);

    if (standaloneManagedDevice?.id && standaloneManagedDevice.contractId !== contractId) {
      try {
        await claimManagedDeviceForContract(inventoryItemId, contractId);
        via = 'linked_standalone_device';
      } catch (linkError) {
        console.error(`Failed to link standalone managed device to contract ${contractId}:`, linkError);
      }
    }

    const contractManagedDevice = await prisma.managedDevice.findUnique({
      where: { contractId },
      select: { id: true },
    });

    if (!contractManagedDevice) {
      if (contractStatus !== 'ACTIVE') {
        return {
          deviceUnlock: {
            requested: true,
            attempted: false,
            status: 'pending',
            message: 'Contract created. Unlock will wait until the device is enrolled after approval.',
            via: 'awaiting_approval_enrollment',
          },
          enrollmentHandled,
          skipAutoEnroll,
        };
      }

      await enrollManagedDeviceForContract(contractId, {});
      enrollmentHandled = true;
      skipAutoEnroll = true;
      via = 'auto_enrolled_contract_device';
    } else {
      skipAutoEnroll = true;
    }

    const result = await requestManagedDeviceUnlock(contractId, 'Device unlocked on contract creation.');
    if (result.success || result.dryRun) {
      return {
        deviceUnlock: {
          requested: true,
          attempted: true,
          status: 'succeeded',
          message: result.dryRun
            ? 'Device unlock simulated during contract creation.'
            : 'Device unlocked during contract creation.',
          dryRun: result.dryRun,
          transactionId: result.transactionId || null,
          via,
        },
        enrollmentHandled,
        skipAutoEnroll,
      };
    }

    await safelyEvaluateManagedDeviceForContract(contractId);

    return {
      deviceUnlock: {
        requested: true,
        attempted: true,
        status: 'pending',
        message: 'Unlock requested during contract creation and will continue retrying.',
        dryRun: result.dryRun,
        transactionId: result.transactionId || null,
        via,
      },
      enrollmentHandled,
      skipAutoEnroll,
    };
  } catch (error: any) {
    console.error(`Contract-create Knox unlock failed for contract ${contractId}:`, error);

    if (error?.message !== 'Managed device not found for contract') {
      await safelyEvaluateManagedDeviceForContract(contractId);
    }

    return {
      deviceUnlock: {
        requested: true,
        attempted: error?.message !== 'Managed device not found for contract',
        status: 'pending',
        message: contractStatus !== 'ACTIVE' && error?.message === 'Managed device not found for contract'
          ? 'Contract created. Unlock will wait until the device is enrolled after approval.'
          : 'Contract created. Unlock is pending while Knox finishes syncing the device.',
        via: contractStatus !== 'ACTIVE' && error?.message === 'Managed device not found for contract'
          ? 'awaiting_approval_enrollment'
          : via,
      },
      enrollmentHandled,
      skipAutoEnroll,
    };
  }
}

export async function createContractPreflight(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      customerId,
      inventoryItemId,
      totalPrice,
      depositAmount,
      totalInstallments,
      startDate,
      paymentMethod,
      mobileMoneyNumber,
    } = req.body;

    if (!customerId || !inventoryItemId || totalPrice === undefined || depositAmount === undefined) {
      res.status(400).json({ error: 'customerId, inventoryItemId, totalPrice, and depositAmount are required' });
      return;
    }

    const assessment = await evaluateContractSubmissionGuardrails({
      customerId: String(customerId),
      inventoryItemId: String(inventoryItemId),
      totalPrice: Number(totalPrice),
      depositAmount: Number(depositAmount),
      totalInstallments: totalInstallments !== undefined ? Number(totalInstallments) : undefined,
      startDate: startDate ? new Date(startDate) : undefined,
      paymentMethod: paymentMethod ? String(paymentMethod) : null,
      mobileMoneyNumber: mobileMoneyNumber ? String(mobileMoneyNumber) : null,
      agentId: req.user!.id,
      agentRole: (req.user as any)?.role,
    });

    res.json(assessment);
  } catch (error: any) {
    console.error('createContractPreflight error:', error);
    const detail = error?.message || String(error);
    res.status(500).json({ error: 'Failed to evaluate contract guardrails', detail });
  }
}

// Create hire purchase contract (Admin only)
export async function createContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      customerId,
      inventoryItemId,
      totalPrice,
      depositAmount,
      paymentFrequency,
      totalInstallments,
      gracePeriodDays = 0,
      penaltyPercentage = 0,
      startDate,
      paymentMethod,
      mobileMoneyNetwork,
      mobileMoneyNumber,
      lockStatus,
      unlockOnContract,
      registeredUnder,
    } = req.body;

    // Validate required fields
    if (!customerId || !inventoryItemId || !totalPrice || depositAmount === undefined || !paymentFrequency || !totalInstallments) {
      res.status(400).json({ error: 'Missing required fields' });
      return;
    }

    const penaltyProblem = penaltyPercentageProblem(penaltyPercentage);
    if (penaltyProblem) {
      res.status(400).json({ error: penaltyProblem });
      return;
    }

    // Every new contract must carry a mobile money number so the customer can pay
    // from the app. Contracts created before this rule may still have none, and
    // updateContract deliberately keeps allowing them to be cleared.
    if (!mobileMoneyNetwork || !mobileMoneyNumber) {
      res.status(400).json({ error: 'Mobile money network and phone number are required' });
      return;
    }

    if (!/^0[235][0-9]{8}$/.test(String(mobileMoneyNumber).replace(/\s/g, ''))) {
      res.status(400).json({ error: 'Invalid mobile money number. Expected a 10-digit number, e.g. 0241234567' });
      return;
    }

    // Validate payment method if provided
    if (paymentMethod) {
      const validPaymentMethods = ['HUBTEL_REGULAR', 'HUBTEL_DIRECT_DEBIT', 'MANUAL', 'CASH'];
      if (!validPaymentMethods.includes(paymentMethod)) {
        res.status(400).json({ error: 'Invalid payment method' });
        return;
      }

      // Validate network
      if (mobileMoneyNetwork) {
        const validNetworks = ['MTN', 'VODAFONE', 'TELECEL', 'AIRTELTIGO'];
        if (!validNetworks.includes(mobileMoneyNetwork.toUpperCase())) {
          res.status(400).json({ error: 'Invalid mobile money network' });
          return;
        }

        // AirtelTigo not supported for direct debit
        if (paymentMethod === 'HUBTEL_DIRECT_DEBIT' && mobileMoneyNetwork.toUpperCase() === 'AIRTELTIGO') {
          res.status(400).json({ error: 'AirtelTigo does not support Direct Debit' });
          return;
        }
      }
    }

    // Validate payment frequency
    if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(paymentFrequency)) {
      res.status(400).json({ error: 'Invalid payment frequency' });
      return;
    }

    // Validate customer exists
    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
    });
    if (!customer) {
      res.status(400).json({ error: 'Customer not found' });
      return;
    }
    if (!customer.id_uuid) {
      res.status(500).json({ error: 'Customer UUID missing. Please contact support.' });
      return;
    }

    // Validate inventory item is available
    const inventoryItem = await prisma.inventoryItem.findUnique({
      where: { id: inventoryItemId },
      include: { product: true },
    });

    if (!inventoryItem) {
      res.status(400).json({ error: 'Inventory item not found' });
      return;
    }

    if (inventoryItem.status !== 'AVAILABLE') {
      res.status(400).json({ error: 'Inventory item is not available' });
      return;
    }

    const creatorRole = (req.user as any)?.role as string;

    // Agents sell on daily or weekly collections only. The form hides monthly
    // for them, but the form is bypassable — this is what enforces it.
    if (isSellingAgentRole(creatorRole) && paymentFrequency === 'MONTHLY') {
      res.status(403).json({ error: 'Agents cannot create monthly contracts. Choose daily or weekly collections.' });
      return;
    }

    // Enforce agent assignment: admins can use any device; only the assigned agent is restricted
    if (isSellingAgentRole(creatorRole) && inventoryItem.assignedAgentId && inventoryItem.assignedAgentId !== req.user!.id) {
      res.status(403).json({ error: 'This device is assigned to a different agent and cannot be used for this contract.' });
      return;
    }

    const inventoryWasLocked = inventoryItem.lockStatus === 'LOCKED';
    const unlockRequested = isTruthyFormValue(unlockOnContract);
    // Agents cannot unlock a pre-locked device at contract creation — the device stays locked
    // until the agent has remitted the deposit amount to the company.
    const shouldUnlockLockedDeviceOnCreate = unlockRequested && inventoryWasLocked && !isSellingAgentRole(creatorRole);

    const guardrails = await evaluateContractSubmissionGuardrails({
      customerId,
      inventoryItemId,
      totalPrice: Number(totalPrice),
      depositAmount: Number(depositAmount),
      totalInstallments: Number(totalInstallments),
      startDate: startDate ? new Date(startDate) : undefined,
      paymentMethod: paymentMethod || null,
      mobileMoneyNumber: mobileMoneyNumber || null,
      agentId: req.user!.id,
      agentRole: creatorRole,
    });

    if (guardrails.blockers.length > 0) {
      res.status(400).json({
        error: 'Contract submission is blocked until the highlighted issues are resolved.',
        guardrails,
      });
      return;
    }

    // Grace period is 0 — device locks the day after due date
    const fixedGracePeriodDays = 0;

    // Start date is always today + 7 days — fixed business rule
    const defaultStartDate = new Date();
    defaultStartDate.setDate(defaultStartDate.getDate() + 7);
    const contractStartDate = startDate ? new Date(startDate) : defaultStartDate;

    // Calculate finance amount and installment amount
    const financeAmount = Number(totalPrice) - Number(depositAmount);
    const installmentAmount = Math.ceil((financeAmount / totalInstallments) * 100) / 100;

    // Generate contract number
    let contractNumber = generateContractNumber();
    let exists = await prisma.hirePurchaseContract.findUnique({ where: { contractNumber } });
    while (exists) {
      contractNumber = generateContractNumber();
      exists = await prisma.hirePurchaseContract.findUnique({ where: { contractNumber } });
    }
    const contractEndDate = calculateEndDate(
      contractStartDate,
      paymentFrequency as PaymentFrequency,
      totalInstallments
    );

    // Calculate installment schedule
    const installmentSchedule = calculateInstallmentSchedule(
      financeAmount,
      paymentFrequency as PaymentFrequency,
      totalInstallments,
      contractStartDate
    );

    // Handle signature upload
    let signatureUrl: string | null = null;
    if (req.file) {
      // Upload to Supabase Storage
      const uploadResult = await uploadToSupabase(
        req.file.buffer,
        'signatures',
        req.file.originalname
      );

      if (uploadResult.success && uploadResult.publicUrl) {
        signatureUrl = uploadResult.publicUrl;
      } else {
        console.error('Signature upload failed:', uploadResult.error);
        res.status(500).json({ error: 'Failed to upload signature' });
        return;
      }
    }

    const normalizedPhone = sanitizePhoneNumber(customer.phone);
    const shouldSetPassword = !customer.password;
    const hashedPhonePassword = shouldSetPassword ? await bcrypt.hash(normalizedPhone, 12) : null;

    // Agents create contracts that require approval before going ACTIVE
    const requiresApproval = isSellingAgentRole(creatorRole);
    const initialStatus = requiresApproval ? 'PENDING_APPROVAL' : 'ACTIVE';

    // Create contract and update inventory in a transaction
    const contract = await prisma.$transaction(async (tx) => {
      // Create the contract
      const newContract = await tx.hirePurchaseContract.create({
        data: {
          contractNumber,
          customerId_uuid: customer.id_uuid,
          totalPrice: Number(totalPrice),
          depositAmount: Number(depositAmount),
          financeAmount,
          installmentAmount,
          paymentFrequency,
          totalInstallments: Number(totalInstallments),
          gracePeriodDays: fixedGracePeriodDays,
          penaltyPercentage: Number(penaltyPercentage),
          startDate: contractStartDate,
          endDate: contractEndDate,
          outstandingBalance: financeAmount,
          totalPaid: Number(depositAmount),
          signatureUrl,
          paymentMethod: paymentMethod || 'HUBTEL_REGULAR',
          mobileMoneyNetwork: mobileMoneyNetwork ? mobileMoneyNetwork.toUpperCase() : null,
          mobileMoneyNumber: String(mobileMoneyNumber).replace(/\s/g, ''),
          createdById: req.user!.id,
          status: initialStatus,
        },
      });

      // Create installment schedule
      await tx.installmentSchedule.createMany({
        data: installmentSchedule.map(schedule => ({
          contractId: newContract.id,
          installmentNo: schedule.installmentNo,
          dueDate: schedule.dueDate,
          amount: schedule.amount,
        })),
      });

      // Agents reserve the inventory; it becomes SOLD only after approval
      await tx.inventoryItem.update({
        where: { id: inventoryItemId },
        data: {
          status: requiresApproval ? 'RESERVED' : 'SOLD',
          contractId: newContract.id,
          lockStatus: shouldUnlockLockedDeviceOnCreate ? undefined : lockStatus || undefined,
          registeredUnder: registeredUnder || undefined,
        },
      });

      // Activate customer account on first contract creation
      await tx.customer.update({
        where: { id: customer.id },
        data: {
          isActivated: true,
          activatedAt: customer.activatedAt || new Date(),
          ...(shouldSetPassword ? { password: hashedPhonePassword } : {}),
          phone: normalizedPhone,
        },
      });

      return newContract;
    });

    // Fetch complete contract with relations
    const completeContract = await prisma.hirePurchaseContract.findUnique({
      where: { id: contract.id },
      include: {
        customer: {
          select: {
            id: true,
            membershipId: true,
            firstName: true,
            lastName: true,
            phone: true,
            email: true,
          },
        },
        inventoryItem: {
          include: {
            product: true,
          },
        },
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'CREATE_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: contract.id,
      newValues: {
        contractNumber,
        customerId,
        totalPrice,
        depositAmount,
        financeAmount,
        paymentFrequency,
        totalInstallments,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    if (requiresApproval) {
      await createAuditLog({
        userId: req.user!.id,
        action: 'SUBMIT_CONTRACT_FOR_APPROVAL',
        entity: 'HirePurchaseContract',
        entityId: contract.id,
        oldValues: { status: 'DRAFT' },
        newValues: {
          status: 'PENDING_APPROVAL',
          priority: guardrails.priority,
          riskFlags: guardrails.riskFlags,
        },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
    }

    // Send notifications (non-blocking)
    if (completeContract && requiresApproval) {
      sendContractSubmittedForApprovalNotification({
        recipient: {
          firstName: completeContract.createdBy.firstName,
          lastName: completeContract.createdBy.lastName,
          email: completeContract.createdBy.email,
          phone: completeContract.createdBy.phone,
        },
        contractNumber: completeContract.contractNumber,
        customerName: `${completeContract.customer.firstName} ${completeContract.customer.lastName}`,
        priority: guardrails.priority,
      }).catch((error) => {
        console.error('Failed to send contract submission notification:', error);
      });
    } else if (completeContract) {
      sendContractConfirmation({
        customerFirstName: completeContract.customer.firstName,
        customerLastName: completeContract.customer.lastName,
        customerEmail: completeContract.customer.email || undefined,
        customerPhone: completeContract.customer.phone,
        contractNumber: completeContract.contractNumber,
        contractId: completeContract.id,
        productName: completeContract.inventoryItem?.product?.name || 'Product',
        totalPrice: completeContract.totalPrice,
        depositAmount: completeContract.depositAmount,
        installmentAmount: completeContract.installmentAmount,
        totalInstallments: completeContract.totalInstallments,
        paymentFrequency: completeContract.paymentFrequency,
        startDate: completeContract.startDate,
        endDate: completeContract.endDate,
      }).catch(error => {
        console.error('Failed to send contract confirmation:', error);
      });
    }

    // Always link an existing standalone ManagedDevice to the new contract immediately.
    // This ensures the evaluate/auto-unlock cron can find the device even when
    // unlockOnContract=false or the device was not locked at creation time.
    if (completeContract) {
      // Also takes over a resold phone's record from its ended contract.
      const standaloneMd = await findClaimableManagedDevice(inventoryItemId, completeContract.id);
      if (standaloneMd && standaloneMd.contractId !== completeContract.id) {
        try {
          await claimManagedDeviceForContract(inventoryItemId, completeContract.id, req.user?.id);
        } catch (linkErr) {
          console.error(`Failed to link standalone managed device to contract ${completeContract.contractNumber}:`, linkErr);
        }
      }
    }

    let deviceUnlock: ContractCreateDeviceUnlockResult = {
      requested: unlockRequested,
      attempted: false,
      status: 'skipped',
      message: 'Unlock not requested during contract creation.',
    };
    let enrollmentHandledDuringUnlock = false;
    let skipAutoEnroll = false;

    if (completeContract) {
      const unlockResult = await handleContractCreateDeviceUnlock({
        contractId: completeContract.id,
        inventoryItemId,
        contractStatus: completeContract.status,
        unlockRequested,
        inventoryWasLocked,
      });
      deviceUnlock = unlockResult.deviceUnlock;
      enrollmentHandledDuringUnlock = unlockResult.enrollmentHandled;
      skipAutoEnroll = unlockResult.skipAutoEnroll;
    }

    // Auto-enroll into Knox Guard for contracts that are immediately ACTIVE
    if (!requiresApproval && completeContract && !enrollmentHandledDuringUnlock && !skipAutoEnroll) {
      enrollManagedDeviceForContract(completeContract.id, {}).catch((err) => {
        console.error(`Knox Guard auto-enroll failed for contract ${completeContract.contractNumber}:`, err);
      });
    }
    if (!requiresApproval && completeContract) notifyPayTrigger(completeContract.id, 'CONTRACT_ACTIVE');


    res.status(201).json({
      ...completeContract,
      guardrails: requiresApproval ? guardrails : undefined,
      deviceUnlock,
    });
  } catch (error: any) {
    console.error('Create contract error:', error);
    const detail = error?.message || String(error);
    res.status(500).json({ error: 'Failed to create contract', detail });
  }
}

// Get all contracts (Admin)
export async function getAllContracts(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      customerId,
      search,
      hasBalance,
      includeDeviceControl,
      agentId,
    } = req.query;

    const adminUser = req.user as AdminUserPayload;
    const permissions = adminUser?.permissions ?? [];
    const canViewDeviceControl = hasAnyPermission(permissions, [
      PERMISSIONS.VIEW_DEVICE_CONTROL,
      PERMISSIONS.MANAGE_DEVICE_CONTROL,
    ]);
    const shouldIncludeDeviceControl =
      String(includeDeviceControl).toLowerCase() === 'true' && canViewDeviceControl;

    // Agents see only contracts they created; customer service officers see
    // those created by their assigned agents.
    const where: Record<string, unknown> = {};
    const contractScope = await resolveContractScope(adminUser);
    applyCreatorScope(where, contractScope);

    // A cluster leader drilling into one of their agents. Narrowing happens on
    // top of the scope above, never instead of it — an agentId outside the
    // viewer's scope must return nothing rather than widen the query.
    if (agentId) {
      const requested = String(agentId);
      where.createdById = scopeAllows(contractScope, requested) ? requested : '__out_of_scope__';
    }

    if (status) where.status = status;
    // Payment screens ask for contracts that can still take money. Filtering
    // here rather than client-side keeps contracts beyond the first page from
    // being silently dropped.
    if (String(hasBalance).toLowerCase() === 'true') {
      where.outstandingBalance = { gt: 0 };
    }
    if (customerId) {
      const filterCustomer = await prisma.customer.findUnique({
        where: { id: customerId as string },
        select: { id_uuid: true },
      });
      if (filterCustomer) where.customerId_uuid = filterCustomer.id_uuid;
    }

    if (search) {
      where.OR = [
        { contractNumber: { contains: search as string, mode: 'insensitive' } },
        { customer: { membershipId: { contains: search as string, mode: 'insensitive' } } },
        { customer: { firstName: { contains: search as string, mode: 'insensitive' } } },
        { customer: { lastName: { contains: search as string, mode: 'insensitive' } } },
        { inventoryItem: { serialNumber: { contains: search as string, mode: 'insensitive' } } },
      ];
    }

    const contractInclude: any = {
      customer: {
        select: {
          id: true,
          id_uuid: true,
          membershipId: true,
          firstName: true,
          lastName: true,
          phone: true,
          photoUrl: true,
        },
      },
      inventoryItem: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
      createdBy: {
        select: { id: true, firstName: true, lastName: true, role: { select: { name: true } } },
      },
      _count: {
        select: {
          payments: true,
          installments: true,
        },
      },
    };

    if (shouldIncludeDeviceControl) {
      contractInclude.managedDevice = {
        select: {
          id: true,
          approveId: true,
          deviceUid: true,
          deviceUidType: true,
          enrollmentStatus: true,
          desiredState: true,
          actualState: true,
          isActive: true,
          lastError: true,
          lastEvaluatedAt: true,
          lastLockedAt: true,
          lastUnlockedAt: true,
          lastSyncedAt: true,
        },
      };
    }

    const [contracts, total, balanceSummary] = await Promise.all([
      prisma.hirePurchaseContract.findMany({
        where,
        include: contractInclude,
        orderBy: { createdAt: 'desc' },
        skip: (Number(page) - 1) * Number(limit),
        take: Number(limit),
      }),
      prisma.hirePurchaseContract.count({ where }),
      // Aggregated over the whole filtered set, so a paginated caller can show
      // portfolio totals without loading every contract.
      prisma.hirePurchaseContract.aggregate({
        where,
        _sum: { outstandingBalance: true },
      }),
    ]);

    res.json({
      contracts,
      summary: {
        totalOutstanding: Number((balanceSummary._sum.outstandingBalance ?? 0).toFixed(2)),
      },
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error: any) {
    console.error('Get contracts error:', error);
    const detail = error?.message || String(error);
    res.status(500).json({ error: 'Failed to fetch contracts', detail });
  }
}

// Get contract by ID
export async function getContractById(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        customer: true,
        inventoryItem: {
          include: {
            product: {
              include: { category: true },
            },
          },
        },
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
        // Everything, waived included: the contract page shows what is owed
        // and also what was cancelled and by whom, which is the point of
        // waiving rather than deleting.
        penalties: {
          orderBy: { createdAt: 'desc' },
          include: { waivedBy: { select: { firstName: true, lastName: true } } },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        hubtelPreapproval: true,
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (req.userType === 'admin') {
      const adminUser = req.user as AdminUserPayload;
      if (!(await canViewAnyContract(adminUser, contract.createdById))) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
    }

    // Check ownership for customers
    if (req.userType === 'customer' && contract.customerId_uuid !== req.user!.id) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Same figures the contract list gives, so a payment screen opened on a
    // single contract can offer exactly what is owed, late charges included.
    const penaltyOutstanding = Math.round(
      contract.penalties
        .filter((row) => row.isPaid === OWED_PENALTY_WHERE.isPaid && row.isWaived === OWED_PENALTY_WHERE.isWaived)
        .reduce((sum, row) => sum + (row.amount - row.paidAmount), 0) * 100
    ) / 100;
    res.json({
      ...contract,
      penaltyOutstanding,
      totalDue: Math.round((contract.outstandingBalance + penaltyOutstanding) * 100) / 100,
      // Paid temporary unlock: the offer, or null when there is nothing to say.
      temporaryUnlock: await getTemporaryUnlockOffer(contract.id),
    });
  } catch (error) {
    console.error('Get contract error:', error);
    res.status(500).json({ error: 'Failed to fetch contract' });
  }
}

// Get customer's contracts
export async function getCustomerContracts(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = req.user!.id;
    const customer = await prisma.customer.findFirst({
      where: { id_uuid: customerId },
      select: { id: true },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const contracts = await prisma.hirePurchaseContract.findMany({
      where: { customerId_uuid: customerId },
      include: {
        inventoryItem: {
          include: {
            product: true,
          },
        },
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
        // The customer is the person being charged, so they have to be able to
        // see the charges and what they add up to.
        penalties: {
          where: OWED_PENALTY_WHERE,
          select: { id: true, amount: true, paidAmount: true, reason: true, kind: true, periodDate: true },
          orderBy: { periodDate: 'asc' },
        },
        _count: {
          select: { payments: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate next payment for each contract
    const contractsWithNextPayment = await Promise.all(contracts.map(async contract => {
      const nextInstallment = contract.installments.find(
        i => i.status === 'PENDING' || i.status === 'PARTIAL' || i.status === 'OVERDUE'
      );

      // Penalties sit outside outstandingBalance, which is derived from
      // totalPrice. A customer whose installments are settled but whose
      // charges are not still owes money — and before this the portal filtered
      // that contract out of the payment screen entirely, leaving them locked
      // out of the phone and of the only page that could unlock it.
      const penaltyOutstanding = Math.round(
        contract.penalties.reduce((sum, row) => sum + (row.amount - row.paidAmount), 0) * 100
      ) / 100;

      return {
        ...contract,
        penaltyOutstanding,
        totalDue: Math.round((contract.outstandingBalance + penaltyOutstanding) * 100) / 100,
        nextPayment: nextInstallment ? {
          installmentNo: nextInstallment.installmentNo,
          dueDate: nextInstallment.dueDate,
          amount: nextInstallment.amount - nextInstallment.paidAmount,
          isOverdue: isOverdue(nextInstallment.dueDate, contract.gracePeriodDays),
        } : penaltyOutstanding > 0 ? {
          // Nothing left on the schedule, but charges remain — so the portal
          // still has an amount to put in front of them.
          installmentNo: null,
          dueDate: null,
          amount: penaltyOutstanding,
          isOverdue: true,
          isPenaltyOnly: true,
        } : null,
        // Paid temporary unlock: the offer, or null when there is nothing to say.
        temporaryUnlock: await getTemporaryUnlockOffer(contract.id),
      };
    }));

    res.json({ contracts: contractsWithNextPayment });
  } catch (error) {
    console.error('Get customer contracts error:', error);
    res.status(500).json({ error: 'Failed to fetch contracts' });
  }
}

// Update overdue installments (should be run as a scheduled job)
export async function updateOverdueInstallments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const activeContracts = await prisma.hirePurchaseContract.findMany({
      where: { status: 'ACTIVE' },
      include: {
        installments: {
          where: {
            status: { in: ['PENDING', 'PARTIAL'] },
          },
        },
      },
    });

    let updatedCount = 0;
    let penaltiesApplied = 0;

    for (const contract of activeContracts) {
      for (const installment of contract.installments) {
        if (isOverdue(installment.dueDate, contract.gracePeriodDays) && installment.status !== 'OVERDUE') {
          await prisma.installmentSchedule.update({
            where: { id: installment.id },
            data: { status: 'OVERDUE' },
          });
          updatedCount++;

          // Apply penalty if configured — never at a rate above the limit,
          // which can only be a data-entry mistake.
          if (contract.penaltyPercentage > 0 && contract.penaltyPercentage <= MAX_PENALTY_PERCENTAGE) {
            const remainingAmount = installment.amount - installment.paidAmount;
            const penaltyAmount = calculatePenalty(remainingAmount, contract.penaltyPercentage);
            const penaltyReason = `Late payment penalty for installment #${installment.installmentNo}`;

            // Same dedupe key as the scheduled job in notificationScheduler,
            // which does this identical work — either path can run first and
            // the unique index stops the second from charging twice.
            const dedupeKey = `late:${contract.id}:${installment.id}`;
            const existingPenalty = await prisma.penalty.findFirst({
              where: { contractId: contract.id, isPaid: false, OR: [{ dedupeKey }, { reason: penaltyReason }] },
            });

            if (existingPenalty) {
              continue;
            }

            await prisma.penalty.create({
              data: {
                contractId: contract.id,
                amount: penaltyAmount,
                reason: penaltyReason,
                kind: PENALTY_KIND.LATE_INSTALLMENT,
                dedupeKey,
                periodDate: installment.dueDate,
              },
            });

            // Not added to outstandingBalance: that field is recomputed as
            // totalPrice - totalPaid on every payment, so the increment this
            // used to do was wiped out by the customer's next payment.
            await recomputePenaltyOutstanding(contract.id);

            penaltiesApplied++;
          }
        }
      }
    }

    res.json({
      message: 'Overdue check completed',
      updatedInstallments: updatedCount,
      penaltiesApplied,
    });
  } catch (error) {
    console.error('Update overdue installments error:', error);
    res.status(500).json({ error: 'Failed to update overdue installments' });
  }
}

// Update contract (Admin only)
export async function updateContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { gracePeriodDays, penaltyPercentage, paymentMethod, mobileMoneyNetwork, mobileMoneyNumber } = req.body;

    if (penaltyPercentage !== undefined && penaltyPercentage !== null && penaltyPercentage !== '') {
      const penaltyProblem = penaltyPercentageProblem(penaltyPercentage);
      if (penaltyProblem) {
        res.status(400).json({ error: penaltyProblem });
        return;
      }
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        customer: true,
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    // Prepare update data
    const updateData: any = {};

    if (gracePeriodDays !== undefined) {
      updateData.gracePeriodDays = Number(gracePeriodDays);
    }

    if (penaltyPercentage !== undefined) {
      updateData.penaltyPercentage = Number(penaltyPercentage);
    }

    // Track if switching to Direct Debit
    let switchingToDirectDebit = false;
    let preapprovalDetails: null | Record<string, unknown> = null;

    if (paymentMethod !== undefined) {
      // Handle "NO_PREFERENCE" as null
      if (paymentMethod === 'NO_PREFERENCE') {
        updateData.paymentMethod = null;
        updateData.mobileMoneyNetwork = null;
        updateData.mobileMoneyNumber = null;
      } else {
        updateData.paymentMethod = paymentMethod;

        // If switching to Hubtel, require network and number
        if (paymentMethod === 'HUBTEL_MOMO' || paymentMethod === 'HUBTEL_DIRECT_DEBIT') {
          if (!mobileMoneyNetwork || !mobileMoneyNumber) {
            res.status(400).json({
              error: 'Mobile money network and number are required for Hubtel payment method'
            });
            return;
          }
          updateData.mobileMoneyNetwork = mobileMoneyNetwork.toUpperCase();
          updateData.mobileMoneyNumber = mobileMoneyNumber;

          // Check if switching to Direct Debit
          if (paymentMethod === 'HUBTEL_DIRECT_DEBIT' && contract.paymentMethod !== 'HUBTEL_DIRECT_DEBIT') {
            switchingToDirectDebit = true;

            // Validate network supports Direct Debit
            const validDirectDebitNetworks = ['MTN', 'VODAFONE', 'TELECEL'];
            if (!validDirectDebitNetworks.includes(mobileMoneyNetwork.toUpperCase())) {
              res.status(400).json({
                error: 'Direct Debit only supports MTN, VODAFONE, and TELECEL networks'
              });
              return;
            }

            // Check if customer already has an approved preapproval for this network
            const { formatPhoneForHubtel, initiatePreapproval } = require('../services/hubtelService');
            const formattedPhone = formatPhoneForHubtel(mobileMoneyNumber);

            const existingPreapproval = await prisma.hubtelPreapproval.findFirst({
              where: {
                customerId_uuid: contract.customerId_uuid,
                customerMsisdn: formattedPhone,
                status: 'APPROVED',
              },
            });

            if (existingPreapproval) {
              // Link the existing preapproval to the contract
              updateData.hubtelPreapprovalId = existingPreapproval.id;
              preapprovalDetails = {
                status: 'ALREADY_APPROVED',
                preapprovalId: existingPreapproval.id,
                message: 'Contract linked to existing approved preapproval',
              };
            } else {
              // Initiate new preapproval
              try {
                const clientReferenceId = `PREAPPR-${Date.now()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

                const preapprovalResponse = await initiatePreapproval({
                  customerId: contract.customerId_uuid,
                  customerPhone: mobileMoneyNumber,
                  network: mobileMoneyNetwork.toUpperCase(),
                  clientReferenceId,
                });

                preapprovalDetails = {
                  status: 'INITIATED',
                  clientReferenceId: preapprovalResponse.clientReferenceId,
                  hubtelPreapprovalId: preapprovalResponse.hubtelPreapprovalId,
                  verificationType: preapprovalResponse.verificationType,
                  otpPrefix: preapprovalResponse.otpPrefix,
                  message: preapprovalResponse.verificationType === 'USSD'
                    ? 'Customer will receive USSD prompt on their phone'
                    : 'Customer will receive OTP via SMS',
                };

                // Link the newly created preapproval to the contract
                const newPreapproval = await prisma.hubtelPreapproval.findUnique({
                  where: { clientReferenceId: preapprovalResponse.clientReferenceId },
                });
                if (newPreapproval) {
                  updateData.hubtelPreapprovalId = newPreapproval.id;
                }

                // Create audit log for preapproval
                await createAuditLog({
                  userId: req.user!.id,
                  action: 'INITIATE_PREAPPROVAL_ON_CONTRACT_AMENDMENT',
                  entity: 'HubtelPreapproval',
                  entityId: clientReferenceId,
                  newValues: {
                    contractId: id,
                    customerId: contract.customerId_uuid,
                    network: mobileMoneyNetwork.toUpperCase(),
                    clientReferenceId,
                    verificationType: preapprovalResponse.verificationType,
                  },
                  ipAddress: req.ip,
                  userAgent: req.headers['user-agent'],
                });
              } catch (preapprovalError: any) {
                console.error('Failed to initiate preapproval:', preapprovalError);
                // Don't fail the contract update, just warn about preapproval failure
                preapprovalDetails = {
                  status: 'FAILED',
                  message: `Contract updated but preapproval failed: ${preapprovalError.message}`,
                  error: preapprovalError.message,
                };
              }
            }
          }
        } else {
          // Clear mobile money details if switching away from Hubtel
          updateData.mobileMoneyNetwork = null;
          updateData.mobileMoneyNumber = null;
        }
      }
    } else if (mobileMoneyNetwork !== undefined || mobileMoneyNumber !== undefined) {
      // Allow updating mobile money details independently
      if (mobileMoneyNetwork) updateData.mobileMoneyNetwork = mobileMoneyNetwork.toUpperCase();
      if (mobileMoneyNumber) updateData.mobileMoneyNumber = mobileMoneyNumber;
    }

    const updatedContract = await prisma.hirePurchaseContract.update({
      where: { id },
      data: updateData,
    });

    // Create audit log
    await createAuditLog({
      userId: req.user!.id,
      action: 'UPDATE_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: {
        gracePeriodDays: contract.gracePeriodDays,
        penaltyPercentage: contract.penaltyPercentage,
        paymentMethod: contract.paymentMethod,
        mobileMoneyNetwork: contract.mobileMoneyNetwork,
        mobileMoneyNumber: contract.mobileMoneyNumber,
      },
      newValues: updateData,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    const response: any = {
      message: 'Contract updated successfully',
      contract: updatedContract,
    };

    // Include preapproval details if Direct Debit was initiated
    if (switchingToDirectDebit && preapprovalDetails) {
      response.preapproval = preapprovalDetails;
    }

    res.json(response);
  } catch (error) {
    console.error('Update contract error:', error);
    res.status(500).json({ error: 'Failed to update contract' });
  }
}

// Cancel contract (Admin only)
export async function cancelContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: { inventoryItem: true },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status !== 'ACTIVE') {
      res.status(400).json({ error: 'Only active contracts can be cancelled' });
      return;
    }

    await prisma.$transaction(async (tx) => {
      // Update contract status
      await tx.hirePurchaseContract.update({
        where: { id },
        data: { status: 'CANCELLED' },
      });

      // Return inventory item to available if it exists
      if (contract.inventoryItem) {
        await tx.inventoryItem.update({
          where: { id: contract.inventoryItem.id },
          data: {
            status: 'AVAILABLE',
            contractId: null,
          },
        });
      }

      // Cancel any outstanding agent deposit ledger entry for this contract
      await tx.agentDepositLedger.updateMany({
        where: { contractId: id, status: 'PENDING' },
        data: { status: 'CANCELLED' },
      });

      // Nothing is being collected on a cancelled contract, so its penalties
      // stop being owed. Left standing, the cached total kept reporting money
      // due on a dead contract and surfaced in the defaulters report.
      await clearPenaltiesOnContractClose(id, req.user!.id, 'Contract cancelled', tx);
    });

    // Unenroll device from Knox Guard (non-blocking — same pattern as write-off)
    unenrollManagedDeviceForContract(id, `Contract cancelled: ${reason?.trim() || 'No reason provided'}`).catch((knoxError) => {
      console.error(`Knox Guard unenrollment failed for cancelled contract ${id}:`, knoxError);
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'CANCEL_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: { status: contract.status },
      newValues: { status: 'CANCELLED', reason: reason || null },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({ message: 'Contract cancelled successfully' });
  } catch (error) {
    console.error('Cancel contract error:', error);
    res.status(500).json({ error: 'Failed to cancel contract' });
  }
}

// Write off contract — mark unrecoverable debt, release device, preserve payment history
export async function writeOffContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { reason } = req.body as { reason?: string };

    if (!reason?.trim()) {
      res.status(400).json({ error: 'A write-off reason is required.' });
      return;
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: { inventoryItem: true, managedDevice: true },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    const eligibleStatuses = ['ACTIVE', 'DEFAULTED'];
    if (!eligibleStatuses.includes(contract.status)) {
      res.status(400).json({
        error: `Only active or defaulted contracts can be written off. Current status: ${contract.status}`,
      });
      return;
    }

    const now = new Date();

    await prisma.$transaction(async (tx) => {
      // Mark contract as written off
      await tx.hirePurchaseContract.update({
        where: { id },
        data: {
          status: 'WRITTEN_OFF',
          writeOffReason: reason.trim(),
          writtenOffAt: now,
          writtenOffById: req.user!.id,
        },
      });

      // Mark all remaining PENDING/OVERDUE/PARTIAL installments as written off
      await tx.installmentSchedule.updateMany({
        where: {
          contractId: id,
          status: { in: ['PENDING', 'OVERDUE', 'PARTIAL'] },
        },
        data: { status: 'WRITTEN_OFF' },
      });

      // Writing off the principal while still carrying the late charges on it
      // would be incoherent.
      await clearPenaltiesOnContractClose(id, req.user!.id, 'Contract written off', tx);

      // Detach the Knox-managed device — the customer defaulted, this isn't a
      // completed sale, so it must not be treated like one. Deleting it (rather
      // than just unlocking) lets requestStandaloneInventoryDeviceLock below
      // re-enroll it fresh, exactly like a device that was never assigned.
      // Queued retry commands against it must go first — same foreign key
      // constraint as nullify.
      if (contract.managedDevice) {
        await tx.managedDeviceCommand.deleteMany({ where: { managedDeviceId: contract.managedDevice.id } });
        await tx.managedDevice.delete({ where: { id: contract.managedDevice.id } });
      }

      // Return inventory item to available so it can be re-used or repossessed
      if (contract.inventoryItem) {
        await tx.inventoryItem.update({
          where: { id: contract.inventoryItem.id },
          data: { status: 'AVAILABLE', contractId: null },
        });
      }
    });

    // Audit log
    await createAuditLog({
      userId: req.user!.id,
      action: 'WRITE_OFF_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: { status: contract.status, outstandingBalance: contract.outstandingBalance },
      newValues: { status: 'WRITTEN_OFF', reason: reason.trim(), writtenOffAt: now },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Re-lock the device standalone — the customer defaulted, so it goes back
    // to the same locked, unassigned state as a freshly uploaded device, not
    // unlocked as if the sale had completed.
    if (contract.inventoryItem) {
      try {
        // No custom message — defaults to the standard standalone lockscreen
        // ("not yet linked to an active hire purchase contract"), same as a
        // freshly uploaded, unassigned device.
        await requestStandaloneInventoryDeviceLock(contract.inventoryItem.id);
      } catch (knoxError) {
        console.error(`Knox Guard standalone lock failed for written-off contract ${id}:`, knoxError);
      }
    }

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({
      message: 'Contract written off successfully.',
      contractId: id,
      writtenOffAt: now,
    });
  } catch (error) {
    console.error('Write-off contract error:', error);
    res.status(500).json({ error: 'Failed to write off contract' });
  }
}

// Transfer ownership (when fully paid)
export async function transferOwnership(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.outstandingBalance > 0) {
      res.status(400).json({ error: 'Cannot transfer ownership until fully paid' });
      return;
    }

    if (contract.ownershipTransferred) {
      res.status(400).json({ error: 'Ownership already transferred' });
      return;
    }

    await prisma.hirePurchaseContract.update({
      where: { id },
      data: {
        ownershipTransferred: true,
        status: 'COMPLETED',
        completedAt: contract.completedAt ?? new Date(),
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'TRANSFER_OWNERSHIP',
      entity: 'HirePurchaseContract',
      entityId: id,
      newValues: { ownershipTransferred: true, status: 'COMPLETED' },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Release device from Knox Guard management now that contract is complete
    try {
      await unenrollManagedDeviceForContract(id, 'Contract completed — ownership transferred to customer.');
    } catch (knoxError) {
      console.error(`Knox Guard unenrollment failed for contract ${id}:`, knoxError);
    }

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({ message: 'Ownership transferred successfully' });
  } catch (error) {
    console.error('Transfer ownership error:', error);
    res.status(500).json({ error: 'Failed to transfer ownership' });
  }
}

// Delete contract (Admin only - only if no payments received)
export async function deleteContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        payments: true,
        inventoryItem: true,
        _count: {
          select: { payments: true },
        },
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    // Check if contract has received any payments
    if (contract._count.payments > 0) {
      res.status(400).json({
        error: 'Cannot delete contract that has received payments',
        paymentsCount: contract._count.payments,
      });
      return;
    }

    // Delete signature from Supabase if it exists
    if (contract.signatureUrl) {
      await deleteFromSupabase(contract.signatureUrl);
    }

    await prisma.$transaction(async (tx) => {
      // Delete related installment schedules
      await tx.installmentSchedule.deleteMany({
        where: { contractId: id },
      });

      // Delete the contract
      await tx.hirePurchaseContract.delete({
        where: { id },
      });

      // Return inventory item to available if it exists
      if (contract.inventoryItem) {
        await tx.inventoryItem.update({
          where: { id: contract.inventoryItem.id },
          data: {
            status: 'AVAILABLE',
            contractId: null,
          },
        });
      }
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'DELETE_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: {
        contractNumber: contract.contractNumber,
        customerId: contract.customerId_uuid,
        totalPrice: contract.totalPrice,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ message: 'Contract deleted successfully' });
  } catch (error) {
    console.error('Delete contract error:', error);
    res.status(500).json({ error: 'Failed to delete contract' });
  }
}

// Nullify contract — wipes all records and frees the device
export async function nullifyContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        installments: true,
        payments: true,
        penalties: true,
        agentLedger: true,
        managedDevice: true,
        inventoryItem: true,
        hubtelPreapproval: true,
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status === 'COMPLETED') {
      res.status(400).json({ error: 'Cannot nullify a completed contract' });
      return;
    }

    // Nullify is for a customer backing out before there's anything real to
    // preserve — either the contract never got approved, or no payment has
    // been recorded against it yet. Once both have happened, use Cancel or
    // Write-off instead so the payment history isn't destroyed.
    const isUnapproved = contract.status === 'PENDING_APPROVAL' || contract.status === 'REVISION_REQUESTED';
    const hasPayments = contract.payments.length > 0;
    if (!isUnapproved && hasPayments) {
      res.status(400).json({
        error: 'Cannot nullify an approved contract that already has recorded payments. Use Cancel or Write-off instead to preserve the payment history.',
      });
      return;
    }

    // Delete signature from Supabase if it exists
    if (contract.signatureUrl) {
      try { await deleteFromSupabase(contract.signatureUrl); } catch (_) {}
    }

    await prisma.$transaction(async (tx) => {
      // Delete penalties
      if (contract.penalties.length > 0) {
        await tx.penalty.deleteMany({ where: { contractId: id } });
      }

      // Delete payment transactions
      if (contract.payments.length > 0) {
        await tx.paymentTransaction.deleteMany({ where: { contractId: id } });
      }

      // Delete installment schedules
      await tx.installmentSchedule.deleteMany({ where: { contractId: id } });

      // Detach and delete managed Knox device, including any queued retry
      // commands against it — same foreign key issue as the agent ledger
      // below: the device can't be deleted while ManagedDeviceCommand rows
      // still reference it (the retry queue added today creates these).
      if (contract.managedDevice) {
        await tx.managedDeviceCommand.deleteMany({ where: { managedDeviceId: contract.managedDevice.id } });
        await tx.managedDevice.delete({ where: { id: contract.managedDevice.id } });
      }

      // Delete agent ledger entry, including any remittance attempts against
      // it (successful or FAILED) — the ledger can't be deleted while those
      // AgentDepositPayment rows still reference it.
      if (contract.agentLedger) {
        await tx.agentDepositPayment.deleteMany({ where: { ledgerEntryId: contract.agentLedger.id } });
        await tx.agentDepositLedger.delete({ where: { id: contract.agentLedger.id } });
      }

      // Delete Hubtel preapproval if linked
      if (contract.hubtelPreapproval) {
        await tx.hubtelPreapproval.delete({ where: { id: contract.hubtelPreapproval.id } });
      }

      // Delete the contract itself
      await tx.hirePurchaseContract.delete({ where: { id } });

      // Free the inventory item
      if (contract.inventoryItem) {
        await tx.inventoryItem.update({
          where: { id: contract.inventoryItem.id },
          data: { status: 'AVAILABLE', contractId: null },
        });
      }
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'NULLIFY_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: {
        contractNumber: contract.contractNumber,
        customerId: contract.customerId_uuid,
        totalPrice: contract.totalPrice,
        paymentsDeleted: contract.payments.length,
        installmentsDeleted: contract.installments.length,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Re-lock the device standalone — back to the same locked, unassigned
    // state as a freshly uploaded device, not left unlocked.
    if (contract.inventoryItem) {
      try {
        // No custom message — defaults to the standard standalone lockscreen
        // ("not yet linked to an active hire purchase contract"), same as a
        // freshly uploaded, unassigned device.
        await requestStandaloneInventoryDeviceLock(contract.inventoryItem.id);
      } catch (knoxError) {
        console.error(`Knox Guard standalone lock failed for nullified contract ${id}:`, knoxError);
      }
    }

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({
      message: `Contract ${contract.contractNumber} has been nullified`,
      deleted: {
        payments: contract.payments.length,
        installments: contract.installments.length,
        penalties: contract.penalties.length,
        knoxDevice: !!contract.managedDevice,
        agentLedger: !!contract.agentLedger,
      },
    });
  } catch (error) {
    console.error('Nullify contract error:', error);
    res.status(500).json({ error: 'Failed to nullify contract' });
  }
}

// Reschedule installments
export async function rescheduleInstallments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { newStartDate } = req.body;

    if (!newStartDate) {
      res.status(400).json({ error: 'New start date is required' });
      return;
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status !== 'ACTIVE') {
      res.status(400).json({ error: 'Can only reschedule installments for active contracts' });
      return;
    }

    // Check if any installments have been paid
    const paidInstallments = contract.installments.filter(i => i.status === 'PAID' || i.paidAmount > 0);
    if (paidInstallments.length > 0) {
      res.status(400).json({
        error: 'Cannot reschedule installments when payments have already been made. Only unpaid installments can be rescheduled.'
      });
      return;
    }

    // Calculate new schedule
    const startDate = new Date(newStartDate);
    const newInstallmentSchedule = calculateInstallmentSchedule(
      contract.financeAmount,
      contract.paymentFrequency as PaymentFrequency,
      contract.totalInstallments,
      startDate
    );

    // Update all installments with new dates
    await Promise.all(
      contract.installments.map((installment, index) =>
        prisma.installmentSchedule.update({
          where: { id: installment.id },
          data: {
            dueDate: newInstallmentSchedule[index].dueDate,
          },
        })
      )
    );

    // Update contract dates
    const newEndDate = newInstallmentSchedule[newInstallmentSchedule.length - 1].dueDate;
    await prisma.hirePurchaseContract.update({
      where: { id },
      data: {
        startDate,
        endDate: newEndDate,
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'RESCHEDULE_INSTALLMENTS',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues: {
        startDate: contract.startDate,
        endDate: contract.endDate,
      },
      newValues: {
        startDate,
        endDate: newEndDate,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({
      message: 'Installments rescheduled successfully',
      startDate,
      endDate: newEndDate,
    });
  } catch (error) {
    console.error('Reschedule installments error:', error);
    res.status(500).json({ error: 'Failed to reschedule installments' });
  }
}

// Edit individual installment
export async function editInstallment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { contractId, installmentId } = req.params;
    const { amount, dueDate } = req.body;

    if (!amount && !dueDate) {
      res.status(400).json({ error: 'Amount or due date is required' });
      return;
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id: contractId },
      include: {
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status !== 'ACTIVE') {
      res.status(400).json({ error: 'Can only edit installments for active contracts' });
      return;
    }

    const installment = contract.installments.find(i => i.id === installmentId);
    if (!installment) {
      res.status(404).json({ error: 'Installment not found' });
      return;
    }

    // Check if installment has been paid
    if (installment.status === 'PAID' || installment.paidAmount > 0) {
      res.status(400).json({
        error: 'Cannot edit paid installments'
      });
      return;
    }

    const oldValues = {
      amount: installment.amount,
      dueDate: installment.dueDate,
    };

    // Update the specific installment
    const updatedInstallment = await prisma.installmentSchedule.update({
      where: { id: installmentId },
      data: {
        ...(amount && { amount: Number(amount) }),
        ...(dueDate && { dueDate: new Date(dueDate) }),
      },
    });

    // If amount changed, recalculate remaining installments
    if (amount && Number(amount) !== installment.amount) {
      const unpaidInstallments = contract.installments.filter(
        i => i.id !== installmentId && i.status !== 'PAID' && i.paidAmount === 0 && i.installmentNo > installment.installmentNo
      );

      if (unpaidInstallments.length > 0) {
        // Calculate the difference and distribute it across remaining installments
        const amountDifference = Number(amount) - installment.amount;
        const adjustmentPerInstallment = amountDifference / unpaidInstallments.length;

        // Update remaining installments
        await Promise.all(
          unpaidInstallments.map(i =>
            prisma.installmentSchedule.update({
              where: { id: i.id },
              data: {
                amount: i.amount - adjustmentPerInstallment,
              },
            })
          )
        );
      }
    }

    // Recalculate contract totals
    const allInstallments = await prisma.installmentSchedule.findMany({
      where: { contractId },
    });

    const totalFinanceAmount = allInstallments.reduce((sum, i) => sum + i.amount, 0);
    const totalPrice = totalFinanceAmount + contract.depositAmount;

    await prisma.hirePurchaseContract.update({
      where: { id: contractId },
      data: {
        financeAmount: totalFinanceAmount,
        totalPrice,
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'EDIT_INSTALLMENT',
      entity: 'InstallmentSchedule',
      entityId: installmentId,
      oldValues,
      newValues: {
        amount: updatedInstallment.amount,
        dueDate: updatedInstallment.dueDate,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    notifyPayTrigger(contractId, 'CONTRACT_CHANGED');
    res.json({
      message: 'Installment updated successfully',
      installment: updatedInstallment,
    });
  } catch (error) {
    console.error('Edit installment error:', error);
    res.status(500).json({ error: 'Failed to edit installment' });
  }
}

// Amend contract (Admin only) — corrects mistakes after payments have begun
// Preserves all paid installments, recalculates remaining unpaid ones
export async function amendContract(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const {
      totalPrice,
      depositAmount,
      totalInstallments,
      paymentFrequency,
      penaltyPercentage,
      gracePeriodDays,
      reason,
    } = req.body;

    const hasValue = (value: unknown): boolean => value !== undefined && value !== null;
    const roundMoney = (value: number): number => Math.round(value * 100) / 100;

    if (!reason || !reason.trim()) {
      res.status(400).json({ error: 'A reason is required for contract amendments' });
      return;
    }

    if (hasValue(totalPrice)) {
      const parsedTotalPrice = Number(totalPrice);
      if (!Number.isFinite(parsedTotalPrice) || parsedTotalPrice <= 0) {
        res.status(400).json({ error: 'Total price must be greater than zero' });
        return;
      }
    }

    if (hasValue(depositAmount)) {
      const parsedDepositAmount = Number(depositAmount);
      if (!Number.isFinite(parsedDepositAmount) || parsedDepositAmount < 0) {
        res.status(400).json({ error: 'Deposit amount cannot be negative' });
        return;
      }
    }

    if (hasValue(totalInstallments)) {
      const parsedTotalInstallments = Number(totalInstallments);
      if (!Number.isInteger(parsedTotalInstallments) || parsedTotalInstallments < 1) {
        res.status(400).json({ error: 'Total installments must be a whole number greater than zero' });
        return;
      }
    }

    if (hasValue(paymentFrequency) && !['DAILY', 'WEEKLY', 'MONTHLY'].includes(String(paymentFrequency))) {
      res.status(400).json({ error: 'Invalid payment frequency' });
      return;
    }

    if (hasValue(penaltyPercentage)) {
      const penaltyProblem = penaltyPercentageProblem(penaltyPercentage);
      if (penaltyProblem) {
        res.status(400).json({ error: penaltyProblem });
        return;
      }
    }

    if (hasValue(gracePeriodDays)) {
      const parsedGracePeriodDays = Number(gracePeriodDays);
      if (!Number.isInteger(parsedGracePeriodDays) || parsedGracePeriodDays < 0) {
        res.status(400).json({ error: 'Grace period days must be a whole number that is zero or greater' });
        return;
      }
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        installments: { orderBy: { installmentNo: 'asc' } },
        payments: true,
      },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status !== 'ACTIVE') {
      res.status(400).json({ error: 'Only active contracts can be amended' });
      return;
    }

    // Separate paid vs unpaid installments
    const paidInstallments = contract.installments.filter(
      i => i.status === 'PAID' || i.paidAmount >= i.amount
    );
    const unpaidInstallments = contract.installments.filter(
      i => i.status !== 'PAID' && i.paidAmount < i.amount
    );

    // Snapshot old values for audit
    const oldValues = {
      totalPrice: contract.totalPrice,
      depositAmount: contract.depositAmount,
      financeAmount: contract.financeAmount,
      totalInstallments: contract.totalInstallments,
      installmentAmount: contract.installmentAmount,
      paymentFrequency: contract.paymentFrequency,
      penaltyPercentage: contract.penaltyPercentage,
      gracePeriodDays: contract.gracePeriodDays,
      outstandingBalance: contract.outstandingBalance,
      endDate: contract.endDate,
    };

    // Resolve new values, falling back to existing
    const newTotalPrice = totalPrice !== undefined ? Number(totalPrice) : contract.totalPrice;
    const newDepositAmount = depositAmount !== undefined ? Number(depositAmount) : contract.depositAmount;
    const newPaymentFrequency = (paymentFrequency as PaymentFrequency) || (contract.paymentFrequency as PaymentFrequency);
    const newPenaltyPercentage = penaltyPercentage !== undefined ? Number(penaltyPercentage) : contract.penaltyPercentage;
    const newGracePeriodDays = gracePeriodDays !== undefined ? Number(gracePeriodDays) : contract.gracePeriodDays;

    // How much has actually been paid across all installments (partial credits count)
    const totalPaidOnInstallments = roundMoney(
      contract.installments.reduce((sum, i) => sum + i.paidAmount, 0)
    );

    // The corrected finance amount is everything above the deposit
    const newFinanceAmount = newTotalPrice - newDepositAmount;

    if (newFinanceAmount <= 0) {
      res.status(400).json({ error: 'Total price must be greater than deposit amount' });
      return;
    }

    // Remaining balance = new finance amount minus what has already been paid on installments
    const remainingBalance = Math.max(0, newFinanceAmount - totalPaidOnInstallments);

    const newTotalInstallments = totalInstallments !== undefined ? Number(totalInstallments) : contract.totalInstallments;
    const shouldRebucketPaidHistory =
      totalInstallments !== undefined && newTotalInstallments <= paidInstallments.length;
    const newOutstandingBalance = roundMoney(Math.max(0, newFinanceAmount - totalPaidOnInstallments));
    const totalPaidWithDeposit = roundMoney(totalPaidOnInstallments + newDepositAmount);
    const newContractStatus = newOutstandingBalance <= 0 ? 'COMPLETED' : 'ACTIVE';
    const newInstallmentAmount = Math.ceil((newFinanceAmount / newTotalInstallments) * 100) / 100;

    let summaryPaidInstallments = paidInstallments.length;
    let summaryRemainingInstallments = unpaidInstallments.length;
    let correctedEndDate = contract.endDate;

    if (shouldRebucketPaidHistory) {
      const correctedSchedule = calculateInstallmentSchedule(
        newFinanceAmount,
        newPaymentFrequency,
        newTotalInstallments,
        new Date(contract.startDate)
      );
      const paymentMilestones = contract.payments
        .filter((payment) => payment.status === 'SUCCESS')
        .sort((a, b) => {
          const left = a.paymentDate ?? a.createdAt;
          const right = b.paymentDate ?? b.createdAt;
          return left.getTime() - right.getTime();
        })
        .reduce<Array<{ cumulativePaid: number; paidAt: Date }>>((milestones, payment) => {
          const previousTotal = milestones.length > 0 ? milestones[milestones.length - 1].cumulativePaid : 0;
          milestones.push({
            cumulativePaid: roundMoney(previousTotal + payment.amount),
            paidAt: payment.paymentDate ?? payment.createdAt,
          });
          return milestones;
        }, []);
      const fallbackPaidDates = paidInstallments
        .map((installment) => installment.paidAt)
        .filter((paidAt): paidAt is Date => Boolean(paidAt));

      let cumulativeScheduledAmount = 0;
      let remainingPaidToAllocate = totalPaidOnInstallments;
      let completedInstallmentCount = 0;

      const rebucketedInstallments = correctedSchedule.map((scheduleInstallment) => {
        const paidAmount = roundMoney(Math.min(scheduleInstallment.amount, Math.max(0, remainingPaidToAllocate)));
        remainingPaidToAllocate = roundMoney(Math.max(0, remainingPaidToAllocate - paidAmount));
        cumulativeScheduledAmount = roundMoney(cumulativeScheduledAmount + scheduleInstallment.amount);

        const isFullyPaid = paidAmount >= scheduleInstallment.amount - 0.005;
        const hasPartialPayment = paidAmount > 0 && !isFullyPaid;
        const overdue = !isFullyPaid && isOverdue(scheduleInstallment.dueDate, newGracePeriodDays);
        const paidAt = isFullyPaid
          ? paymentMilestones.find((milestone) => milestone.cumulativePaid >= cumulativeScheduledAmount - 0.005)?.paidAt
            ?? fallbackPaidDates[completedInstallmentCount]
            ?? fallbackPaidDates[fallbackPaidDates.length - 1]
            ?? null
          : null;

        if (isFullyPaid) {
          completedInstallmentCount++;
        }

        return {
          installmentNo: scheduleInstallment.installmentNo,
          dueDate: scheduleInstallment.dueDate,
          amount: scheduleInstallment.amount,
          paidAmount,
          status: isFullyPaid
            ? 'PAID'
            : hasPartialPayment
              ? (overdue ? 'OVERDUE' : 'PARTIAL')
              : (overdue ? 'OVERDUE' : 'PENDING'),
          paidAt,
        };
      });

      correctedEndDate = calculateEndDate(
        new Date(contract.startDate),
        newPaymentFrequency,
        newTotalInstallments
      );
      summaryPaidInstallments = rebucketedInstallments.filter((installment) => installment.status === 'PAID').length;
      summaryRemainingInstallments = rebucketedInstallments.length - summaryPaidInstallments;

      await prisma.$transaction(async (tx) => {
        await tx.installmentSchedule.deleteMany({
          where: { contractId: id },
        });

        await tx.installmentSchedule.createMany({
          data: rebucketedInstallments.map((installment) => ({
            contractId: id,
            installmentNo: installment.installmentNo,
            dueDate: installment.dueDate,
            amount: installment.amount,
            paidAmount: installment.paidAmount,
            status: installment.status,
            paidAt: installment.paidAt,
          })),
        });

        await tx.hirePurchaseContract.update({
          where: { id },
          data: {
            totalPrice: newTotalPrice,
            depositAmount: newDepositAmount,
            financeAmount: newFinanceAmount,
            installmentAmount: newInstallmentAmount,
            totalInstallments: newTotalInstallments,
            paymentFrequency: newPaymentFrequency,
            penaltyPercentage: newPenaltyPercentage,
            gracePeriodDays: newGracePeriodDays,
            outstandingBalance: newOutstandingBalance,
            totalPaid: totalPaidWithDeposit,
            endDate: correctedEndDate,
            status: newContractStatus,
            completedAt: newContractStatus === 'COMPLETED' ? (contract.completedAt ?? new Date()) : null,
          },
        });
      });
    } else {
      const remainingInstallmentCount = totalInstallments !== undefined
        ? newTotalInstallments - paidInstallments.length
        : unpaidInstallments.length;

      if (remainingInstallmentCount === 0) {
        res.status(400).json({ error: 'No unpaid installments remain to amend' });
        return;
      }

      summaryRemainingInstallments = remainingInstallmentCount;

      // Rebuild unpaid installment amounts, preserving existing due dates where possible.
      // The last remaining installment absorbs any rounding difference.
      const keptUnpaidInstallments = unpaidInstallments.slice(0, remainingInstallmentCount);
      const droppedPartPaid = unpaidInstallments.slice(remainingInstallmentCount).filter((inst) => inst.paidAmount > 0.005);
      if (droppedPartPaid.length > 0) {
        res.status(400).json({ error: `Installment #${droppedPartPaid[0].installmentNo} is part paid and cannot be removed. Keep more installments.` });
        return;
      }
      // Part payments already on the unpaid installments stay on them, so the
      // amounts must cover them as well as the remaining balance. Leaving them
      // out took each part payment off twice and left the schedule short.
      const partPaidOnUnpaid = roundMoney(keptUnpaidInstallments.reduce((sum, inst) => sum + inst.paidAmount, 0));
      const toSchedule = roundMoney(remainingBalance + partPaidOnUnpaid);
      const redistributedAmounts = Array.from({ length: remainingInstallmentCount }, (_, idx) => {
        const isLast = idx === remainingInstallmentCount - 1;
        const amount = isLast
          ? Math.round((toSchedule - newInstallmentAmount * (remainingInstallmentCount - 1)) * 100) / 100
          : newInstallmentAmount;
        return Math.max(0, amount);
      });
      const shrunkBelowPaid = keptUnpaidInstallments.find((inst, idx) => redistributedAmounts[idx] < inst.paidAmount - 0.005);
      if (shrunkBelowPaid) {
        res.status(400).json({ error: `Installment #${shrunkBelowPaid.installmentNo} already has GHS ${shrunkBelowPaid.paidAmount.toFixed(2)} paid, more than its new amount. Use fewer installments.` });
        return;
      }
      const updatedUnpaidData = keptUnpaidInstallments.map((inst, idx) => ({
        id: inst.id,
        amount: redistributedAmounts[idx],
      }));

      // If the number of total installments changed, we may need to add or remove unpaid installments
      const installmentCountDelta = remainingInstallmentCount - unpaidInstallments.length;

      await prisma.$transaction(async (tx) => {
        // Update each unpaid installment amount
        for (const upd of updatedUnpaidData) {
          await tx.installmentSchedule.update({
            where: { id: upd.id },
            data: { amount: upd.amount },
          });
        }

        // If we need MORE installments (count increased), append new ones after the last existing
        if (installmentCountDelta > 0) {
          const lastInstallment = contract.installments[contract.installments.length - 1];
          if (!lastInstallment) {
            throw new Error('Contract has no installment schedule to amend');
          }

          let nextDueDate = getNextDueDate(new Date(lastInstallment.dueDate), newPaymentFrequency);
          // Use actual max installmentNo from loaded installments — not contract.totalInstallments,
          // which may lag behind after previous amendments
          const maxInstallmentNo = Math.max(...contract.installments.map((i) => i.installmentNo));
          const startNo = maxInstallmentNo + 1;
          const newInstallments: Array<{
            contractId: string;
            installmentNo: number;
            dueDate: Date;
            amount: number;
          }> = [];

          for (let i = 0; i < installmentCountDelta; i++) {
            newInstallments.push({
              contractId: id,
              installmentNo: startNo + i,
              dueDate: new Date(nextDueDate),
              amount: redistributedAmounts[keptUnpaidInstallments.length + i],
            });
            nextDueDate = getNextDueDate(nextDueDate, newPaymentFrequency);
          }

          await tx.installmentSchedule.createMany({
            data: newInstallments,
          });
        }

        // If we need FEWER installments (count decreased), delete excess unpaid ones from the end
        if (installmentCountDelta < 0) {
          const idsToRemove = unpaidInstallments.slice(remainingInstallmentCount).map((inst) => inst.id);
          if (idsToRemove.length > 0) {
            await tx.installmentSchedule.deleteMany({
              where: { id: { in: idsToRemove } },
            });
          }
        }

        await tx.hirePurchaseContract.update({
          where: { id },
          data: {
            totalPrice: newTotalPrice,
            depositAmount: newDepositAmount,
            financeAmount: newFinanceAmount,
            installmentAmount: newInstallmentAmount,
            totalInstallments: paidInstallments.length + remainingInstallmentCount,
            paymentFrequency: newPaymentFrequency,
            penaltyPercentage: newPenaltyPercentage,
            gracePeriodDays: newGracePeriodDays,
            outstandingBalance: newOutstandingBalance,
            totalPaid: totalPaidWithDeposit,
            status: newContractStatus,
            completedAt: newContractStatus === 'COMPLETED' ? (contract.completedAt ?? new Date()) : null,
          },
        });
      });
    }

    const newValues = {
      totalPrice: newTotalPrice,
      depositAmount: newDepositAmount,
      financeAmount: newFinanceAmount,
      totalInstallments: shouldRebucketPaidHistory ? newTotalInstallments : paidInstallments.length + summaryRemainingInstallments,
      installmentAmount: newInstallmentAmount,
      paymentFrequency: newPaymentFrequency,
      penaltyPercentage: newPenaltyPercentage,
      gracePeriodDays: newGracePeriodDays,
      outstandingBalance: newOutstandingBalance,
      endDate: correctedEndDate,
      amendmentReason: reason,
      historyRebucketed: shouldRebucketPaidHistory,
      paidInstallmentsAfterCorrection: summaryPaidInstallments,
      remainingInstallmentsAfterCorrection: summaryRemainingInstallments,
    };

    await createAuditLog({
      userId: req.user!.id,
      action: 'AMEND_CONTRACT',
      entity: 'HirePurchaseContract',
      entityId: id,
      oldValues,
      newValues,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    const updatedContract = await prisma.hirePurchaseContract.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, membershipId: true, firstName: true, lastName: true, phone: true } },
        inventoryItem: { include: { product: true } },
        installments: { orderBy: { installmentNo: 'asc' } },
      },
    });

    notifyPayTrigger(id, 'CONTRACT_CHANGED');
    res.json({
      message: 'Contract amended successfully',
      summary: {
        historyRebucketed: shouldRebucketPaidHistory,
        paidInstallmentsPreserved: summaryPaidInstallments,
        unpaidInstallmentsRecalculated: summaryRemainingInstallments,
        paidInstallmentLabel: shouldRebucketPaidHistory ? 'Corrected paid installments' : 'Paid installments preserved',
        unpaidInstallmentLabel: shouldRebucketPaidHistory ? 'Corrected remaining installments' : 'Unpaid installments recalculated',
        newInstallmentAmount,
        newOutstandingBalance,
      },
      contract: updatedContract,
    });
  } catch (error) {
    console.error('Amend contract error:', error);
    res.status(500).json({ error: 'Failed to amend contract' });
  }
}

// Get all pending installments (Admin)
export async function getAllPendingInstallments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { status, search } = req.query;
    const adminUser = req.user as AdminUserPayload;

    const where: any = {
      contract: {
        status: 'ACTIVE',
      },
    };

    // Filter by status if provided
    if (status && status !== 'ALL') {
      where.status = status;
    } else {
      // Default to showing pending, overdue, and partial installments
      where.status = {
        in: ['PENDING', 'OVERDUE', 'PARTIAL'],
      };
    }

    // Search filter
    if (search && typeof search === 'string') {
      where.OR = [
        {
          contract: {
            contractNumber: {
              contains: search,
              mode: 'insensitive',
            },
          },
        },
        {
          contract: {
            customer: {
              OR: [
                {
                  firstName: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
                {
                  lastName: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
                {
                  phone: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
              ],
            },
          },
        },
      ];
    }

    // Scope lives under the contract relation here, not on the installment.
    applyCreatorScope(where.contract as Record<string, unknown>, await resolveContractScope(adminUser));

    const installments = await prisma.installmentSchedule.findMany({
      where,
      include: {
        contract: {
          include: {
            customer: {
              select: {
                id: true,
                membershipId: true,
                firstName: true,
                lastName: true,
                phone: true,
                email: true,
              },
            },
            inventoryItem: {
              include: {
                product: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [
        { status: 'desc' }, // OVERDUE first
        { dueDate: 'asc' },
      ],
    });

    res.json({ installments });
  } catch (error) {
    console.error('Get all pending installments error:', error);
    res.status(500).json({ error: 'Failed to get pending installments' });
  }
}

// Pay installment (Admin)
export async function payInstallment(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { contractId, installmentId } = req.params;
    const { amount, paymentMethod, reference, notes } = req.body;

    if (!amount) {
      res.status(400).json({ error: 'Amount is required' });
      return;
    }

    const contract = await prisma.hirePurchaseContract.findUnique({
      where: { id: contractId },
    });

    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    if (contract.status !== 'ACTIVE') {
      res.status(400).json({ error: 'Contract is not active' });
      return;
    }

    const customer = await prisma.customer.findUnique({
      where: { id_uuid: contract.customerId_uuid },
      select: { id_uuid: true },
    });
    if (!customer?.id_uuid) {
      res.status(500).json({ error: 'Customer UUID missing. Please contact support.' });
      return;
    }

    const installment = await prisma.installmentSchedule.findUnique({
      where: { id: installmentId },
    });

    if (!installment) {
      res.status(404).json({ error: 'Installment not found' });
      return;
    }

    if (installment.contractId !== contractId) {
      res.status(400).json({ error: 'Installment does not belong to this contract' });
      return;
    }

    const paymentAmount = Number(amount);
    const remainingAmount = installment.amount - installment.paidAmount;

    if (paymentAmount <= 0) {
      res.status(400).json({ error: 'Payment amount must be greater than zero' });
      return;
    }

    if (paymentAmount > remainingAmount) {
      res.status(400).json({ error: 'Payment amount exceeds remaining balance' });
      return;
    }

    // Generate transaction reference
    const generateTransactionRef = () => {
      const timestamp = Date.now().toString(36);
      const randomStr = Math.random().toString(36).substring(2, 8);
      return `TXN-${timestamp}-${randomStr}`.toUpperCase();
    };

    let transactionRef = generateTransactionRef();
    let exists = await prisma.paymentTransaction.findUnique({ where: { transactionRef } });
    while (exists) {
      transactionRef = generateTransactionRef();
      exists = await prisma.paymentTransaction.findUnique({ where: { transactionRef } });
    }

    // The payment, the instalment and the contract totals are saved together:
    // a failure part-way used to leave a recorded payment on no instalment.
    const { moneyTowardsPrice, principalOutstanding } = await import('../services/paymentAllocationService');
    const { POSTING_TX_OPTIONS } = await import('../services/paymentPosting');
    const OVERPAID = 'INSTALLMENT_PAID_MEANWHILE';
    let payment;
    try {
      payment = await prisma.$transaction(async (tx) => {
        // One posting per contract at a time, and the instalment read after the lock.
        await tx.$queryRaw`SELECT id FROM "HirePurchaseContract" WHERE id = ${contractId} FOR UPDATE`;
        const current = await tx.installmentSchedule.findUniqueOrThrow({ where: { id: installmentId } });
        // Another payment may have landed on it since the check above.
        if (current.paidAmount + paymentAmount > current.amount + 0.005) throw new Error(OVERPAID);

        const created = await tx.paymentTransaction.create({
          data: {
            transactionRef,
            contractId,
            customerId_uuid: customer.id_uuid,
            amount: paymentAmount,
            paymentMethod: paymentMethod || 'CASH',
            externalRef: reference,
            status: 'SUCCESS',
            paymentDate: new Date(),
            metadata: JSON.stringify({
              recordedBy: req.user!.id,
              notes,
              isManual: true,
              installmentId,
            }),
          },
        });

        const newPaidAmount = current.paidAmount + paymentAmount;
        const instalmentPaid = newPaidAmount >= current.amount;
        await tx.installmentSchedule.update({
          where: { id: installmentId },
          data: {
            paidAmount: newPaidAmount,
            status: instalmentPaid ? 'PAID' : 'PARTIAL',
            paidAt: instalmentPaid ? new Date() : current.paidAt,
          },
        });

        const updatedContract = await tx.hirePurchaseContract.findUnique({ where: { id: contractId } });
        if (updatedContract) {
          // totalPaid is deposit + successful payments, measured against totalPrice —
          // the same rule every other payment path applies. Summing installment
          // paidAmount against financeAmount instead silently dropped the deposit
          // and overstated what the customer still owed.
          const { paymentsSum, towardsPrice } = await moneyTowardsPrice(contractId, tx);
          const totalPaid = roundMoneyShared(updatedContract.depositAmount + paymentsSum);
          // Late-charge money is not towards the price, and unpaid late charges
          // block completion, as on every other payment path.
          const outstandingBalance = principalOutstanding(updatedContract, towardsPrice);
          const isFullyPaid = outstandingBalance <= 0.005 && (updatedContract.penaltyOutstanding ?? 0) <= 0.005;
          await tx.hirePurchaseContract.update({
            where: { id: contractId },
            data: {
              totalPaid,
              outstandingBalance: Math.max(0, isFullyPaid ? 0 : outstandingBalance),
              status: isFullyPaid ? 'COMPLETED' : 'ACTIVE',
              completedAt: isFullyPaid ? (contract.completedAt ?? new Date()) : null,
            },
          });
        }
        return created;
      }, POSTING_TX_OPTIONS);
    } catch (error: any) {
      if (error?.message === OVERPAID) {
        res.status(409).json({ error: 'This instalment was paid by another payment a moment ago. Refresh and check the balance.' });
        return;
      }
      throw error;
    }

    await createAuditLog({
      userId: req.user!.id,
      action: 'RECORD_INSTALLMENT_PAYMENT',
      entity: 'PaymentTransaction',
      entityId: payment.id,
      newValues: {
        transactionRef,
        amount: paymentAmount,
        contractId,
        installmentId,
        paymentMethod,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Evaluate Knox Guard policy — unlocks device if all overdue amounts are now cleared
    await safelyEvaluateManagedDeviceForContract(contractId);

    notifyPayTrigger(contractId, 'PAYMENT');
    res.status(201).json({
      message: 'Payment recorded successfully',
      transactionRef,
      amount: paymentAmount,
    });
  } catch (error) {
    console.error('Pay installment error:', error);
    res.status(500).json({ error: 'Failed to process payment' });
  }
}
