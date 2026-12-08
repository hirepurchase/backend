/**
 * Hubtel Direct Send Money: pays a Mobile Money wallet from the Hubtel
 * disbursement account. Lined up with Hubtel's "Direct Send Money" docs:
 *
 *  - send:   POST https://smp.hubtel.com/api/merchants/{account}/send/mobilemoney
 *            answers 0001 (accepted, a callback follows), 0000 (done) or a failure code;
 *  - status: GET  https://smrsc.hubtel.com/api/merchants/{account}/transactions/status?clientReference=…
 *            answers ResponseCode "success" with Data.transactionStatus;
 *            only to be used when no callback has come after 5 minutes;
 *  - callback: POST to PrimaryCallbackURL with ResponseCode and Data (ClientReference, …),
 *            from Hubtel's IP 18.202.122.131;
 *  - our server's IP must be whitelisted by Hubtel, otherwise 403 or a timeout;
 *  - ClientReference: at most 36 characters, never reused.
 *
 * Stays off unless HUBTEL_PAYOUTS_ENABLED=true.
 *   HUBTEL_DISBURSEMENT_ACCOUNT (or HUBTEL_PREPAID_DEPOSIT_ID) = the Disbursement Account Number
 *   HUBTEL_SEND_MONEY_URL, HUBTEL_SEND_MONEY_STATUS_URL (optional overrides; {ref} = our reference)
 *   HUBTEL_PAYOUT_CALLBACK_URL (where Hubtel reports the result)
 */
import axios from 'axios';
import { getHubtelChannel } from '../hubtelService';
import { appendWebhookToken } from '../../utils/callbackSecurity';

const TIMEOUT_MS = 20_000;

function depositId(): string {
  return (process.env.HUBTEL_DISBURSEMENT_ACCOUNT || process.env.HUBTEL_PREPAID_DEPOSIT_ID || '').trim();
}

export function isHubtelPayoutReady(): boolean {
  return !hubtelPayoutBlockReason();
}

export function hubtelPayoutBlockReason(): string | null {
  if (process.env.HUBTEL_PAYOUTS_ENABLED !== 'true') return 'Hubtel payouts are not switched on on the server (HUBTEL_PAYOUTS_ENABLED).';
  return hubtelSendMoneySetupBlock();
}

/** What is missing to call Send Money at all (a test may run before payouts are switched on). */
export function hubtelSendMoneySetupBlock(): string | null {
  if (!depositId()) return 'No Hubtel Disbursement Account Number is set on the server (HUBTEL_DISBURSEMENT_ACCOUNT).';
  if (!process.env.HUBTEL_PAYOUT_CALLBACK_URL) return 'No Hubtel payout callback address is set on the server (HUBTEL_PAYOUT_CALLBACK_URL).';
  if (!process.env.HUBTEL_API_KEY || !process.env.HUBTEL_API_SECRET) return 'Hubtel API keys are not set on the server.';
  return null;
}

function auth(): string {
  return `Basic ${Buffer.from(`${process.env.HUBTEL_API_KEY}:${process.env.HUBTEL_API_SECRET}`).toString('base64')}`;
}

function sendUrl(): string {
  return process.env.HUBTEL_SEND_MONEY_URL || `https://smp.hubtel.com/api/merchants/${depositId()}/send/mobilemoney`;
}

function statusUrl(reference: string): string {
  const tpl = process.env.HUBTEL_SEND_MONEY_STATUS_URL || `https://smrsc.hubtel.com/api/merchants/${depositId()}/transactions/status?clientReference={ref}`;
  return tpl.replace('{ref}', encodeURIComponent(reference));
}

function to233(phone: string): string {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('233')) return d;
  if (d.startsWith('0')) return `233${d.slice(1)}`;
  return d;
}

export type HubtelPayoutState = 'PENDING' | 'SUCCESS' | 'FAILED' | 'REVERSED';

/** Plain reasons for Hubtel's failure codes. */
const FAILURE_REASON: Record<string, string> = {
  '2001': 'The number is not registered for mobile money, or the network is wrong',
  '3050': 'The number is not registered for mobile money, or the network is wrong',
  '4000': 'Hubtel rejected the request details',
  '4075': 'Not enough money in the Hubtel disbursement account. Top it up and send again',
  '5000': 'Hubtel had an internal error. Try again later',
};

export function hubtelFailureReason(code: string | undefined, description?: string): string {
  const c = String(code || '');
  const plain = FAILURE_REASON[c];
  const theirs = String(description || '').trim();
  if (plain) return `${plain}${theirs ? ` (Hubtel ${c}: ${theirs})` : ` (Hubtel ${c})`}`.slice(0, 250);
  return (theirs || `Hubtel answered ${c || 'without a code'}`).slice(0, 250);
}

/** The send answer and the callback: 0000 done, 0001 accepted/pending, anything else failed. */
function stateOfCode(code: string | undefined): HubtelPayoutState {
  const c = String(code ?? '').trim();
  if (c === '0000') return 'SUCCESS';
  if (c === '0001' || !c) return 'PENDING';
  return 'FAILED';
}

/** The status check's Data.transactionStatus. */
function stateOfStatus(status: string | undefined): HubtelPayoutState {
  const s = String(status ?? '').trim().toLowerCase();
  if (['success', 'successful', 'paid', 'completed'].includes(s)) return 'SUCCESS';
  if (['reversed', 'refunded'].includes(s)) return 'REVERSED';
  if (['failed', 'failure', 'declined', 'rejected', 'cancelled'].includes(s)) return 'FAILED';
  return 'PENDING';
}

const pick = (o: any, ...keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null) return o[k];
  return undefined;
};

function feeOf(d: any): number | null {
  const f = Number(pick(d, 'Charges', 'charges', 'Fees', 'fees'));
  return Number.isFinite(f) ? f : null;
}

export interface HubtelPayoutResult {
  state: HubtelPayoutState;
  externalRef: string | null;
  message: string;
  code: string | null;
  fee: number | null;
  httpStatus?: number;
}

export async function hubtelSendMoney(input: { amount: number; phone: string; network: string; name: string; reference: string; description: string }): Promise<HubtelPayoutResult> {
  if (input.reference.length > 36) throw new Error('Hubtel ClientReference must be 36 characters or fewer');
  try {
    const res = await axios.post(sendUrl(), {
      RecipientName: input.name.slice(0, 100),
      RecipientMsisdn: to233(input.phone),
      Channel: getHubtelChannel(input.network),
      Amount: Math.round(input.amount * 100) / 100,
      PrimaryCallbackURL: appendWebhookToken(process.env.HUBTEL_PAYOUT_CALLBACK_URL || ''),
      Description: input.description.slice(0, 100),
      ClientReference: input.reference,
    }, { headers: { Authorization: auth(), 'Content-Type': 'application/json' }, timeout: TIMEOUT_MS });
    const body: any = res.data ?? {};
    const d = pick(body, 'Data', 'data') ?? {};
    const code = String(pick(body, 'ResponseCode', 'responseCode') ?? '');
    const state = stateOfCode(code);
    const description = String(pick(d, 'Description', 'description') ?? pick(body, 'Message', 'message') ?? '');
    return {
      state,
      externalRef: pick(d, 'TransactionId', 'transactionId') ?? null,
      message: state === 'FAILED' ? hubtelFailureReason(code, description) : description,
      code: code || null,
      fee: feeOf(d),
      httpStatus: res.status,
    };
  } catch (error: any) {
    if (!error?.response) throw error; // no answer: checked by reference later
    const status = error.response.status;
    const body = error.response.data ?? {};
    const code = String(pick(body, 'ResponseCode', 'responseCode') ?? '');
    const description = String(pick(pick(body, 'Data', 'data') ?? {}, 'Description', 'description') ?? pick(body, 'Message', 'message') ?? '');
    if (status === 403) {
      return { state: 'FAILED', externalRef: null, code: code || null, fee: null, httpStatus: status, message: 'Hubtel refused this server’s address (403). Ask Hubtel to whitelist the server IP for Send Money.' };
    }
    if (status === 401) {
      return { state: 'FAILED', externalRef: null, code: code || null, fee: null, httpStatus: status, message: 'Hubtel did not accept the API keys (401). Check HUBTEL_API_KEY and HUBTEL_API_SECRET.' };
    }
    if (status >= 500 && !code) throw error; // their side broke mid-way: check by reference, never assume failed
    return { state: 'FAILED', externalRef: null, code: code || null, fee: null, httpStatus: status, message: hubtelFailureReason(code, description || `HTTP ${status}`) };
  }
}

export async function hubtelPayoutStatus(reference: string): Promise<{ state: HubtelPayoutState | 'NOT_FOUND'; externalRef: string | null; message: string; fee: number | null }> {
  try {
    const res = await axios.get(statusUrl(reference), { headers: { Authorization: auth() }, timeout: TIMEOUT_MS });
    const body: any = res.data ?? {};
    const code = String(pick(body, 'ResponseCode', 'responseCode') ?? '').toLowerCase();
    const d = pick(body, 'Data', 'data');
    if (!d || (code && code !== 'success' && code !== '0000')) {
      return { state: 'NOT_FOUND', externalRef: null, fee: null, message: String(pick(body, 'Message', 'message') ?? 'Not found at Hubtel') };
    }
    const state = stateOfStatus(pick(d, 'transactionStatus', 'TransactionStatus', 'Status', 'status'));
    return {
      state,
      externalRef: pick(d, 'TransactionId', 'transactionId') ?? null,
      fee: feeOf(d),
      message: state === 'FAILED' ? `Hubtel reports the payment failed${pick(d, 'Description', 'description') ? `: ${pick(d, 'Description', 'description')}` : ''}` : '',
    };
  } catch (error: any) {
    if (error?.response?.status === 404) return { state: 'NOT_FOUND', externalRef: null, fee: null, message: 'Not found at Hubtel' };
    throw error;
  }
}

/** Reads a Hubtel payout callback: our reference and the outcome. */
export function parseHubtelPayoutCallback(body: any): { reference: string | null; state: HubtelPayoutState; externalRef: string | null; message: string; code: string | null; fee: number | null } {
  const d = pick(body, 'Data', 'data') ?? {};
  const code = String(pick(body, 'ResponseCode', 'responseCode') ?? '');
  const state = stateOfCode(code);
  const description = String(pick(d, 'Description', 'description') ?? pick(body, 'Message', 'message') ?? '');
  return {
    reference: pick(d, 'ClientReference', 'clientReference') ?? pick(body, 'ClientReference', 'clientReference') ?? null,
    state,
    externalRef: pick(d, 'TransactionId', 'transactionId') ?? null,
    message: state === 'FAILED' ? hubtelFailureReason(code, description) : description,
    code: code || null,
    fee: feeOf(d),
  };
}
