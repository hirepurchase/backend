import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/database';
import { AuthenticatedRequest, AdminUserPayload } from '../types';
import { isWebhookTokenConfigured, validateWebhookRequest } from '../utils/callbackSecurity';
import { parseHubtelPayoutCallback } from '../services/payouts/hubtelSendMoney';
import {
  PayoutError,
  getPayoutGateway,
  gatewayBlock,
  HUBTEL_CALLBACK_IPS,
  handleHubtelPayoutCallback,
  hubtelTestSend,
  listPayable,
  sendPayouts,
  setPayoutGateway,
} from '../services/payouts/commissionPayouts';
import { isPaystackConfigured } from '../services/gateways/paystack';
import { fundingReport } from '../services/payouts/fundingReport';
import { hubtelPayoutBlockReason } from '../services/payouts/hubtelSendMoney';

const me = (req: AuthenticatedRequest) => req.user as AdminUserPayload;

function fail(res: Response, error: unknown) {
  if (error instanceof PayoutError) return res.status(error.status).json({ error: error.message });
  console.error('Commission payout error:', error);
  return res.status(500).json({ error: 'Something went wrong' });
}

// GET /commission-payouts/funding/:month — how much must be in the payout account for the month
export async function getFunding(req: AuthenticatedRequest, res: Response) {
  try {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.params.month)) throw new PayoutError('Month must be YYYY-MM');
    res.json(await fundingReport(req.params.month));
  } catch (e) { fail(res, e); }
}

// GET /commission-payouts/:kind/:month
export async function getPayable(req: AuthenticatedRequest, res: Response) {
  try {
    if (!/^\d{4}-\d{2}$/.test(req.params.month)) throw new PayoutError('Month must be YYYY-MM');
    res.json(await listPayable(req.params.kind, req.params.month));
  } catch (e) { fail(res, e); }
}

// POST /commission-payouts/:kind/:month/send { items: [{ payoutId, confirmMismatch }], password }
export async function postSend(req: AuthenticatedRequest, res: Response) {
  try {
    const admin = me(req);
    const password = String(req.body?.password || '');
    if (!password) throw new PayoutError('Enter your password to confirm.');
    const user = await prisma.adminUser.findUnique({ where: { id: admin.id }, select: { password: true } });
    if (!user || !(await bcrypt.compare(password, user.password))) throw new PayoutError('Password is incorrect.', 400);
    const items = Array.isArray(req.body?.items) ? req.body.items.map((i: any) => ({ payoutId: String(i?.payoutId || ''), confirmMismatch: Boolean(i?.confirmMismatch) })) : [];
    res.json(await sendPayouts({ kind: req.params.kind, month: req.params.month, items, adminId: admin.id }));
  } catch (e) { fail(res, e); }
}

// GET /commission-payouts/settings
export async function getPayoutSettings(_req: AuthenticatedRequest, res: Response) {
  try {
    const gateway = await getPayoutGateway();
    res.json({
      gateway,
      gatewayBlock: gatewayBlock(gateway),
      paystack: { configured: isPaystackConfigured() },
      hubtel: { ready: !hubtelPayoutBlockReason(), reason: hubtelPayoutBlockReason() },
    });
  } catch (e) { fail(res, e); }
}

// PUT /commission-payouts/settings { gateway }
export async function putPayoutSettings(req: AuthenticatedRequest, res: Response) {
  try {
    const g = String(req.body?.gateway || '').toUpperCase();
    if (g !== 'PAYSTACK' && g !== 'HUBTEL') throw new PayoutError('Gateway must be PAYSTACK or HUBTEL');
    await setPayoutGateway(g, me(req).id);
    return getPayoutSettings(req, res);
  } catch (e) { fail(res, e); }
}

/** The caller's address: the first x-forwarded-for hop (App Platform is behind a proxy). */
function callerIp(req: AuthenticatedRequest): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (fwd || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

// POST /commission-payouts/hubtel/callback — no login. See handleHubtelPayoutCallback for what is trusted.
export async function hubtelPayoutCallback(req: AuthenticatedRequest, res: Response) {
  try {
    const webhookError = validateWebhookRequest(req as any);
    if (webhookError) {
      res.status(401).json({ error: webhookError });
      return;
    }
    res.status(200).json({ received: true });
    const cb = parseHubtelPayoutCallback(req.body);
    if (!cb.reference) return;
    const ip = callerIp(req);
    const handled = await handleHubtelPayoutCallback({ ...cb, reference: cb.reference }, {
      tokenTrusted: isWebhookTokenConfigured(),
      fromHubtelIp: HUBTEL_CALLBACK_IPS.includes(ip),
    });
    if (!handled) console.info('Hubtel payout callback for an unknown reference (a test payment?)', cb.reference, cb.code, ip);
  } catch (e) {
    console.error('Hubtel payout callback error:', e);
  }
}

// POST /commission-payouts/hubtel/test { phone, network, password } — super admins; GHS 1 to prove Send Money works.
export async function postHubtelTest(req: AuthenticatedRequest, res: Response) {
  try {
    const admin = me(req);
    const password = String(req.body?.password || '');
    if (!password) throw new PayoutError('Enter your password to confirm.');
    const user = await prisma.adminUser.findUnique({ where: { id: admin.id }, select: { password: true } });
    if (!user || !(await bcrypt.compare(password, user.password))) throw new PayoutError('Password is incorrect.', 400);
    res.json(await hubtelTestSend({ adminId: admin.id, phone: String(req.body?.phone || ''), network: String(req.body?.network || '') }));
  } catch (e) { fail(res, e); }
}
