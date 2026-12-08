import axios from 'axios';
import prisma from '../config/database';
import { sendPaymentFailureNotification } from './notificationService';
import { getRetrySettings, calculateNextRetryDate } from './paymentRetryService';
import { appendWebhookToken } from '../utils/callbackSecurity';
import { safelyEvaluateManagedDeviceForContract } from './deviceControlPolicyService';
import { settleTemporaryUnlockOnPayment } from './temporaryUnlockService';
import { applyTemporaryUnlock } from './paidUnlockService';
import { roundMoney, isMoneyGte } from '../utils/helpers';
import { allocatePaymentAcrossContract } from './paymentAllocationService';
import { OWED_PENALTY_WHERE } from './penaltyService';
import { notifyPayTrigger } from './payTrigger/events';

// Hubtel API Configuration
const HUBTEL_POS_SALES_ID = process.env.HUBTEL_POS_SALES_ID || '';
const HUBTEL_API_KEY = process.env.HUBTEL_API_KEY || '';
const HUBTEL_API_SECRET = process.env.HUBTEL_API_SECRET || '';
const RAW_HUBTEL_CALLBACK_URL = process.env.HUBTEL_CALLBACK_URL || '';
const RAW_HUBTEL_PREAPPROVAL_CALLBACK_URL = process.env.HUBTEL_PREAPPROVAL_CALLBACK_URL || '';

function derivePreapprovalCallbackUrl(callbackUrl: string): string {
  if (!callbackUrl) {
    return '';
  }

  try {
    const parsedUrl = new URL(callbackUrl);
    parsedUrl.pathname = parsedUrl.pathname.replace(/\/callback\/?$/, '/preapproval/callback');
    return parsedUrl.toString();
  } catch {
    return callbackUrl.replace(/\/callback\/?$/, '/preapproval/callback');
  }
}

const HUBTEL_PAYMENT_CALLBACK_URL = appendWebhookToken(RAW_HUBTEL_CALLBACK_URL);
const HUBTEL_PREAPPROVAL_CALLBACK_URL = appendWebhookToken(
  RAW_HUBTEL_PREAPPROVAL_CALLBACK_URL || derivePreapprovalCallbackUrl(RAW_HUBTEL_CALLBACK_URL)
);

// Derive agent-deposit callback URL from the base callback URL:
// .../payments/hubtel/callback → .../agent-deposits/hubtel/callback
function deriveAgentDepositCallbackUrl(callbackUrl: string): string {
  if (!callbackUrl) return '';
  try {
    const parsed = new URL(callbackUrl);
    parsed.pathname = parsed.pathname.replace(/\/payments\/hubtel\/callback\/?$/, '/agent-deposits/hubtel/callback');
    return parsed.toString();
  } catch {
    return callbackUrl.replace(/\/payments\/hubtel\/callback\/?$/, '/agent-deposits/hubtel/callback');
  }
}

export const HUBTEL_AGENT_DEPOSIT_CALLBACK_URL = appendWebhookToken(
  deriveAgentDepositCallbackUrl(RAW_HUBTEL_CALLBACK_URL)
);

// API Endpoints
// Overridable only so tests can point it at a local mock.
const RECEIVE_MONEY_URL = process.env.HUBTEL_RECEIVE_MONEY_URL || `https://rmp.hubtel.com/merchantaccount/merchants/${HUBTEL_POS_SALES_ID}/receive/mobilemoney`;
const TRANSACTION_STATUS_URL = process.env.HUBTEL_TRANSACTION_STATUS_URL || `https://api-txnstatus.hubtel.com/transactions/${HUBTEL_POS_SALES_ID}/status`;
const PREAPPROVAL_INITIATE_URL = `https://preapproval.hubtel.com/api/v2/merchant/${HUBTEL_POS_SALES_ID}/preapproval/initiate`;
const PREAPPROVAL_VERIFY_OTP_URL = `https://preapproval.hubtel.com/api/v2/merchant/${HUBTEL_POS_SALES_ID}/preapproval/verifyotp`;
const PREAPPROVAL_STATUS_URL = `https://preapproval.hubtel.com/api/v2/merchant/${HUBTEL_POS_SALES_ID}/preapproval`;
const PREAPPROVAL_CANCEL_URL = `https://preapproval.hubtel.com/api/v2/merchant/${HUBTEL_POS_SALES_ID}/preapproval`;
const PREAPPROVAL_REACTIVATE_URL = `https://preapproval.hubtel.com/api/v2/merchant/${HUBTEL_POS_SALES_ID}/preapproval/reactivate`;

// The callback URLs carry the webhook token; keep it out of the logs.
function maskToken(text: string): string {
  return text.replace(/([?&]token=)[^&"\s]+/g, '$1***');
}

// Helper to create Basic Auth header
function getAuthHeader(): string {
  const credentials = Buffer.from(`${HUBTEL_API_KEY}:${HUBTEL_API_SECRET}`).toString('base64');
  return `Basic ${credentials}`;
}

// Helper to format phone number for Hubtel (233XXXXXXXXX without + sign)
export function formatPhoneForHubtel(phone: string): string {
  let cleaned = phone.replace(/\s/g, '').replace(/\+/g, '');

  // If starts with 0, replace with 233
  if (cleaned.startsWith('0')) {
    cleaned = '233' + cleaned.substring(1);
  }

  // Ensure it starts with 233
  if (!cleaned.startsWith('233')) {
    cleaned = '233' + cleaned;
  }

  return cleaned;
}

// Map network name to Hubtel channel codes
export function getHubtelChannel(network: string, isDirectDebit: boolean = false): string {
  const networkUpper = network.toUpperCase();
  const suffix = isDirectDebit ? '-direct-debit' : '';

  switch (networkUpper) {
    case 'MTN':
      return `mtn-gh${suffix}`;
    case 'VODAFONE':
    case 'TELECEL':
      return `vodafone-gh${suffix}`;
    case 'AIRTELTIGO':
      if (isDirectDebit) {
        throw new Error('AirtelTigo does not support Direct Debit');
      }
      return 'tigo-gh';
    default:
      throw new Error(`Unsupported network: ${network}`);
  }
}

// ==================== REGULAR RECEIVE MONEY ====================

interface ReceiveMoneyRequest {
  CustomerName: string;
  CustomerMsisdn: string;
  CustomerEmail?: string;
  Channel: string;
  Amount: number;
  PrimaryCallbackUrl: string;
  Description: string;
  ClientReference: string;
}

interface ReceiveMoneyResponse {
  Message: string;
  ResponseCode: string;
  Data: {
    TransactionId: string;
    ClientReference: string;
    Amount: number;
    Charges: number;
    AmountCharged: number;
  };
}

export async function initiateHubtelReceiveMoney(params: {
  amount: number;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  network: string;
  description: string;
  transactionRef: string;
  callbackUrl?: string;
}): Promise<{ transactionId: string; status: string; message: string }> {
  try {
    console.log('=== HUBTEL SERVICE: initiateHubtelReceiveMoney START ===');
    console.log('Input params:', JSON.stringify(params, null, 2));

    const formattedPhone = formatPhoneForHubtel(params.customerPhone);
    console.log('Formatted phone:', formattedPhone);

    const channel = getHubtelChannel(params.network, false);
    console.log('Channel:', channel);

    const payload: ReceiveMoneyRequest = {
      CustomerName: params.customerName,
      CustomerMsisdn: formattedPhone,
      CustomerEmail: params.customerEmail,
      Channel: channel,
      Amount: params.amount,
      PrimaryCallbackUrl: params.callbackUrl || HUBTEL_PAYMENT_CALLBACK_URL,
      Description: params.description,
      ClientReference: params.transactionRef,
    };

    console.log('Hubtel API URL:', RECEIVE_MONEY_URL);
    console.log('Hubtel Payload:', maskToken(JSON.stringify(payload, null, 2)));
    console.log('Hubtel POS Sales ID:', HUBTEL_POS_SALES_ID);
    console.log('Hubtel Callback URL:', maskToken(HUBTEL_PAYMENT_CALLBACK_URL));

    console.log('Making POST request to Hubtel...');

    const response = await axios.post<ReceiveMoneyResponse>(
      RECEIVE_MONEY_URL,
      payload,
      {
        headers: {
          'Authorization': getAuthHeader(),
          'Content-Type': 'application/json',
        },
      }
    );

    console.log('Hubtel Response Status:', response.status);
    console.log('Hubtel Response Data:', JSON.stringify(response.data, null, 2));
    console.log('=== HUBTEL SERVICE: SUCCESS ===');

    return {
      transactionId: response.data.Data.TransactionId,
      status: response.data.ResponseCode === '0001' ? 'PENDING' : 'FAILED',
      message: response.data.Message,
    };
  } catch (error: any) {
    console.error('=== HUBTEL SERVICE: ERROR ===');
    console.error('Error name:', error.name);
    console.error('Error message:', error.message);
    console.error('Error code:', error.code);
    console.error('Response status:', error.response?.status);
    console.error('Response status text:', error.response?.statusText);
    console.error('Response data:', JSON.stringify(error.response?.data, null, 2));
    console.error('Response headers:', JSON.stringify(error.response?.headers, null, 2));
    console.error('Request URL:', error.config?.url);
    console.error('Request method:', error.config?.method);
    console.error('=== END HUBTEL SERVICE ERROR ===');

    throw new Error(error.response?.data?.Message || error.message || 'Failed to initiate payment');
  }
}

// ==================== DIRECT DEBIT - PREAPPROVAL ====================

interface PreapprovalInitiateRequest {
  clientReferenceId: string;
  customerMsisdn: string;
  channel: string;
  callbackUrl: string;
}

interface PreapprovalInitiateResponse {
  message: string;
  responseCode: string;
  data: {
    hubtelPreApprovalId: string;
    clientReferenceId: string;
    verificationType: 'USSD' | 'OTP';
    otpPrefix: string | null;
    preapprovalStatus: string;
  };
}

export async function initiatePreapproval(params: {
  customerId: string;
  customerPhone: string;
  network: string;
  clientReferenceId: string;
}): Promise<{
  hubtelPreapprovalId: string;
  clientReferenceId: string;
  verificationType: 'USSD' | 'OTP';
  otpPrefix: string | null;
  status: string;
}> {
  try {
    const formattedPhone = formatPhoneForHubtel(params.customerPhone);
    const channel = getHubtelChannel(params.network, true);

    const payload: PreapprovalInitiateRequest = {
      clientReferenceId: params.clientReferenceId,
      customerMsisdn: formattedPhone,
      channel: channel,
      callbackUrl: HUBTEL_PREAPPROVAL_CALLBACK_URL,
    };

    console.log('Initiating Hubtel Preapproval:', { ...payload, customerMsisdn: '***' });

    const response = await axios.post<PreapprovalInitiateResponse>(
      PREAPPROVAL_INITIATE_URL,
      payload,
      {
        headers: {
          'Authorization': getAuthHeader(),
          'Content-Type': 'application/json',
        },
      }
    );

    console.log('Hubtel Preapproval Response:', response.data);

    // Store preapproval in database
    await prisma.hubtelPreapproval.create({
      data: {
        customerId_uuid: params.customerId,
        customerMsisdn: formattedPhone,
        channel: channel,
        clientReferenceId: params.clientReferenceId,
        hubtelPreapprovalId: response.data.data.hubtelPreApprovalId,
        verificationType: response.data.data.verificationType,
        otpPrefix: response.data.data.otpPrefix,
        status: 'PENDING',
        metadata: JSON.stringify(response.data),
      },
    });

    return {
      hubtelPreapprovalId: response.data.data.hubtelPreApprovalId,
      clientReferenceId: response.data.data.clientReferenceId,
      verificationType: response.data.data.verificationType,
      otpPrefix: response.data.data.otpPrefix,
      status: response.data.data.preapprovalStatus,
    };
  } catch (error: any) {
    console.error('Hubtel Preapproval error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.message || 'Failed to initiate preapproval');
  }
}

interface VerifyOTPRequest {
  customerMsisdn: string;
  hubtelPreApprovalId: string;
  clientReferenceId: string;
  otpCode: string;
}

interface VerifyOTPResponse {
  message: string;
  responseCode: string;
  data: {
    hubtelPreApprovalId: string;
    preapprovalStatus: string;
  };
}

export async function verifyPreapprovalOTP(params: {
  customerPhone: string;
  hubtelPreapprovalId: string;
  clientReferenceId: string;
  otpCode: string;
}): Promise<{ status: string; message: string }> {
  try {
    const formattedPhone = formatPhoneForHubtel(params.customerPhone);

    const payload: VerifyOTPRequest = {
      customerMsisdn: formattedPhone,
      hubtelPreApprovalId: params.hubtelPreapprovalId,
      clientReferenceId: params.clientReferenceId,
      otpCode: params.otpCode,
    };

    console.log('Verifying Hubtel Preapproval OTP:', { ...payload, customerMsisdn: '***', otpCode: '***' });

    const response = await axios.post<VerifyOTPResponse>(
      PREAPPROVAL_VERIFY_OTP_URL,
      payload,
      {
        headers: {
          'Authorization': getAuthHeader(),
          'Content-Type': 'application/json',
        },
      }
    );

    console.log('Hubtel OTP Verification Response:', response.data);

    return {
      status: response.data.data.preapprovalStatus,
      message: response.data.message,
    };
  } catch (error: any) {
    console.error('Hubtel OTP Verification error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.message || 'Failed to verify OTP');
  }
}

export async function checkPreapprovalStatus(clientReferenceId: string): Promise<any> {
  try {
    const response = await axios.get(
      `${PREAPPROVAL_STATUS_URL}/${clientReferenceId}/status`,
      {
        headers: {
          'Authorization': getAuthHeader(),
        },
      }
    );

    return response.data;
  } catch (error: any) {
    console.error('Hubtel Preapproval Status error:', error.response?.data || error.message);
    throw new Error('Failed to check preapproval status');
  }
}

export async function cancelPreapproval(customerPhone: string): Promise<boolean> {
  try {
    const formattedPhone = formatPhoneForHubtel(customerPhone);

    const response = await axios.get(
      `${PREAPPROVAL_CANCEL_URL}/${formattedPhone}/cancel`,
      {
        headers: {
          'Authorization': getAuthHeader(),
        },
      }
    );

    return (response.data as any).data === true;
  } catch (error: any) {
    console.error('Hubtel Cancel Preapproval error:', error.response?.data || error.message);
    throw new Error('Failed to cancel preapproval');
  }
}

export async function reactivatePreapproval(params: {
  customerPhone: string;
}): Promise<{ success: boolean; message: string }> {
  try {
    const formattedPhone = formatPhoneForHubtel(params.customerPhone);

    const response = await axios.post(
      PREAPPROVAL_REACTIVATE_URL,
      {
        callbackUrl: HUBTEL_PREAPPROVAL_CALLBACK_URL,
        customerMsisdn: formattedPhone,
      },
      {
        headers: {
          'Authorization': getAuthHeader(),
          'Content-Type': 'application/json',
        },
      }
    );

    return {
      success: true,
      message: (response.data as any).message,
    };
  } catch (error: any) {
    console.error('Hubtel Reactivate Preapproval error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.message || 'Failed to reactivate preapproval');
  }
}

// ==================== DIRECT DEBIT - CHARGE ====================

export async function initiateDirectDebitCharge(params: {
  amount: number;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  network: string;
  description: string;
  transactionRef: string;
}): Promise<{ transactionId: string; status: string; message: string }> {
  try {
    const formattedPhone = formatPhoneForHubtel(params.customerPhone);
    const channel = getHubtelChannel(params.network, true); // Use direct debit channel

    const payload = {
      CustomerName: params.customerName,
      CustomerMsisdn: formattedPhone,
      CustomerEmail: params.customerEmail,
      Channel: channel, // Important: must use -direct-debit suffix
      Amount: params.amount,
      PrimaryCallbackUrl: HUBTEL_PAYMENT_CALLBACK_URL,
      Description: params.description,
      ClientReference: params.transactionRef,
    };

    console.log('Initiating Hubtel Direct Debit Charge:', { ...payload, CustomerMsisdn: '***' });

    const response = await axios.post<ReceiveMoneyResponse>(
      RECEIVE_MONEY_URL,
      payload,
      {
        headers: {
          'Authorization': getAuthHeader(),
          'Content-Type': 'application/json',
        },
      }
    );

    console.log('Hubtel Direct Debit Response:', response.data);

    return {
      transactionId: response.data.Data.TransactionId,
      status: response.data.ResponseCode === '0001' ? 'PENDING' : 'FAILED',
      message: response.data.Message,
    };
  } catch (error: any) {
    console.error('Hubtel Direct Debit error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.Message || 'Failed to initiate direct debit charge');
  }
}

// ==================== TRANSACTION STATUS CHECK ====================

export async function checkHubtelPaymentStatus(clientReference: string): Promise<any> {
  try {
    const response = await axios.get(
      `${TRANSACTION_STATUS_URL}?clientReference=${clientReference}`,
      {
        headers: {
          'Authorization': getAuthHeader(),
        },
      }
    );

    return response.data;
  } catch (error: any) {
    // "Not found" is normal for a payment the customer has not approved yet;
    // log it quietly rather than as an error on every poll.
    const notFound = error.response?.status === 404 || String(error.response?.data?.responseCode) === '404';
    if (notFound) console.log(`Hubtel status: ${clientReference} not found yet`);
    else console.error('Hubtel Status Check error:', error.response?.data || error.message);
    const e: any = new Error('Failed to check payment status');
    e.status = error.response?.status ?? null;
    e.notFound = notFound;
    throw e;
  }
}

// ==================== CALLBACK PROCESSING ====================

interface NormalizedHubtelCallback {
  responseCode: string;
  message: string;
  data: {
    amount?: number;
    amountAfterCharges?: number;
    amountCharged?: number;
    charges?: number;
    clientReference?: string;
    transactionId?: string;
    externalTransactionId?: string;
    paymentDate?: string;
    description?: string;
    status?: string;
    phoneNumber?: string;
  };
}

function normalizeHubtelCallback(callbackData: any): NormalizedHubtelCallback {
  const rawData = callbackData?.Data || callbackData?.data || {};
  const parseAmount = (value: unknown): number | undefined => {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  return {
    responseCode: String(callbackData?.ResponseCode || callbackData?.responseCode || '').trim(),
    message: String(callbackData?.Message || callbackData?.message || ''),
    data: {
      amount: parseAmount(rawData.Amount ?? rawData.amount),
      amountAfterCharges: parseAmount(rawData.AmountAfterCharges ?? rawData.amountAfterCharges),
      amountCharged: parseAmount(rawData.AmountCharged ?? rawData.amountCharged),
      charges: parseAmount(rawData.Charges ?? rawData.charges),
      clientReference: rawData.ClientReference || rawData.clientReference,
      transactionId: rawData.TransactionId || rawData.transactionId,
      externalTransactionId: rawData.ExternalTransactionId || rawData.externalTransactionId,
      paymentDate: rawData.PaymentDate || rawData.paymentDate,
      description: rawData.Description || rawData.description,
      status: rawData.Status || rawData.status,
      phoneNumber:
        rawData.CustomerMsisdn ||
        rawData.customerMsisdn ||
        rawData.PhoneNumber ||
        rawData.phoneNumber ||
        rawData.MobileNumber ||
        rawData.mobileNumber,
    },
  };
}

function resolveHubtelPaymentStatus(callbackData: NormalizedHubtelCallback): 'SUCCESS' | 'FAILED' | 'PENDING' {
  const responseCode = callbackData.responseCode.toUpperCase();
  const callbackStatus = String(callbackData.data.status || '').toUpperCase();

  if (responseCode === '0000' || ['SUCCESS', 'SUCCESSFUL', 'PAID', 'COMPLETED'].includes(callbackStatus)) {
    return 'SUCCESS';
  }

  if (responseCode === '2001' || ['FAILED', 'FAIL', 'REJECTED', 'DECLINED', 'CANCELLED'].includes(callbackStatus)) {
    return 'FAILED';
  }

  return 'PENDING';
}

export async function processHubtelCallback(callbackData: unknown): Promise<void> {
  try {
    console.log('Processing Hubtel callback:', callbackData);

    const normalizedCallback = normalizeHubtelCallback(callbackData);
    const {
      amount,
      amountAfterCharges,
      amountCharged,
      charges,
      clientReference,
      transactionId,
      externalTransactionId,
      paymentDate,
      description,
      phoneNumber,
    } = normalizedCallback.data;

    if (!clientReference) {
      console.error('No client reference in callback');
      return;
    }

    // Find the payment transaction
    const payment = await prisma.paymentTransaction.findUnique({
      where: { transactionRef: clientReference },
      include: {
        contract: {
          include: {
            installments: {
              where: { status: { in: ['PENDING', 'PARTIAL', 'OVERDUE'] } },
              orderBy: { installmentNo: 'asc' },
            },
            penalties: {
              where: OWED_PENALTY_WHERE,
            },
          },
        },
      },
    });

    if (!payment) {
      console.error('Payment not found for reference:', clientReference);
      return;
    }

    console.log(`Hubtel callback amounts: stored=${payment.amount}, Amount=${amount}, AmountAfterCharges=${amountAfterCharges}, AmountCharged=${amountCharged}, Charges=${charges}`);

    if (phoneNumber && payment.mobileMoneyNumber) {
      const normalizedStoredPhone = formatPhoneForHubtel(payment.mobileMoneyNumber);
      const normalizedCallbackPhone = formatPhoneForHubtel(phoneNumber);
      if (normalizedStoredPhone !== normalizedCallbackPhone) {
        throw new Error(`Callback phone mismatch for ${payment.transactionRef}`);
      }
    }

    const paymentStatus = resolveHubtelPaymentStatus(normalizedCallback);
    const failureReason = paymentStatus === 'FAILED'
      ? description || normalizedCallback.message || 'Payment failed - insufficient funds or customer rejection'
      : '';

    if (payment.status === 'SUCCESS') {
      console.log('Ignoring Hubtel callback for already successful payment:', payment.transactionRef);
      return;
    }

    if (payment.status === paymentStatus && paymentStatus !== 'PENDING') {
      console.log('Ignoring duplicate Hubtel callback:', payment.transactionRef);
      return;
    }

    if (paymentStatus === 'PENDING' && payment.status !== 'PENDING') {
      console.log('Ignoring non-terminal Hubtel callback for settled payment:', payment.transactionRef);
      return;
    }

    // Get retry settings for calculating next retry
    const retrySettings = await getRetrySettings();
    const nextRetryAt =
      paymentStatus === 'FAILED' && payment.retryCount < retrySettings.maxRetryAttempts
        ? calculateNextRetryDate(
            payment.retryCount,
            retrySettings.retrySchedule,
            retrySettings.retryIntervalHours
          )
        : null;

    // Only a payment still waiting, or marked failed, can change here. A
    // reversed one stays reversed: a late or repeated callback must not credit
    // it again.
    const updatedPayment = await prisma.paymentTransaction.updateMany({
      where: {
        id: payment.id,
        status: { in: ['PENDING', 'FAILED'] },
      },
      data: {
        status: paymentStatus,
        externalRef: externalTransactionId || transactionId || payment.externalRef,
        paymentDate: paymentStatus === 'SUCCESS'
          ? (paymentDate ? new Date(paymentDate) : new Date())
          : null,
        metadata: JSON.stringify(callbackData),
        failureReason: paymentStatus === 'FAILED' ? failureReason : null,
        nextRetryAt,
      },
    });

    if (updatedPayment.count === 0) {
      console.log('Ignoring duplicate Hubtel callback after status check:', payment.transactionRef);
      return;
    }

    // If payment successful, update contract and installments
    if (paymentStatus === 'SUCCESS' && payment.contract) {
      await processSuccessfulPayment(payment, payment.contract);
    }

    // If payment failed, send notification to customer
    if (
      paymentStatus === 'FAILED' &&
      retrySettings.notifyCustomerOnFailure &&
      retrySettings.sendSMSOnFailure
    ) {
      try {
        const contract = await prisma.hirePurchaseContract.findUnique({
          where: { id: payment.contractId },
          include: { customer: true },
        });

        if (contract) {
          await sendPaymentFailureNotification({
            customerFirstName: contract.customer.firstName,
            customerLastName: contract.customer.lastName,
            customerEmail: contract.customer.email || undefined,
            customerPhone: contract.customer.phone,
            customerId: contract.customer.id_uuid!,
            contractNumber: contract.contractNumber,
            contractId: contract.id,
            amount: payment.amount,
            failureReason: failureReason,
            transactionRef: payment.transactionRef,
            nextRetryDate: nextRetryAt || undefined,
          });
        }
      } catch (notificationError) {
        console.error('Error sending payment failure notification:', notificationError);
        // Don't throw - notification failure shouldn't break payment processing
      }
    }

    console.log('Payment callback processed successfully:', payment.transactionRef);
  } catch (error) {
    console.error('Error processing Hubtel callback:', error);
    throw error;
  }
}

interface NormalizedPreapprovalCallback {
  customerMsisdn?: string;
  verificationType?: string;
  preapprovalStatus: string;
  hubtelPreapprovalId?: string;
  clientReferenceId?: string;
  createdAt?: string;
}

function normalizePreapprovalCallback(callbackData: any): NormalizedPreapprovalCallback {
  return {
    customerMsisdn: callbackData?.CustomerMsisdn || callbackData?.customerMsisdn,
    verificationType: callbackData?.VerificationType || callbackData?.verificationType,
    preapprovalStatus: String(callbackData?.PreapprovalStatus || callbackData?.preapprovalStatus || ''),
    hubtelPreapprovalId: callbackData?.HubtelPreapprovalId || callbackData?.hubtelPreapprovalId,
    clientReferenceId: callbackData?.ClientReferenceId || callbackData?.clientReferenceId,
    createdAt: callbackData?.CreatedAt || callbackData?.createdAt,
  };
}

export async function processPreapprovalCallback(callbackData: unknown): Promise<void> {
  try {
    console.log('Processing Hubtel preapproval callback:', callbackData);

    const normalizedCallback = normalizePreapprovalCallback(callbackData);
    const { clientReferenceId, preapprovalStatus, hubtelPreapprovalId, customerMsisdn } = normalizedCallback;

    if (!clientReferenceId) {
      console.error('No client reference in preapproval callback');
      return;
    }

    // Find the preapproval
    const preapproval = await prisma.hubtelPreapproval.findUnique({
      where: { clientReferenceId: clientReferenceId },
    });

    if (!preapproval) {
      console.error('Preapproval not found for reference:', clientReferenceId);
      return;
    }

    if (hubtelPreapprovalId && preapproval.hubtelPreapprovalId && preapproval.hubtelPreapprovalId !== hubtelPreapprovalId) {
      throw new Error(`Preapproval callback id mismatch for ${clientReferenceId}`);
    }

    if (customerMsisdn && formatPhoneForHubtel(customerMsisdn) !== preapproval.customerMsisdn) {
      throw new Error(`Preapproval callback phone mismatch for ${clientReferenceId}`);
    }

    const nextStatus = preapprovalStatus.toUpperCase();
    if (!nextStatus) {
      throw new Error(`Missing preapproval status for ${clientReferenceId}`);
    }

    if (preapproval.status === 'APPROVED' && nextStatus !== 'APPROVED') {
      console.log('Ignoring preapproval status downgrade:', clientReferenceId);
      return;
    }

    if (preapproval.status === nextStatus) {
      console.log('Ignoring duplicate preapproval callback:', clientReferenceId);
      return;
    }

    // Update preapproval status
    const updateData: any = {
      status: nextStatus,
      metadata: JSON.stringify(callbackData),
    };

    if (nextStatus === 'APPROVED') {
      updateData.approvedAt = new Date();
    }

    await prisma.hubtelPreapproval.update({
      where: { id: preapproval.id },
      data: updateData,
    });

    console.log('Preapproval callback processed successfully:', clientReferenceId);
  } catch (error) {
    console.error('Error processing preapproval callback:', error);
    throw error;
  }
}

// ==================== HELPER FUNCTIONS ====================

async function processSuccessfulPayment(payment: any, contract: any): Promise<void> {
  // An unlock's charge is the company's fee, not money towards the contract.
  let remainingAmount = roundMoney(payment.amount - (payment.unlockFee ?? 0));

  await prisma.$transaction(async (tx) => {
    const allocation = await allocatePaymentAcrossContract({
      contractId: contract.id,
      installments: contract.installments,
      amount: remainingAmount,
      tx,
    });
    remainingAmount = allocation.remaining;

    // Recalculate totals from all successful payments to prevent drift
    const allSuccessfulPayments = await tx.paymentTransaction.findMany({
      where: { contractId: contract.id, status: 'SUCCESS' },
    });
    const paymentsSum = allSuccessfulPayments.reduce((sum: number, p: any) => sum + p.amount - (p.unlockFee ?? 0), 0);
    const newTotalPaid = roundMoney(contract.depositAmount + paymentsSum);
    const newOutstandingBalance = roundMoney(contract.totalPrice - newTotalPaid);

    const contractUpdate: any = {
      totalPaid: newTotalPaid,
      outstandingBalance: Math.max(0, newOutstandingBalance),
    };

    // Same rule as the manual path: unpaid penalties block completion, because
    // completing releases the device and with it any means of collecting them.
    const current = await tx.hirePurchaseContract.findUnique({
      where: { id: contract.id },
      select: { penaltyOutstanding: true, completedAt: true },
    });
    const penaltyDue = current?.penaltyOutstanding ?? 0;

    if (newOutstandingBalance <= 0.005 && penaltyDue <= 0.005) {
      contractUpdate.status = 'COMPLETED';
      contractUpdate.outstandingBalance = 0;
      // Completion pay and the cluster scorecard count completions by this
      // date; without it a contract paid off through Hubtel never counted.
      contractUpdate.completedAt = current?.completedAt ?? new Date();
    }

    await tx.hirePurchaseContract.update({
      where: { id: contract.id },
      data: contractUpdate,
    });
  });

  // A charge made for a paid temporary unlock opens the window now that the
  // money is in; the evaluation below is what actually opens the phone.
  await applyTemporaryUnlock(payment.transactionRef, payment.id);

  // Close any unlock window or agent bar this payment has just settled,
  // before the device is judged — otherwise both wait for tomorrow's cron.
  await settleTemporaryUnlockOnPayment(contract.id);
  await safelyEvaluateManagedDeviceForContract(contract.id);
  notifyPayTrigger(contract.id, 'PAYMENT');
}

export default {
  initiateHubtelReceiveMoney,
  initiateDirectDebitCharge,
  initiatePreapproval,
  verifyPreapprovalOTP,
  checkPreapprovalStatus,
  cancelPreapproval,
  reactivatePreapproval,
  checkHubtelPaymentStatus,
  processHubtelCallback,
  processPreapprovalCallback,
  formatPhoneForHubtel,
  getHubtelChannel,
};
