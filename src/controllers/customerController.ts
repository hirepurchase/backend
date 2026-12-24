import { Response } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import prisma from '../config/database';
import { createAuditLog } from '../services/auditService';
import { sendWelcomeNotification } from '../services/notificationService';
import { AuthenticatedRequest, AdminUserPayload, CustomerPayload } from '../types';
import { generateMembershipId, sanitizePhoneNumber, validatePhoneNumber, validateCustomerDateOfBirth } from '../utils/helpers';
import { uploadToSupabase, deleteFromSupabase, ImageCompressionOptions } from '../services/storageService';
import { hasPermission, PERMISSIONS } from '../constants/permissions';
import { resolveCustomerScope, resolveCustomerViewScope, applyCreatorScope, scopeAllows } from '../services/scopeService';
import { OWED_PENALTY_WHERE } from '../services/penaltyService';
import { verifyPhoneName, phoneVerificationMode } from '../services/phoneVerificationService';

const CUSTOMER_PHOTO_COMPRESSION: ImageCompressionOptions = {
  maxWidth: 800,
  maxHeight: 800,
  quality: 70,
};

/**
 * A customer's default password IS their phone number (set at contract creation).
 * Changing the phone without re-hashing silently locks them out of the portal,
 * since they log in with the new number but the hash still holds the old one.
 *
 * Returns a new hash when the customer is still on that default, or null when
 * they have chosen their own password — which must never be overwritten.
 */
async function rehashDefaultPasswordOnPhoneChange(
  currentPhone: string,
  currentPasswordHash: string | null,
  newPhone: string
): Promise<string | null> {
  if (!currentPasswordHash || newPhone === currentPhone) {
    return null;
  }
  const stillOnDefaultPassword = await bcrypt.compare(currentPhone, currentPasswordHash);
  return stillOnDefaultPassword ? bcrypt.hash(newPhone, 12) : null;
}

type PhoneCheckFields = {
  phoneVerificationStatus?: string | null;
  phoneRegisteredName?: string | null;
  phoneNameScore?: number | null;
  phoneVerifiedAt?: Date | null;
  guarantorVerificationStatus?: string | null;
  guarantorRegisteredName?: string | null;
  guarantorNameScore?: number | null;
  guarantorVerifiedAt?: Date | null;
};

/**
 * Checks the customer's and/or guarantor's number against the name the
 * network holds. Pass only the parties to check. Returns the fields to save,
 * or the reason to refuse: a number no one is registered to (enforce mode),
 * or a guarantor using the customer's own number.
 */
async function checkPhones(input: {
  customer?: { phone: string; name: string };
  guarantor?: { phone: string; name: string };
  customerPhone: string;
}): Promise<{ error?: string; fields: PhoneCheckFields }> {
  const fields: PhoneCheckFields = {};
  if (input.guarantor && sanitizePhoneNumber(input.guarantor.phone) === input.customerPhone) {
    return { error: "The guarantor's phone number cannot be the customer's own number.", fields };
  }
  const mode = phoneVerificationMode();
  if (mode === 'off') return { fields };

  const [customer, guarantor] = await Promise.all([
    input.customer ? verifyPhoneName(input.customer.phone, input.customer.name) : null,
    input.guarantor ? verifyPhoneName(input.guarantor.phone, input.guarantor.name) : null,
  ]);
  if (mode === 'enforce') {
    if (customer?.status === 'NOT_REGISTERED') {
      return { error: `${input.customer!.phone} is not registered to anyone on the mobile network. Check the customer's number.`, fields };
    }
    if (guarantor?.status === 'NOT_REGISTERED') {
      return { error: `${input.guarantor!.phone} is not registered to anyone on the mobile network. Check the guarantor's number.`, fields };
    }
  }
  if (customer) {
    Object.assign(fields, {
      phoneVerificationStatus: customer.status,
      phoneRegisteredName: customer.registeredName,
      phoneNameScore: customer.score,
      phoneVerifiedAt: customer.checkedAt,
    });
  }
  if (guarantor) {
    Object.assign(fields, {
      guarantorVerificationStatus: guarantor.status,
      guarantorRegisteredName: guarantor.registeredName,
      guarantorNameScore: guarantor.score,
      guarantorVerifiedAt: guarantor.checkedAt,
    });
  }
  return { fields };
}

const CLEARED_GUARANTOR_CHECK: PhoneCheckFields = {
  guarantorVerificationStatus: null,
  guarantorRegisteredName: null,
  guarantorNameScore: null,
  guarantorVerifiedAt: null,
};

function phoneCheckSummary(customer: PhoneCheckFields) {
  return {
    phoneVerificationStatus: customer.phoneVerificationStatus ?? null,
    phoneRegisteredName: customer.phoneRegisteredName ?? null,
    phoneNameScore: customer.phoneNameScore ?? null,
    phoneVerifiedAt: customer.phoneVerifiedAt ?? null,
    guarantorVerificationStatus: customer.guarantorVerificationStatus ?? null,
    guarantorRegisteredName: customer.guarantorRegisteredName ?? null,
    guarantorNameScore: customer.guarantorNameScore ?? null,
    guarantorVerifiedAt: customer.guarantorVerifiedAt ?? null,
  };
}

/**
 * The registration form calls this as staff type a number, so they see the
 * registered name before saving. Nothing is stored.
 */
export async function previewPhoneVerification(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const phone = sanitizePhoneNumber(String(req.body?.phone || ''));
    const name = String(req.body?.name || '').trim();
    if (!validatePhoneNumber(phone)) {
      res.status(400).json({ error: 'Invalid phone number format' });
      return;
    }
    if (phoneVerificationMode() === 'off') {
      res.json({ status: 'UNAVAILABLE', registeredName: null, score: null, reason: 'Phone verification is switched off', mode: 'off' });
      return;
    }
    const result = await verifyPhoneName(phone, name);
    res.json({ ...result, mode: phoneVerificationMode() });
  } catch (error) {
    console.error('Phone verification preview error:', error);
    res.status(500).json({ error: 'Failed to check phone number' });
  }
}

/** Re-checks a saved customer's numbers, e.g. one registered before checks existed. */
export async function reverifyCustomerPhones(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({ where: { id } });
    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }
    if (!(await canViewAnyCustomer(req.user as AdminUserPayload, customer.createdById))) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    if (phoneVerificationMode() === 'off') {
      res.status(400).json({ error: 'Phone verification is switched off' });
      return;
    }
    // Saved customers are only flagged, never refused, so an unregistered
    // number shows up as such rather than blocking the check.
    const [own, guarantor] = await Promise.all([
      verifyPhoneName(customer.phone, `${customer.firstName} ${customer.lastName}`),
      customer.guarantorPhone && customer.guarantorName
        ? verifyPhoneName(customer.guarantorPhone, customer.guarantorName)
        : null,
    ]);
    const fields: PhoneCheckFields = {
      phoneVerificationStatus: own.status,
      phoneRegisteredName: own.registeredName,
      phoneNameScore: own.score,
      phoneVerifiedAt: own.checkedAt,
      ...(guarantor
        ? {
            guarantorVerificationStatus: guarantor.status,
            guarantorRegisteredName: guarantor.registeredName,
            guarantorNameScore: guarantor.score,
            guarantorVerifiedAt: guarantor.checkedAt,
          }
        : CLEARED_GUARANTOR_CHECK),
    };
    const updated = await prisma.customer.update({ where: { id: customer.id }, data: fields });
    await createAuditLog({
      userId: req.user!.id,
      action: 'VERIFY_CUSTOMER_PHONES',
      entity: 'Customer',
      entityId: customer.id,
      newValues: phoneCheckSummary(fields),
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.json({ ...phoneCheckSummary(updated), reasons: { customer: own.reason, guarantor: guarantor?.reason } });
  } catch (error) {
    console.error('Re-verify customer phones error:', error);
    res.status(500).json({ error: 'Failed to check phone numbers' });
  }
}

async function canViewAnyCustomer(adminUser: AdminUserPayload | undefined, customerCreatedById: string | null | undefined): Promise<boolean> {
  const scope = await resolveCustomerScope(adminUser);
  return scopeAllows(scope, customerCreatedById);
}

/** Read only: also lets recovery callers and their supervisors open any customer (see resolveCustomerViewScope). */
async function canReadCustomer(adminUser: AdminUserPayload | undefined, customerCreatedById: string | null | undefined): Promise<boolean> {
  return scopeAllows(await resolveCustomerViewScope(adminUser), customerCreatedById);
}

// Create customer (Admin only)
export async function createCustomer(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { firstName, lastName, phone, email, address, nationalId, dateOfBirth, guarantorName, guarantorPhone } = req.body;

    if (!firstName || !lastName || !phone) {
      res.status(400).json({ error: 'First name, last name, and phone are required' });
      return;
    }

    if (!nationalId || !nationalId.trim()) {
      res.status(400).json({ error: 'National ID is required' });
      return;
    }

    const normalizedPhone = sanitizePhoneNumber(phone);
    if (!validatePhoneNumber(normalizedPhone)) {
      res.status(400).json({ error: 'Invalid phone number format' });
      return;
    }

    if (dateOfBirth) {
      const dobError = validateCustomerDateOfBirth(dateOfBirth);
      if (dobError) {
        res.status(400).json({ error: dobError });
        return;
      }
    }

    // Check if phone already exists
    const existingPhone = await prisma.customer.findFirst({ where: { phone: normalizedPhone } });
    if (existingPhone) {
      res.status(400).json({ error: 'Phone number already registered' });
      return;
    }

    // Check if email already exists
    if (email) {
      const existingEmail = await prisma.customer.findUnique({ where: { email } });
      if (existingEmail) {
        res.status(400).json({ error: 'Email already registered' });
        return;
      }
    }

    const trimmedGuarantorName = guarantorName ? String(guarantorName).trim() : '';
    const trimmedGuarantorPhone = guarantorPhone ? String(guarantorPhone).trim() : '';
    if (trimmedGuarantorPhone && !validatePhoneNumber(trimmedGuarantorPhone)) {
      res.status(400).json({ error: 'Invalid guarantor phone number format' });
      return;
    }
    if (trimmedGuarantorPhone && !trimmedGuarantorName) {
      res.status(400).json({ error: "Enter the guarantor's name, so their number can be checked against it" });
      return;
    }
    const phoneCheck = await checkPhones({
      customerPhone: normalizedPhone,
      customer: { phone: normalizedPhone, name: `${firstName} ${lastName}` },
      guarantor: trimmedGuarantorPhone
        ? { phone: sanitizePhoneNumber(trimmedGuarantorPhone), name: trimmedGuarantorName }
        : undefined,
    });
    if (phoneCheck.error) {
      res.status(400).json({ error: phoneCheck.error });
      return;
    }

    // Generate unique membership ID
    let membershipId = generateMembershipId();

    // Ensure uniqueness
    let exists = await prisma.customer.findUnique({ where: { membershipId } });
    while (exists) {
      membershipId = generateMembershipId();
      exists = await prisma.customer.findUnique({ where: { membershipId } });
    }

    // Handle photo upload
    let photoUrl: string | null = null;
    if (req.file) {
      // Upload to Supabase Storage (resized/compressed to save storage space)
      const uploadResult = await uploadToSupabase(
        req.file.buffer,
        'customers',
        req.file.originalname,
        CUSTOMER_PHOTO_COMPRESSION
      );

      if (uploadResult.success && uploadResult.publicUrl) {
        photoUrl = uploadResult.publicUrl;
      } else {
        console.error('Photo upload failed:', uploadResult.error);
        res.status(500).json({ error: 'Failed to upload customer photo' });
        return;
      }
    }

    const customer = await prisma.customer.create({
      data: {
        id_uuid: randomUUID(),
        membershipId,
        firstName: firstName.toUpperCase(),
        lastName: lastName.toUpperCase(),
        phone: normalizedPhone,
        email: email || null,
        address,
        nationalId,
        dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
        photoUrl,
        guarantorName: trimmedGuarantorName || null,
        guarantorPhone: trimmedGuarantorPhone ? sanitizePhoneNumber(trimmedGuarantorPhone) : null,
        ...phoneCheck.fields,
        createdById: req.user!.id,
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'CREATE_CUSTOMER',
      entity: 'Customer',
      entityId: customer.id,
      newValues: { membershipId, firstName, lastName, phone, email, ...phoneCheckSummary(phoneCheck.fields) },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Send welcome notification (non-blocking)
    sendWelcomeNotification({
      firstName: customer.firstName,
      lastName: customer.lastName,
      email: customer.email || undefined,
      phone: customer.phone,
      membershipId: customer.membershipId,
      customerId: customer.id_uuid || customer.id,
    }).catch(error => {
      console.error('Failed to send welcome notification:', error);
    });

    res.status(201).json({
      id: customer.id_uuid || customer.id,
      legacyId: customer.id,
      membershipId: customer.membershipId,
      firstName: customer.firstName,
      lastName: customer.lastName,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
      nationalId: customer.nationalId,
      dateOfBirth: customer.dateOfBirth,
      photoUrl: customer.photoUrl,
      guarantorName: customer.guarantorName,
      guarantorPhone: customer.guarantorPhone,
      ...phoneCheckSummary(customer),
      isActivated: customer.isActivated,
      createdAt: customer.createdAt,
    });
  } catch (error) {
    console.error('Create customer error:', error);
    res.status(500).json({ error: 'Failed to create customer' });
  }
}

// Get all customers (Admin)
export async function getAllCustomers(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      isActivated,
    } = req.query;

    const adminUser = req.user as AdminUserPayload;

    // Agents see only customers they registered; customer service officers see
    // those registered by their assigned agents.
    const where: Record<string, unknown> = {};
    applyCreatorScope(where, await resolveCustomerViewScope(adminUser));

    if (search) {
      where.OR = [
        { membershipId: { contains: search as string, mode: 'insensitive' } },
        { firstName: { contains: search as string, mode: 'insensitive' } },
        { lastName: { contains: search as string, mode: 'insensitive' } },
        { phone: { contains: search as string, mode: 'insensitive' } },
        { email: { contains: search as string, mode: 'insensitive' } },
      ];
    }

    if (isActivated !== undefined) {
      where.isActivated = isActivated === 'true';
    }

    const [customers, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        include: {
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
          _count: {
            select: {
              contracts: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (Number(page) - 1) * Number(limit),
        take: Number(limit),
      }),
      prisma.customer.count({ where }),
    ]);

    res.json({
      customers: customers.map(c => ({
        id: c.id,
        membershipId: c.membershipId,
        email: c.email,
        firstName: c.firstName,
        lastName: c.lastName,
        phone: c.phone,
        address: c.address,
        nationalId: c.nationalId,
        photoUrl: c.photoUrl,
        isActivated: c.isActivated,
        activatedAt: c.activatedAt,
        createdBy: c.createdBy,
        contractsCount: c._count.contracts,
        createdAt: c.createdAt,
      })),
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (error) {
    console.error('Get customers error:', error);
    res.status(500).json({ error: 'Failed to fetch customers' });
  }
}

// Get customer by ID (Admin)
export async function getCustomerById(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        contracts: {
          include: {
            inventoryItem: {
              include: {
                product: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const adminUser = req.user as AdminUserPayload;
    if (!(await canReadCustomer(adminUser, customer.createdById))) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    res.json(customer);
  } catch (error) {
    console.error('Get customer error:', error);
    res.status(500).json({ error: 'Failed to fetch customer' });
  }
}

// Get customer by membership ID (Admin)
export async function getCustomerByMembershipId(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { membershipId } = req.params;

    const customer = await prisma.customer.findUnique({
      where: { membershipId },
      include: {
        contracts: {
          where: { status: 'ACTIVE' },
          include: {
            inventoryItem: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const adminUser = req.user as AdminUserPayload;
    if (!(await canReadCustomer(adminUser, customer.createdById))) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    res.json({
      id: customer.id_uuid || customer.id,
      legacyId: customer.id,
      membershipId: customer.membershipId,
      firstName: customer.firstName,
      lastName: customer.lastName,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
      isActivated: customer.isActivated,
      activeContracts: customer.contracts.length,
    });
  } catch (error) {
    console.error('Get customer by membership ID error:', error);
    res.status(500).json({ error: 'Failed to fetch customer' });
  }
}

// Update customer (Admin)
export async function updateCustomer(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { firstName, lastName, phone, address, nationalId, dateOfBirth, guarantorName, guarantorPhone } = req.body;

    const existingCustomer = await prisma.customer.findUnique({ where: { id } });

    if (!existingCustomer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const updateData: Record<string, unknown> = {};
    if (firstName) updateData.firstName = firstName.toUpperCase();
    if (lastName) updateData.lastName = lastName.toUpperCase();
    if (phone) {
      const normalizedPhone = sanitizePhoneNumber(phone);
      if (!validatePhoneNumber(normalizedPhone)) {
        res.status(400).json({ error: 'Invalid phone number format' });
        return;
      }

      // Gated separately from UPDATE_CUSTOMER: the phone is the customer's
      // login and their mobile-money identity, so changing it can redirect
      // both account access and payment matching. Agents keep the rest of the
      // edit form. Checked only on an actual change so resubmitting the form
      // with the phone untouched still works for them.
      const caller = req.user as AdminUserPayload;
      const isChangingPhone = normalizedPhone !== existingCustomer.phone;
      const mayChangePhone =
        caller.role === 'SUPER_ADMIN' ||
        hasPermission(caller.permissions, PERMISSIONS.UPDATE_CUSTOMER_PHONE);

      if (isChangingPhone && !mayChangePhone) {
        res.status(403).json({
          error: 'You are not permitted to change a customer phone number. Ask an admin or customer service to make this change.',
        });
        return;
      }

      const existingPhone = await prisma.customer.findFirst({
        where: { phone: normalizedPhone, NOT: { id } },
      });
      if (existingPhone) {
        res.status(400).json({ error: 'Phone number already registered' });
        return;
      }
      updateData.phone = normalizedPhone;

      const rehashed = await rehashDefaultPasswordOnPhoneChange(
        existingCustomer.phone,
        existingCustomer.password,
        normalizedPhone
      );
      if (rehashed) {
        updateData.password = rehashed;
      }
    }
    if (address !== undefined) updateData.address = address;
    if (nationalId !== undefined) updateData.nationalId = nationalId;
    if (dateOfBirth !== undefined) {
      // Enforced on edit too, or the rule would only ever hold until someone
      // changed the date afterwards.
      if (dateOfBirth) {
        const dobError = validateCustomerDateOfBirth(dateOfBirth);
        if (dobError) {
          res.status(400).json({ error: dobError });
          return;
        }
      }
      updateData.dateOfBirth = dateOfBirth ? new Date(dateOfBirth) : null;
    }
    if (guarantorName !== undefined) updateData.guarantorName = guarantorName ? String(guarantorName).trim() : null;
    if (guarantorPhone !== undefined) {
      const trimmed = guarantorPhone ? String(guarantorPhone).trim() : '';
      if (trimmed && !validatePhoneNumber(trimmed)) {
        res.status(400).json({ error: 'Invalid guarantor phone number format' });
        return;
      }
      updateData.guarantorPhone = trimmed ? sanitizePhoneNumber(trimmed) : null;
    }

    // Re-check a party only when their number or name actually changed, so
    // resaving an untouched form costs no Hubtel query.
    const next = {
      phone: (updateData.phone as string | undefined) ?? existingCustomer.phone,
      firstName: (updateData.firstName as string | undefined) ?? existingCustomer.firstName,
      lastName: (updateData.lastName as string | undefined) ?? existingCustomer.lastName,
      guarantorName: (updateData.guarantorName as string | null | undefined) !== undefined ? (updateData.guarantorName as string | null) : existingCustomer.guarantorName,
      guarantorPhone: (updateData.guarantorPhone as string | null | undefined) !== undefined ? (updateData.guarantorPhone as string | null) : existingCustomer.guarantorPhone,
    };
    const customerChanged =
      next.phone !== existingCustomer.phone ||
      next.firstName !== existingCustomer.firstName ||
      next.lastName !== existingCustomer.lastName;
    const guarantorChanged =
      next.guarantorPhone !== existingCustomer.guarantorPhone ||
      next.guarantorName !== existingCustomer.guarantorName;
    if (next.guarantorPhone && next.guarantorPhone === next.phone) {
      res.status(400).json({ error: "The guarantor's phone number cannot be the customer's own number." });
      return;
    }
    if (customerChanged || guarantorChanged) {
      const phoneCheck = await checkPhones({
        customerPhone: next.phone,
        customer: customerChanged ? { phone: next.phone, name: `${next.firstName} ${next.lastName}` } : undefined,
        guarantor: guarantorChanged && next.guarantorPhone
          ? { phone: next.guarantorPhone, name: next.guarantorName || '' }
          : undefined,
      });
      if (phoneCheck.error) {
        res.status(400).json({ error: phoneCheck.error });
        return;
      }
      Object.assign(updateData, phoneCheck.fields);
      if (guarantorChanged && !next.guarantorPhone) Object.assign(updateData, CLEARED_GUARANTOR_CHECK);
    }

    // Handle photo upload if file is provided
    if (req.file) {
      const uploadResult = await uploadToSupabase(
        req.file.buffer,
        'customer-photos',
        req.file.originalname,
        CUSTOMER_PHOTO_COMPRESSION
      );

      if (uploadResult.success && uploadResult.publicUrl) {
        // Delete old photo if it exists
        if (existingCustomer.photoUrl) {
          await deleteFromSupabase(existingCustomer.photoUrl);
        }
        updateData.photoUrl = uploadResult.publicUrl;
      } else {
        console.error('Photo upload failed:', uploadResult.error);
        res.status(500).json({ error: 'Failed to upload customer photo' });
        return;
      }
    }

    const updatedCustomer = await prisma.customer.update({
      where: { id },
      data: updateData,
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'UPDATE_CUSTOMER',
      entity: 'Customer',
      entityId: id,
      oldValues: {
        firstName: existingCustomer.firstName,
        lastName: existingCustomer.lastName,
        phone: existingCustomer.phone,
        address: existingCustomer.address,
        photoUrl: existingCustomer.photoUrl,
      },
      newValues: updateData,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json(updatedCustomer);
  } catch (error) {
    console.error('Update customer error:', error);
    res.status(500).json({ error: 'Failed to update customer' });
  }
}

// Customer updates own profile
export async function updateOwnProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = (req.user as CustomerPayload).legacyId || req.user!.id;
    const { email, phone, address } = req.body;

    const existingCustomer = await prisma.customer.findUnique({ where: { id: customerId } });

    if (!existingCustomer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    // Check if email is being changed and if it's already in use
    if (email && email !== existingCustomer.email) {
      const existingEmail = await prisma.customer.findUnique({ where: { email: email.toLowerCase() } });
      if (existingEmail && existingEmail.id !== customerId) {
        res.status(400).json({ error: 'Email is already in use' });
        return;
      }
    }

    const updateData: Record<string, unknown> = {};
    if (email !== undefined) updateData.email = email ? email.toLowerCase() : null;
    if (phone) {
      const normalizedPhone = sanitizePhoneNumber(phone);
      if (!validatePhoneNumber(normalizedPhone)) {
        res.status(400).json({ error: 'Invalid phone number format' });
        return;
      }
      const existingPhone = await prisma.customer.findFirst({
        where: { phone: normalizedPhone, NOT: { id: customerId } },
      });
      if (existingPhone) {
        res.status(400).json({ error: 'Phone number already registered' });
        return;
      }
      updateData.phone = normalizedPhone;

      const rehashed = await rehashDefaultPasswordOnPhoneChange(
        existingCustomer.phone,
        existingCustomer.password,
        normalizedPhone
      );
      if (rehashed) {
        updateData.password = rehashed;
      }
    }
    if (address !== undefined) updateData.address = address;

    const updatedCustomer = await prisma.customer.update({
      where: { id: customerId },
      data: updateData,
    });

    await createAuditLog({
      action: 'UPDATE_OWN_PROFILE',
      entity: 'Customer',
      entityId: customerId,
      oldValues: {
        email: existingCustomer.email,
        phone: existingCustomer.phone,
        address: existingCustomer.address,
      },
      newValues: updateData,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({
      id: updatedCustomer.id,
      membershipId: updatedCustomer.membershipId,
      email: updatedCustomer.email,
      firstName: updatedCustomer.firstName,
      lastName: updatedCustomer.lastName,
      phone: updatedCustomer.phone,
      address: updatedCustomer.address,
      dateOfBirth: updatedCustomer.dateOfBirth,
    });
  } catch (error) {
    console.error('Update own profile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
}

// Customer changes own password
export async function changeCustomerPassword(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = (req.user as CustomerPayload).legacyId || req.user!.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current and new passwords are required' });
      return;
    }

    if (newPassword.length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters' });
      return;
    }

    const customer = await prisma.customer.findUnique({ where: { id: customerId } });

    if (!customer || !customer.password) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const isValidPassword = await bcrypt.compare(currentPassword, customer.password);

    if (!isValidPassword) {
      res.status(401).json({ error: 'Current password is incorrect' });
      return;
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await prisma.customer.update({
      where: { id: customerId },
      data: { password: hashedPassword },
    });

    await createAuditLog({
      action: 'CHANGE_PASSWORD',
      entity: 'Customer',
      entityId: customerId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change customer password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
}

// Delete customer (Admin only - only if no contracts)
export async function deleteCustomer(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        _count: {
          select: { contracts: true },
        },
      },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    // Check if customer has any contracts
    if (customer._count.contracts > 0) {
      res.status(400).json({
        error: 'Cannot delete customer with existing contracts',
        contractsCount: customer._count.contracts,
      });
      return;
    }

    // Delete customer photo from Supabase if it exists
    if (customer.photoUrl) {
      await deleteFromSupabase(customer.photoUrl);
    }

    // Delete the customer
    await prisma.customer.delete({ where: { id } });

    await createAuditLog({
      userId: req.user!.id,
      action: 'DELETE_CUSTOMER',
      entity: 'Customer',
      entityId: id,
      oldValues: {
        membershipId: customer.membershipId,
        firstName: customer.firstName,
        lastName: customer.lastName,
        phone: customer.phone,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ message: 'Customer deleted successfully' });
  } catch (error) {
    console.error('Delete customer error:', error);
    res.status(500).json({ error: 'Failed to delete customer' });
  }
}

// Customer gets own profile
export async function getOwnProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = (req.user as CustomerPayload).legacyId || req.user!.id;

    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        id_uuid: true,
        membershipId: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        address: true,
        nationalId: true,
        dateOfBirth: true,
        createdAt: true,
      },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    res.json(customer);
  } catch (error) {
    console.error('Get own profile error:', error);
    res.status(500).json({ error: 'Failed to get profile' });
  }
}

// Get customer's payments
export async function getCustomerPayments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = req.user!.id;

    const payments = await prisma.paymentTransaction.findMany({
      where: {
        customerId_uuid: customerId,
      },
      include: {
        contract: {
          select: {
            contractNumber: true,
            inventoryItem: {
              select: {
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
      orderBy: {
        createdAt: 'desc',
      },
    });

    res.json({ payments });
  } catch (error) {
    console.error('Get customer payments error:', error);
    res.status(500).json({ error: 'Failed to get payments' });
  }
}

// Get customer's upcoming installments
export async function getCustomerUpcomingInstallments(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const customerId = req.user!.id;

    const upcomingInstallments = await prisma.installmentSchedule.findMany({
      where: {
        contract: {
          customerId_uuid: customerId,
          status: 'ACTIVE',
        },
        status: {
          in: ['PENDING', 'OVERDUE'],
        },
      },
      include: {
        contract: {
          select: {
            contractNumber: true,
            inventoryItem: {
              select: {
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
      orderBy: {
        dueDate: 'asc',
      },
      take: 10,
    });

    res.json({ installments: upcomingInstallments });
  } catch (error) {
    console.error('Get customer upcoming installments error:', error);
    res.status(500).json({ error: 'Failed to get upcoming installments' });
  }
}

// Get customer statement (Admin only)
export async function getCustomerStatement(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    // Get customer details
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        createdBy: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    });

    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    const adminUser = req.user as AdminUserPayload;
    if (!(await canReadCustomer(adminUser, customer.createdById))) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Get all contracts
    const contracts = await prisma.hirePurchaseContract.findMany({
      where: { customerId_uuid: customer.id_uuid },
      include: {
        inventoryItem: {
          include: {
            product: true,
          },
        },
        installments: {
          orderBy: { installmentNo: 'asc' },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
        penalties: {
          where: OWED_PENALTY_WHERE,
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate summary
    let totalContractValue = 0;
    let totalPaid = 0;
    let totalOutstanding = 0;
    let totalOverdue = 0;
    let totalPenalties = 0;

    const now = new Date();
    now.setHours(0, 0, 0, 0);

    contracts.forEach((contract) => {
      totalContractValue += contract.totalPrice;
      totalPaid += contract.totalPaid;
      totalOutstanding += contract.outstandingBalance;

      // Calculate overdue amount
      contract.installments.forEach((installment) => {
        if ((installment.status === 'OVERDUE' || installment.status === 'PARTIAL') && installment.dueDate < now) {
          totalOverdue += installment.amount - installment.paidAmount;
        }
      });

      // Calculate penalties
      contract.penalties.forEach((penalty) => {
        totalPenalties += penalty.amount;
      });
    });

    // Get payment history
    const paymentHistory = await prisma.paymentTransaction.findMany({
      where: { customerId_uuid: customer.id_uuid },
      include: {
        contract: {
          select: {
            contractNumber: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    // Calculate account status
    let accountStatus = 'GOOD_STANDING';
    if (totalOverdue > 0) {
      accountStatus = 'OVERDUE';
    } else if (contracts.some(c => c.status === 'DEFAULTED')) {
      accountStatus = 'DEFAULTED';
    } else if (contracts.every(c => c.status === 'COMPLETED')) {
      accountStatus = 'COMPLETED';
    }

    res.json({
      customer: {
        id: customer.id_uuid || customer.id,
        legacyId: customer.id,
        membershipId: customer.membershipId,
        firstName: customer.firstName,
        lastName: customer.lastName,
        email: customer.email,
        phone: customer.phone,
        address: customer.address,
        nationalId: customer.nationalId,
        dateOfBirth: customer.dateOfBirth,
        photoUrl: customer.photoUrl,
        guarantorName: customer.guarantorName,
        guarantorPhone: customer.guarantorPhone,
        ...phoneCheckSummary(customer),
        isActivated: customer.isActivated,
        activatedAt: customer.activatedAt,
        createdAt: customer.createdAt,
        createdBy: customer.createdBy,
      },
      summary: {
        totalContractValue,
        totalPaid,
        totalOutstanding,
        totalOverdue,
        totalPenalties,
        accountStatus,
        activeContracts: contracts.filter(c => c.status === 'ACTIVE').length,
        completedContracts: contracts.filter(c => c.status === 'COMPLETED').length,
        totalContracts: contracts.length,
      },
      contracts,
      paymentHistory,
    });
  } catch (error) {
    console.error('Get customer statement error:', error);
    res.status(500).json({ error: 'Failed to generate customer statement' });
  }
}

// Reset customer account credentials (Admin only)
// Sets both membershipId (username) and password to the customer's phone number
export async function resetCustomerAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;

    const customer = await prisma.customer.findUnique({ where: { id } });
    if (!customer) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }

    // Use the phone submitted by admin, or fall back to customer's existing phone
    const phone = (req.body.phone as string)?.trim() || customer.phone;
    const hashedPassword = await bcrypt.hash(phone, 12);

    // If the phone differs from what's on record, check for conflicts then update it too
    if (phone !== customer.phone) {
      // Same restriction as updateCustomer — this endpoint writes the phone
      // too, so without the check it is simply another way for an agent to
      // change one.
      const caller = req.user as AdminUserPayload;
      const mayChangePhone =
        caller.role === 'SUPER_ADMIN' ||
        hasPermission(caller.permissions, PERMISSIONS.UPDATE_CUSTOMER_PHONE);

      if (!mayChangePhone) {
        res.status(403).json({
          error: 'You are not permitted to change a customer phone number. Ask an admin or customer service to make this change.',
        });
        return;
      }

      const conflict = await prisma.customer.findFirst({ where: { phone, NOT: { id } } });
      if (conflict) {
        res.status(409).json({ error: 'That phone number is already registered to another customer' });
        return;
      }
    }

    await prisma.customer.update({
      where: { id },
      data: {
        phone,
        password: hashedPassword,
        isActivated: true,
      },
    });

    await createAuditLog({
      userId: req.user!.id,
      action: 'RESET_CUSTOMER_ACCOUNT',
      entity: 'Customer',
      entityId: id,
      newValues: { phone, note: `Phone and password reset to: ${phone}` },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({
      message: 'Customer account reset successfully',
      credentials: { username: phone, password: phone },
    });
  } catch (error) {
    console.error('Reset customer account error:', error);
    res.status(500).json({ error: 'Failed to reset customer account' });
  }
}
