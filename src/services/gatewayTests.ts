/**
 * The payment test page (super admins): small real payments through Paystack
 * or Hubtel, in either direction, that belong to no contract, customer, agent
 * or commission month. Nothing here is ever credited or marked paid.
 *
 *  - COLLECT through Hubtel: a Receive Money prompt to a phone (Paystack
 *    collection tests live in paystackTestController);
 *  - PAYOUT through Paystack or Hubtel: money sent to a phone, the way
 *    commission is paid.
 *
 * Everything is kept in the audit trail: the start (GATEWAY_TEST) and every
 * answer, status check, callback or webhook (GATEWAY_TEST_RESULT).
 */
import crypto from 'crypto';
import prisma from '../config/database';
import { createAuditLog } from './auditService';
import * as paystack from './gateways/paystack';
import { checkHubtelPaymentStatus, initiateHubtelReceiveMoney } from './hubtelService';
import { hubtelPayoutStatus, hubtelSendMoney, hubtelSendMoneySetupBlock } from './payouts/hubtelSendMoney';
import { payoutSmsText, transferReference } from './payouts/commissionPayouts';

export type TestKind = 'COLLECT' | 'PAYOUT';
export type TestGateway = 'PAYSTACK' | 'HUBTEL';
export type TestState = 'PENDING' | 'SUCCESS' | 'FAILED' | 'REVERSED' | 'OTP' | 'UNKNOWN';

const FINAL: TestState[] = ['SUCCESS', 'FAILED', 'REVERSED'];
const MIN = 0.1;
const MAX = 5;
const HUBTEL_COLLECT_PREFIX = 'HBTEST';

export class GatewayTestError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const isPayoutTestRef = (ref: string | null | undefined) => !!ref && /^cmt\d{4}[0-9a-f]{24}$/.test(ref);
export const isHubtelCollectTestRef = (ref: string | null | undefined) => !!ref && ref.startsWith(HUBTEL_COLLECT_PREFIX);

const mask = (phone: string) => { const d = phone.replace(/\D/g, ''); return d.length >= 6 ? `${d.slice(0, 3)}****${d.slice(-3)}` : '****'; };
const parse = (json: string | null): Record<string, any> => { try { return json ? JSON.parse(json) : {}; } catch { return {}; } };

function validate(input: { amount: unknown; phone: unknown; network: unknown }) {
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount < MIN || amount > MAX) throw new GatewayTestError(`A test payment must be between GHS ${MIN.toFixed(2)} and GHS ${MAX.toFixed(2)}.`);
  const digits = String(input.phone || '').replace(/\D/g, '');
  const phone = digits.startsWith('233') ? `0${digits.slice(3)}` : digits;
  if (!/^0[235]\d{8}$/.test(phone)) throw new GatewayTestError('Enter a valid 10-digit Mobile Money number, e.g. 024xxxxxxx.');
  const network = paystack.normaliseNetwork(String(input.network || ''));
  if (!network) throw new GatewayTestError('Choose MTN, Telecel or AirtelTigo.');
  return { amount, phone, network };
}

export function gatewayTestBlock(kind: TestKind, gateway: TestGateway): string | null {
  if (gateway === 'PAYSTACK') return paystack.isPaystackConfigured() ? null : 'No Paystack secret key is set on the server.';
  if (kind === 'PAYOUT') return hubtelSendMoneySetupBlock();
  if (!process.env.HUBTEL_POS_SALES_ID) return 'No Hubtel POS Sales ID is set on the server (HUBTEL_POS_SALES_ID).';
  if (!process.env.HUBTEL_API_KEY || !process.env.HUBTEL_API_SECRET) return 'Hubtel API keys are not set on the server.';
  return null;
}

async function keep(reference: string, source: string, r: { state: TestState; message?: string; code?: string | null; fee?: number | null; externalRef?: string | null }, userId?: string) {
  await createAuditLog({
    userId,
    action: 'GATEWAY_TEST_RESULT',
    entity: 'GatewayTest',
    entityId: reference,
    newValues: { source, state: r.state, code: r.code ?? null, fee: r.fee ?? null, externalRef: r.externalRef ?? null, message: String(r.message ?? '').slice(0, 400) },
  }).catch(() => undefined);
}

/** Start a test: money in (COLLECT) or out (PAYOUT), through Paystack or Hubtel. Paystack COLLECT uses its own test flow. */
export async function startGatewayTest(params: { adminId: string; kind: TestKind; gateway: TestGateway; amount: unknown; phone: unknown; network: unknown }) {
  const { kind, gateway } = params;
  if (kind === 'COLLECT' && gateway === 'PAYSTACK') throw new GatewayTestError('Paystack collection tests use the Paystack collect tab.');
  const block = gatewayTestBlock(kind, gateway);
  if (block) throw new GatewayTestError(block, 409);
  const { amount, phone, network } = validate(params);
  const now = new Date();
  const reference = kind === 'PAYOUT'
    ? transferReference('TEST', `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`)
    : `${HUBTEL_COLLECT_PREFIX}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  await createAuditLog({
    userId: params.adminId,
    action: 'GATEWAY_TEST',
    entity: 'GatewayTest',
    entityId: reference,
    newValues: { reference, kind, gateway, amount, network, phone: mask(phone), keyMode: gateway === 'PAYSTACK' ? paystack.paystackKeyMode() : null },
  });

  let result: { state: TestState; message: string; code?: string | null; fee?: number | null; externalRef?: string | null };
  try {
    if (kind === 'COLLECT') {
      const r = await initiateHubtelReceiveMoney({ amount, customerName: 'Payment test', customerPhone: phone, network, description: 'Payment test', transactionRef: reference });
      result = { state: r.status === 'PENDING' ? 'PENDING' : 'FAILED', message: r.status === 'PENDING' ? 'Prompt sent: approve it on the phone.' : r.message, externalRef: r.transactionId };
    } else if (gateway === 'PAYSTACK') {
      const recipient = await paystack.createMobileMoneyRecipient({ name: 'Payout test', phone, network, description: 'Payment test page' });
      const r = await paystack.initiateTransfer({ amount, recipientCode: recipient, reference, reason: payoutSmsText('TEST') });
      result = r.state === 'OTP'
        ? { state: 'FAILED', message: 'Paystack is asking for a one-time code for transfers. Switch off "Confirm transfers with OTP" in the Paystack dashboard.', externalRef: r.transferCode }
        : { state: r.state, message: r.message, externalRef: r.transferCode };
    } else {
      const r = await hubtelSendMoney({ amount, phone, network, name: 'Payout test', reference, description: payoutSmsText('TEST') });
      result = { state: r.state, message: r.message, code: r.code, fee: r.fee, externalRef: r.externalRef };
    }
  } catch (err: any) {
    result = { state: 'UNKNOWN', message: `No clear answer from ${gateway === 'PAYSTACK' ? 'Paystack' : 'Hubtel'}: ${err?.code || err?.message || err}. Use "Check status" in a few minutes; if it timed out, the server's IP may not be whitelisted.` };
  }
  await keep(reference, 'start', result, params.adminId);
  return { reference, kind, gateway, amount, network, ...result };
}

/** Ask the gateway where the test stands, and keep the answer. */
export async function checkGatewayTest(reference: string, adminId: string) {
  const start = await prisma.auditLog.findFirst({ where: { action: 'GATEWAY_TEST', entityId: reference }, select: { newValues: true } });
  if (!start) throw new GatewayTestError('Test not found', 404);
  const t = parse(start.newValues);
  let r: { state: TestState; message: string; code?: string | null; fee?: number | null; externalRef?: string | null };
  try {
    if (t.kind === 'COLLECT') {
      let body: any = null;
      try {
        body = await checkHubtelPaymentStatus(reference);
      } catch (err: any) {
        if (!err?.notFound) throw Object.assign(new Error(err?.message || 'Hubtel status check failed'), { response: { status: err?.status } });
      }
      if (!body) r = { state: 'PENDING', message: 'Hubtel does not have it yet (not approved, or still processing).' };
      else {
        const raw = String(body.data?.status || body.Data?.Status || body.data?.Status || '').toUpperCase();
        const state: TestState = ['PAID', 'SUCCESS', 'SUCCESSFUL', 'COMPLETED'].includes(raw) ? 'SUCCESS'
          : ['FAILED', 'FAIL', 'REJECTED', 'DECLINED', 'CANCELLED', 'EXPIRED'].includes(raw) ? 'FAILED'
          : raw === 'REFUNDED' ? 'REVERSED' : 'PENDING';
        r = { state, message: `Hubtel status: ${raw || 'unknown'}`, fee: Number.isFinite(Number(body.data?.charges)) ? Number(body.data.charges) : null, externalRef: body.data?.transactionId ?? null };
      }
    } else if (t.gateway === 'PAYSTACK') {
      const v = await paystack.verifyTransfer(reference);
      r = v.state === 'NOT_FOUND'
        ? { state: 'FAILED', message: 'Paystack has no transfer with this reference: nothing was sent.' }
        : { state: v.state === 'OTP' ? 'FAILED' : v.state, message: v.message || `Paystack status: ${v.state.toLowerCase()}`, externalRef: v.transferCode };
    } else {
      const h = await hubtelPayoutStatus(reference);
      r = h.state === 'NOT_FOUND'
        ? { state: 'PENDING', message: 'Hubtel does not know this reference yet. If it stays like this, check the Hubtel dashboard.' }
        : { state: h.state, message: h.message || `Hubtel status: ${h.state.toLowerCase()}`, fee: h.fee, externalRef: h.externalRef };
    }
  } catch (err: any) {
    const status = err?.response?.status;
    r = { state: 'UNKNOWN', message: status === 403 ? 'Hubtel refused this server’s address (403): ask Hubtel to whitelist the server IP for the status check.' : status === 401 ? 'Hubtel did not accept the API keys (401).' : `Could not check${status ? ` (HTTP ${status})` : ''}: ${err?.message || err}` };
  }
  await keep(reference, 'status check', r, adminId);
  return getGatewayTest(reference);
}

/** A callback or webhook for a test reference: kept so the page shows that notifications arrive. */
export async function recordGatewayTestNotification(reference: string, source: string, r: { state: TestState; message?: string; code?: string | null; fee?: number | null; externalRef?: string | null }) {
  const start = await prisma.auditLog.findFirst({ where: { action: 'GATEWAY_TEST', entityId: reference }, select: { id: true } });
  if (!start) return false;
  await keep(reference, source, r);
  return true;
}

function summarise(start: any, results: any[]) {
  const t = parse(start.newValues);
  const steps: Array<Record<string, any>> = results.map((x) => ({ at: x.createdAt, ...parse(x.newValues) }));
  // The latest final answer wins; otherwise the latest answer.
  const final = [...steps].reverse().find((s) => FINAL.includes(s.state));
  const latest = final ?? steps[steps.length - 1];
  return {
    reference: start.entityId,
    at: start.createdAt,
    by: start.user ? `${start.user.firstName} ${start.user.lastName}`.trim() : null,
    kind: t.kind, gateway: t.gateway, amount: t.amount, network: t.network, phone: t.phone, keyMode: t.keyMode ?? null,
    state: (latest?.state ?? 'UNKNOWN') as TestState,
    notified: steps.some((s) => s.source === 'callback' || s.source === 'webhook'),
    steps,
  };
}

export async function getGatewayTest(reference: string) {
  const start = await prisma.auditLog.findFirst({ where: { action: 'GATEWAY_TEST', entityId: reference }, select: { entityId: true, newValues: true, createdAt: true, user: { select: { firstName: true, lastName: true } } } });
  if (!start) throw new GatewayTestError('Test not found', 404);
  const results = await prisma.auditLog.findMany({ where: { action: 'GATEWAY_TEST_RESULT', entityId: reference }, orderBy: { createdAt: 'asc' }, select: { newValues: true, createdAt: true } });
  return summarise(start, results);
}

export async function listGatewayTests() {
  const starts = await prisma.auditLog.findMany({
    where: { action: 'GATEWAY_TEST' }, orderBy: { createdAt: 'desc' }, take: 20,
    select: { entityId: true, newValues: true, createdAt: true, user: { select: { firstName: true, lastName: true } } },
  });
  const refs = starts.map((s) => s.entityId).filter((x): x is string => !!x);
  const results = refs.length
    ? await prisma.auditLog.findMany({ where: { action: 'GATEWAY_TEST_RESULT', entityId: { in: refs } }, orderBy: { createdAt: 'asc' }, select: { entityId: true, newValues: true, createdAt: true } })
    : [];
  return starts.map((s) => {
    const { steps, ...rest } = summarise(s, results.filter((r) => r.entityId === s.entityId));
    return { ...rest, lastMessage: steps[steps.length - 1]?.message ?? '' };
  });
}

export function gatewayTestSetup() {
  return {
    paystack: { collect: gatewayTestBlock('COLLECT', 'PAYSTACK'), payout: gatewayTestBlock('PAYOUT', 'PAYSTACK'), keyMode: paystack.isPaystackConfigured() ? paystack.paystackKeyMode() : null },
    hubtel: { collect: gatewayTestBlock('COLLECT', 'HUBTEL'), payout: gatewayTestBlock('PAYOUT', 'HUBTEL'), payoutsSwitchedOn: process.env.HUBTEL_PAYOUTS_ENABLED === 'true' },
  };
}
