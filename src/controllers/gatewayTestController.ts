import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/database';
import { AuthenticatedRequest, AdminUserPayload } from '../types';
import { GatewayTestError, checkGatewayTest, gatewayTestSetup, getGatewayTest, listGatewayTests, startGatewayTest } from '../services/gatewayTests';

/** Payment test page (super admins): Hubtel collection tests and payout tests through either gateway. */
function superAdmin(req: AuthenticatedRequest, res: Response): AdminUserPayload | null {
  const admin = req.user as AdminUserPayload;
  if (req.userType !== 'admin' || admin?.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Super admin access required' });
    return null;
  }
  return admin;
}

function fail(res: Response, error: unknown) {
  if (error instanceof GatewayTestError) return res.status(error.status).json({ error: error.message });
  console.error('Gateway test error:', error);
  return res.status(500).json({ error: 'Something went wrong' });
}

// GET /settings/payment-gateway/tests
export async function listTests(req: AuthenticatedRequest, res: Response) {
  if (!superAdmin(req, res)) return;
  try { res.json({ setup: gatewayTestSetup(), tests: await listGatewayTests() }); } catch (e) { fail(res, e); }
}

// POST /settings/payment-gateway/tests { kind, gateway, amount, phone, network, password }
export async function startTest(req: AuthenticatedRequest, res: Response) {
  const admin = superAdmin(req, res);
  if (!admin) return;
  try {
    const kind = String(req.body?.kind || '').toUpperCase();
    const gateway = String(req.body?.gateway || '').toUpperCase();
    if (kind !== 'COLLECT' && kind !== 'PAYOUT') throw new GatewayTestError('Choose collect or pay out');
    if (gateway !== 'PAYSTACK' && gateway !== 'HUBTEL') throw new GatewayTestError('Choose Paystack or Hubtel');
    // Sending money out needs the password, as for real commission.
    if (kind === 'PAYOUT') {
      const password = String(req.body?.password || '');
      if (!password) throw new GatewayTestError('Enter your password to confirm.');
      const user = await prisma.adminUser.findUnique({ where: { id: admin.id }, select: { password: true } });
      if (!user || !(await bcrypt.compare(password, user.password))) throw new GatewayTestError('Password is incorrect.', 400);
    }
    res.json(await startGatewayTest({ adminId: admin.id, kind, gateway, amount: req.body?.amount, phone: req.body?.phone, network: req.body?.network }));
  } catch (e) { fail(res, e); }
}

// GET /settings/payment-gateway/tests/:reference
export async function getTest(req: AuthenticatedRequest, res: Response) {
  if (!superAdmin(req, res)) return;
  try { res.json(await getGatewayTest(req.params.reference)); } catch (e) { fail(res, e); }
}

// POST /settings/payment-gateway/tests/:reference/check
export async function checkTest(req: AuthenticatedRequest, res: Response) {
  const admin = superAdmin(req, res);
  if (!admin) return;
  try { res.json(await checkGatewayTest(req.params.reference, admin.id)); } catch (e) { fail(res, e); }
}
