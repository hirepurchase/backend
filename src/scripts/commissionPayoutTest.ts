/**
 * Commission payouts through Paystack and Hubtel — LOCAL TEST DATABASE ONLY, fake gateways.
 *
 *   DATABASE_URL=postgresql://…@localhost:…/db npx ts-node --transpile-only src/scripts/commissionPayoutTest.ts
 */
const url = process.env.DATABASE_URL || '';
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not a localhost test database.');
  process.exit(2);
}
Object.assign(process.env, {
  ENABLE_SMS_NOTIFICATIONS: 'false', ENABLE_EMAIL_NOTIFICATIONS: 'false', PAYSTACK_SECRET_KEY: 'sk_test_fake', HUBTEL_PAYOUTS_ENABLED: 'false',
  HUBTEL_API_KEY: 'hk', HUBTEL_API_SECRET: 'hs', HUBTEL_DISBURSEMENT_ACCOUNT: '11691', HUBTEL_PAYOUT_CALLBACK_URL: 'https://example.test/api/commission-payouts/hubtel/callback',
});
delete process.env.HUBTEL_PREPAID_DEPOSIT_ID;
delete process.env.WEBHOOK_SHARED_TOKEN;
import assert from 'assert';
import http from 'http';

let failures = 0;
async function check(name: string, fn: () => Promise<unknown>) {
  try { await fn(); console.log(`  ✔ ${name}`); } catch (err: any) { failures++; console.log(`  ✘ ${name}\n      ${err?.stack?.split('\n').slice(0, 3).join('\n      ') || err}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── fake Paystack ───────────────────────────────────────────────────────────
type Plan = 'success' | 'pending' | 'failed' | 'otp' | 'noanswer';
const fake = {
  balancePesewas: 1_000_000,
  plan: new Map<string, Plan>(), // by recipient phone
  verify: new Map<string, { status: string; amount: number }>(), // by reference
  transfers: [] as any[],
  recipients: [] as any[],
  badRecipients: new Set<string>(),
};
// ── fake Hubtel Send Money ──────────────────────────────────────────────────
type HPlan = 'accepted' | 'done' | 'forbidden' | 'noanswer' | 'fail2001';
const hub = {
  plan: new Map<string, HPlan>(), // by 233 msisdn
  sends: [] as any[],
  status: new Map<string, string>(), // by ClientReference: transactionStatus
  statusCalls: [] as string[],
  collects: [] as any[],
  collectStatus: new Map<string, string>(),
};
function fakeHubtel(req: http.IncomingMessage, res: http.ServerResponse, u: URL, data: any, send: (c: number, j: unknown) => void): boolean {
  if (!u.pathname.startsWith('/api/merchants/') && !u.pathname.startsWith('/rmp/')) return false;
  if (req.headers.authorization !== `Basic ${Buffer.from('hk:hs').toString('base64')}`) { send(401, { Message: 'Unauthorized' }); return true; }
  if (u.pathname === '/api/merchants/11691/send/mobilemoney' && req.method === 'POST') {
    hub.sends.push(data);
    const plan = hub.plan.get(data.RecipientMsisdn) || 'accepted';
    if (plan === 'forbidden') { send(403, {}); return true; }
    if (plan === 'noanswer') { hub.status.set(data.ClientReference, 'success'); req.socket.destroy(); return true; }
    if (plan === 'fail2001') { send(200, { ResponseCode: '2001', Data: { ClientReference: data.ClientReference, Description: 'Invalid number' } }); return true; }
    hub.status.set(data.ClientReference, plan === 'done' ? 'success' : 'pending');
    send(200, { ResponseCode: plan === 'done' ? '0000' : '0001', Data: { TransactionId: `HTX${hub.sends.length}`, ClientReference: data.ClientReference, Description: 'Transaction pending. Expect callback request for final state', Amount: data.Amount, Charges: 0.5, AmountDebited: data.Amount + 0.5 } });
    return true;
  }
  if (u.pathname === '/rmp/receive' && req.method === 'POST') {
    hub.collects.push(data);
    hub.collectStatus.set(data.ClientReference, 'Unpaid');
    send(200, { ResponseCode: '0001', Message: 'Transaction pending', Data: { TransactionId: 'RCV1', ClientReference: data.ClientReference } });
    return true;
  }
  if (u.pathname === '/rmp/status') {
    const st = hub.collectStatus.get(u.searchParams.get('clientReference') || '');
    if (!st) { send(404, { responseCode: '404', message: 'Not found' }); return true; }
    send(200, { responseCode: '0000', message: 'Successful', data: { status: st, charges: 0.02, transactionId: 'RCV1' } });
    return true;
  }
  if (u.pathname === '/api/merchants/11691/transactions/status') {
    const ref = u.searchParams.get('clientReference') || '';
    hub.statusCalls.push(ref);
    const st = hub.status.get(ref);
    if (!st) { send(404, { ResponseCode: '4040', Message: 'Not found' }); return true; }
    send(200, { ResponseCode: 'success', Data: { TransactionId: 'HTXS', Amount: 1, Fees: 0.01, ClientReference: ref, Channel: 'mtn-gh', transactionStatus: st } });
    return true;
  }
  send(404, { Message: 'no route' });
  return true;
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code: number, json: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
    const u = new URL(req.url || '/', 'http://x');
    const data = body ? JSON.parse(body) : {};
    if (fakeHubtel(req, res, u, data, send)) return;
    if (req.headers.authorization !== 'Bearer sk_test_fake') return send(401, { status: false, message: 'Invalid key' });
    if (u.pathname === '/bank') return send(200, { status: true, data: [{ name: 'MTN', code: 'MTN' }, { name: 'Telecel Ghana', code: 'VOD' }, { name: 'AirtelTigo', code: 'ATL' }] });
    if (u.pathname === '/balance') return send(200, { status: true, data: [{ currency: 'GHS', balance: fake.balancePesewas }] });
    if (u.pathname === '/transferrecipient' && req.method === 'POST') {
      if (fake.badRecipients.has(data.account_number)) return send(400, { status: false, message: 'Account number is invalid' });
      fake.recipients.push(data);
      return send(201, { status: true, data: { recipient_code: `RCP_${data.account_number}_${fake.recipients.length}` } });
    }
    if (u.pathname === '/transfer' && req.method === 'POST') {
      fake.transfers.push(data);
      const phone = String(data.recipient).split('_')[1];
      const plan = fake.plan.get(phone) || 'success';
      if (plan === 'noanswer') { fake.verify.set(data.reference, { status: 'success', amount: data.amount }); req.socket.destroy(); return; }
      if (plan === 'failed') return send(400, { status: false, message: 'Recipient wallet is not active' });
      const status = plan === 'otp' ? 'otp' : plan;
      fake.verify.set(data.reference, { status, amount: data.amount });
      return send(200, { status: true, message: 'Transfer queued', data: { status, transfer_code: `TRF_${fake.transfers.length}`, reference: data.reference } });
    }
    const m = /^\/transfer\/verify\/(.+)$/.exec(u.pathname);
    if (m) {
      const v = fake.verify.get(decodeURIComponent(m[1]));
      if (!v) return send(404, { status: false, message: 'Transfer not found' });
      return send(200, { status: true, data: { status: v.status, amount: v.amount, transfer_code: 'TRF_V', reason: v.status === 'failed' ? 'Wallet closed' : '' } });
    }
    send(404, { status: false, message: 'no route' });
  });
});

async function main() {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PAYSTACK_BASE_URL = base;
  process.env.HUBTEL_SEND_MONEY_URL = `${base}/api/merchants/11691/send/mobilemoney`;
  process.env.HUBTEL_SEND_MONEY_STATUS_URL = `${base}/api/merchants/11691/transactions/status?clientReference={ref}`;
  process.env.HUBTEL_RECEIVE_MONEY_URL = `${base}/rmp/receive`;
  process.env.HUBTEL_TRANSACTION_STATUS_URL = `${base}/rmp/status`;
  process.env.HUBTEL_POS_SALES_ID = 'POS1';
  const { default: prisma } = require('../config/database');
  const db = prisma as any;
  const svc = require('../services/payouts/commissionPayouts');
  const { parseHubtelPayoutCallback } = require('../services/payouts/hubtelSendMoney');
  const parse = (body: any) => { const c = parseHubtelPayoutCallback(body); return { ...c, reference: c.reference as string }; };
  const acp = require('../services/agentCompletionPayService');
  const T = `po${Date.now()}`;
  const role = await db.role.upsert({ where: { name: 'AGENT' }, create: { name: 'AGENT' }, update: {} });
  const suRole = await db.role.upsert({ where: { name: 'SUPER_ADMIN' }, create: { name: 'SUPER_ADMIN' }, update: {} });
  const boss = await db.adminUser.create({ data: { email: `${T}-boss@t.local`, password: 'x', firstName: 'Boss', lastName: T, roleId: suRole.id } });
  let n = 0;
  const person = async (first: string, payout: { number?: string; network?: string; name?: string; check?: string }) => db.adminUser.create({ data: {
    email: `${T}-${++n}@t.local`, password: 'x', firstName: first, lastName: 'Test', roleId: role.id,
    payoutMomoNumber: payout.number ?? null, payoutMomoNetwork: payout.network ?? null, payoutMomoName: payout.name ?? null, payoutMomoCheck: payout.check ?? null } });
  const ok = await person('Ok', { number: '0241000001', network: 'MTN', name: 'Ok Test', check: 'MATCHED' });
  const pend = await person('Pend', { number: '0241000002', network: 'MTN', name: 'Pend Test', check: 'MATCHED' });
  const bad = await person('Bad', { number: '0201000003', network: 'TELECEL', name: 'Bad Test', check: 'MATCHED' });
  const otp = await person('Otp', { number: '0261000004', network: 'AIRTELTIGO', name: 'Otp Test', check: 'MATCHED' });
  const lost = await person('Lost', { number: '0241000005', network: 'MTN', name: 'Lost Test', check: 'UNAVAILABLE' });
  const odd = await person('Odd', { number: '0241000006', network: 'MTN', name: 'Somebody Else', check: 'MISMATCH' });
  const none = await person('None', {});
  fake.plan.set('0241000002', 'pending');
  fake.plan.set('0201000003', 'failed');
  fake.plan.set('0261000004', 'otp');
  fake.plan.set('0241000005', 'noanswer');

  // An approved agent completion month with a payout for each person.
  const MONTH = '2031-01';
  const old = await db.agentCompletionPayPeriod.findUnique({ where: { month: MONTH } });
  if (old) { await db.agentCompletionPayout.deleteMany({ where: { periodId: old.id } }); await db.agentCompletionPayPeriod.delete({ where: { id: old.id } }); }
  const period = await db.agentCompletionPayPeriod.create({ data: { month: MONTH, status: 'CLOSED', closedById: boss.id, settingsSnapshot: { amountPerCompletion: 20, threshold: 10, startMonth: '2031-01' } } });
  const payoutFor: Record<string, any> = {};
  for (const [p, amt] of [[ok, 200], [pend, 220], [bad, 240], [otp, 260], [lost, 280], [odd, 300], [none, 320]] as const) {
    payoutFor[(p as any).id] = await db.agentCompletionPayout.create({ data: { periodId: period.id, agentId: (p as any).id, completedToDate: 10, qualified: true, count: 10, rate: 20, total: amt, contracts: [] } });
  }
  const pay = (p: any) => payoutFor[p.id].id;
  const transferOf = async (p: any) => db.commissionTransfer.findFirst({ where: { payoutId: pay(p) }, orderBy: { createdAt: 'desc' } });
  const payoutRow = async (p: any) => db.agentCompletionPayout.findUnique({ where: { id: pay(p) } });
  const settle = async () => { for (let i = 0; i < 50; i++) { const busy = await db.commissionTransfer.count({ where: { month: MONTH, status: 'QUEUED' } }); if (!busy) break; await sleep(100); } await sleep(300); };
  const gw = await db.paymentGatewaySettings.findFirst({ orderBy: { createdAt: 'asc' } });
  const gwBefore = gw?.payoutGateway;
  if (gw) await db.paymentGatewaySettings.update({ where: { id: gw.id }, data: { payoutGateway: 'PAYSTACK' } }); else await db.paymentGatewaySettings.create({ data: { payoutGateway: 'PAYSTACK' } });

  console.log('\nBefore sending');
  await check('a month not yet approved cannot be paid', async () => {
    await assert.rejects(svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, items: [{ payoutId: pay(ok) }], adminId: boss.id }), /Approve the month/);
  });
  await db.agentCompletionPayPeriod.update({ where: { id: period.id }, data: { status: 'APPROVED' } });
  await check('the list: missing number blocked, other-name wallet needs a tick, Paystack balance shown', async () => {
    const l = await svc.listPayable('AGENT_COMPLETION', MONTH);
    const by = (p: any) => l.lines.find((x: any) => x.recipientId === p.id);
    assert.equal(by(none).block, 'No payout number');
    assert.equal(by(odd).needsConfirm, true);
    assert.equal(by(ok).block, null);
    assert.equal(l.balance, 10000);
    assert.equal(l.gateway, 'PAYSTACK');
  });

  console.log('\nSending');
  let first: any;
  await check('send: missing number and unticked other-name wallet are skipped; the rest are queued', async () => {
    first = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id,
      items: [ok, pend, bad, otp, lost, odd, none].map((p) => ({ payoutId: pay(p) })) });
    assert.equal(first.queued, 5);
    const reasons = first.skipped.map((s: any) => s.reason).sort();
    assert.deepEqual(reasons, ['No payout number', 'Wallet in a different name — tick to confirm']);
    await settle();
  });
  await check('success: the payout is marked paid with the Paystack reference', async () => {
    const t = await transferOf(ok);
    assert.equal(t.status, 'SUCCESS');
    const p = await payoutRow(ok);
    assert.equal(p.status, 'PAID');
    assert.match(p.reference, /^PAYSTACK TRF_/);
    assert.equal(p.paidById, boss.id);
    const sent = fake.transfers.find((x) => x.reference === t.reference);
    assert.equal(sent.amount, 20000, 'GHS 200 in pesewas');
    assert.equal(sent.source, 'balance');
    assert.match(sent.reason, /^AidooTech (Completion|Leader pay) [A-Z][a-z]{2} \d{4}$/, 'MoMo SMS reference names us and the payment kind');
    const rcp = fake.recipients.find((r) => r.account_number === '0241000001');
    assert.deepEqual([rcp.type, rcp.bank_code, rcp.currency], ['mobile_money', 'MTN', 'GHS']);
  });
  await check('Telecel and AirtelTigo wallets use their own network codes', async () => {
    assert.equal(fake.recipients.find((r) => r.account_number === '0201000003').bank_code, 'VOD');
    assert.equal(fake.recipients.find((r) => r.account_number === '0261000004').bank_code, 'ATL');
  });
  await check('pending: waits; not paid until Paystack confirms', async () => {
    assert.equal((await transferOf(pend)).status, 'PENDING');
    assert.equal((await payoutRow(pend)).status, 'PENDING');
  });
  await check('refused: failed with Paystack’s reason, payout still owed', async () => {
    const t = await transferOf(bad);
    assert.equal(t.status, 'FAILED');
    assert.match(t.failureReason, /not active/);
    assert.equal((await payoutRow(bad)).status, 'PENDING');
  });
  await check('OTP on at Paystack: failed with instructions to switch it off', async () => {
    const t = await transferOf(otp);
    assert.equal(t.status, 'FAILED');
    assert.match(t.failureReason, /one-time code/);
  });
  await check('answer lost: left as sending, never resent blindly', async () => {
    const t = await transferOf(lost);
    assert.equal(t.status, 'SENDING');
    assert.equal(fake.transfers.filter((x) => x.reference === t.reference).length, 1);
  });
  await check('sending again to someone in progress or paid is refused', async () => {
    const r = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(ok) }, { payoutId: pay(pend) }] });
    assert.equal(r.queued, 0);
    assert.deepEqual(r.skipped.map((s: any) => s.reason).sort(), ['Already paid', 'Payment already in progress']);
  });
  await check('marking by hand is refused while a payment is in progress, and after one went through', async () => {
    await assert.rejects(acp.setPaid(MONTH, pend.id, true, boss.id, 'REF'), /in progress/);
    await assert.rejects(acp.setPaid(MONTH, ok.id, false, boss.id), /paid through the system/);
  });

  console.log('\nResults coming back');
  await check('webhook for the pending one: re-checked with Paystack, then paid', async () => {
    const t = await transferOf(pend);
    fake.verify.set(t.reference, { status: 'success', amount: 22000 });
    assert.equal(await svc.handlePaystackTransferEvent(t.reference), true);
    assert.equal((await transferOf(pend)).status, 'SUCCESS');
    assert.equal((await payoutRow(pend)).status, 'PAID');
  });
  await check('an unknown transfer reference is ignored', async () => {
    assert.equal(await svc.handlePaystackTransferEvent('nope-unknown-ref'), false);
  });
  await check('the sweep finds the lost one went through at Paystack and marks it paid', async () => {
    const t = await transferOf(lost);
    await db.commissionTransfer.update({ where: { id: t.id }, data: { updatedAt: new Date(Date.now() - 10 * 60_000) } });
    await db.$executeRawUnsafe(`UPDATE "CommissionTransfer" SET "updatedAt" = now() - interval '10 minutes' WHERE id = $1`, t.id);
    await svc.sweepCommissionTransfers();
    assert.equal((await transferOf(lost)).status, 'SUCCESS');
    assert.equal((await payoutRow(lost)).status, 'PAID');
  });
  await check('a send Paystack never received is failed by the sweep (safe to send again)', async () => {
    const row = await db.commissionTransfer.create({ data: { kind: 'AGENT_COMPLETION', month: MONTH, payoutId: pay(bad), recipientId: bad.id, amount: 240, gateway: 'PAYSTACK', phone: '0201000003', network: 'TELECEL', reference: `comm-test-${Date.now()}-never`, status: 'SENDING', initiatedById: boss.id } });
    await db.$executeRawUnsafe(`UPDATE "CommissionTransfer" SET "updatedAt" = now() - interval '10 minutes' WHERE id = $1`, row.id);
    await svc.sweepCommissionTransfers();
    const after = await db.commissionTransfer.findUnique({ where: { id: row.id } });
    assert.equal(after.status, 'FAILED');
    assert.match(after.failureReason, /did not receive/);
  });
  await check('a reversal after success puts the payout back to owed', async () => {
    const t = await transferOf(ok);
    fake.verify.set(t.reference, { status: 'reversed', amount: 20000 });
    await svc.handlePaystackTransferEvent(t.reference);
    assert.equal((await transferOf(ok)).status, 'REVERSED');
    assert.equal((await payoutRow(ok)).status, 'PENDING');
  });

  console.log('\nRetrying and guards');
  await check('a failed one can be sent again once fixed; the other-name wallet goes when ticked', async () => {
    fake.plan.set('0201000003', 'success');
    const r = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(bad) }, { payoutId: pay(odd), confirmMismatch: true }] });
    assert.equal(r.queued, 2);
    await settle();
    assert.equal((await payoutRow(bad)).status, 'PAID');
    const t = await transferOf(odd);
    assert.equal(t.status, 'SUCCESS');
    assert.equal(t.confirmedMismatch, true);
  });
  await check('the saved recipient is reused; a changed number gets a new one', async () => {
    const before = fake.recipients.length;
    await db.adminUser.update({ where: { id: otp.id }, data: { payoutMomoNumber: '0271000044' } });
    fake.plan.set('0271000044', 'success');
    await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(otp) }] });
    await settle();
    assert.equal(fake.recipients.length, before + 1);
    assert.equal(fake.recipients[fake.recipients.length - 1].account_number, '0271000044');
    assert.equal((await payoutRow(otp)).status, 'PAID');
  });
  await check('not enough balance: refused, nothing sent', async () => {
    fake.balancePesewas = 100; // GHS 1
    const sentBefore = fake.transfers.length;
    await assert.rejects(svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(ok) }] }), /Not enough in the Paystack balance/);
    await settle();
    assert.equal(fake.transfers.length, sentBefore);
    assert.equal((await transferOf(ok)).status, 'FAILED');
    fake.balancePesewas = 1_000_000;
  });
  await check('cluster leader pay goes the same way', async () => {
    const LM = '2031-02';
    const oldP = await db.clusterScorecardPeriod.findUnique({ where: { month: LM } });
    if (oldP) { await db.clusterPayout.deleteMany({ where: { periodId: oldP.id } }); await db.clusterScorecardLine.deleteMany({ where: { periodId: oldP.id } }); await db.clusterScorecardPeriod.delete({ where: { id: oldP.id } }); }
    const p2 = await db.clusterScorecardPeriod.create({ data: { month: LM, status: 'APPROVED', rulesSnapshot: { indicators: [], settings: { effectiveMonth: '2031-01', depositRemitDays: 3 } }, closedById: boss.id } });
    const cp = await db.clusterPayout.create({ data: { periodId: p2.id, clusterAgentId: pend.id, total: 480 } });
    const r = await svc.sendPayouts({ kind: 'CLUSTER_LEADER', month: LM, adminId: boss.id, items: [{ payoutId: cp.id }] });
    assert.equal(r.queued, 1);
    fake.plan.set('0241000002', 'success');
    await settle();
    // pend's plan was 'pending' when queued? it is processed after the plan change, so it succeeds
    const row = await db.clusterPayout.findUnique({ where: { id: cp.id } });
    assert.equal(row.status, 'PAID');
    assert.match(row.reference, /^PAYSTACK/);
  });
  // ── Review fixes ──────────────────────────────────────────────────────────
  console.log('\nSafety fixes');
  const extra = async (first: string, number: string, amt: number) => {
    const u = await person(first, { number, network: 'MTN', name: `${first} Test`, check: 'MATCHED' });
    payoutFor[u.id] = await db.agentCompletionPayout.create({ data: { periodId: period.id, agentId: u.id, completedToDate: 10, qualified: true, count: 1, rate: 20, total: amt, contracts: [] } });
    return u;
  };
  const late = await extra('Late', '0241000201', 40);
  const recip = await extra('Recip', '0241000202', 40);
  const hand = await extra('Hand', '0241000203', 40);
  await check('a payment marked failed that later succeeds (webhook) is recorded as paid', async () => {
    const row = await db.commissionTransfer.create({ data: { kind: 'AGENT_COMPLETION', month: MONTH, payoutId: pay(late), recipientId: late.id, amount: 40, gateway: 'PAYSTACK', phone: '0241000201', network: 'MTN', reference: `cma3101${require('crypto').randomBytes(12).toString('hex')}`, status: 'FAILED', failureReason: 'Paystack did not receive the payment', initiatedById: boss.id } });
    fake.verify.set(row.reference, { status: 'success', amount: 4000 });
    await svc.handlePaystackTransferEvent(row.reference);
    assert.equal((await db.commissionTransfer.findUnique({ where: { id: row.id } })).status, 'SUCCESS');
    assert.equal((await payoutRow(late)).status, 'PAID');
  });
  await check('before resending, an earlier failed payment is checked again: late success means nothing new is sent', async () => {
    await db.agentCompletionPayout.update({ where: { id: pay(late) }, data: { status: 'PENDING', paidAt: null, reference: null } });
    const old = await db.commissionTransfer.findFirst({ where: { payoutId: pay(late) } });
    await db.commissionTransfer.update({ where: { id: old.id }, data: { status: 'FAILED' } });
    const sent = fake.transfers.length;
    const r = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(late) }] });
    assert.equal(r.queued, 0);
    assert.deepEqual(r.skipped.map((x: any) => x.reason), ['Already paid']);
    assert.equal(fake.transfers.length, sent);
    assert.equal((await payoutRow(late)).status, 'PAID');
  });
  await check('a failed one still in progress at the gateway is reopened, not resent', async () => {
    const old = await db.commissionTransfer.findFirst({ where: { payoutId: pay(late) } });
    await db.commissionTransfer.update({ where: { id: old.id }, data: { status: 'FAILED' } });
    await db.agentCompletionPayout.update({ where: { id: pay(late) }, data: { status: 'PENDING', paidAt: null, reference: null } });
    fake.verify.set(old.reference, { status: 'pending', amount: 4000 });
    const r = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(late) }] });
    assert.equal(r.queued, 0);
    assert.deepEqual(r.skipped.map((x: any) => x.reason), ['Payment already in progress']);
    assert.equal((await db.commissionTransfer.findUnique({ where: { id: old.id } })).status, 'PENDING');
  });
  await check('Paystack refuses the wallet as a recipient: failed at once with its reason', async () => {
    fake.badRecipients.add('0241000202');
    await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: MONTH, adminId: boss.id, items: [{ payoutId: pay(recip) }] });
    await settle();
    const t = await transferOf(recip);
    assert.equal(t.status, 'FAILED');
    assert.match(t.failureReason, /invalid/i);
  });
  await check('marked paid by hand after queueing: nothing is sent', async () => {
    const t = await db.commissionTransfer.create({ data: { kind: 'AGENT_COMPLETION', month: MONTH, payoutId: pay(hand), recipientId: hand.id, amount: 40, gateway: 'PAYSTACK', phone: '0241000203', network: 'MTN', reference: `cma3101${require('crypto').randomBytes(12).toString('hex')}`, status: 'QUEUED', initiatedById: boss.id } });
    await db.agentCompletionPayout.update({ where: { id: pay(hand) }, data: { status: 'PAID', paidAt: new Date(), reference: 'CASH' } });
    const sent = fake.transfers.length;
    await svc.processTransfers([t.id]);
    assert.equal(fake.transfers.length, sent);
    const after = await db.commissionTransfer.findUnique({ where: { id: t.id } });
    assert.equal(after.status, 'FAILED');
    assert.match(after.failureReason, /Already marked as paid/);
  });
  await check('a result recorded twice changes things once (one audit entry)', async () => {
    const t = await transferOf(pend);
    const n = await db.auditLog.count({ where: { entityId: t.id, action: 'COMMISSION_PAYOUT_SENT' } });
    fake.verify.set(t.reference, { status: 'success', amount: 22000 });
    await Promise.all([svc.handlePaystackTransferEvent(t.reference), svc.handlePaystackTransferEvent(t.reference)]);
    assert.equal(await db.auditLog.count({ where: { entityId: t.id, action: 'COMMISSION_PAYOUT_SENT' } }), n);
  });
  await check('funding report: earlier months leave out payments already on their way', async () => {
    const { fundingReport } = require('../services/payouts/fundingReport');
    const r = await fundingReport('2031-06');
    const jan = r.earlier.find((e: any) => e.kind === 'AGENT_COMPLETION' && e.month === MONTH);
    const owed = await db.agentCompletionPayout.findMany({ where: { periodId: period.id, status: { not: 'PAID' }, total: { gt: 0 } }, select: { id: true, total: true } });
    const moving = new Set((await db.commissionTransfer.findMany({ where: { payoutId: { in: owed.map((o: any) => o.id) }, status: { in: ['QUEUED', 'SENDING', 'PENDING'] } } })).map((t: any) => t.payoutId));
    assert.ok(moving.size >= 1, 'a payment in progress exists');
    const expected = owed.filter((o: any) => !moving.has(o.id)).reduce((s: number, o: any) => s + o.total, 0);
    assert.equal(jan ? jan.amount : 0, Math.round(expected * 100) / 100);
  });

  await check('payment report: who was paid, how, the reference and fee; totals add up', async () => {
    const { paymentReport } = require('../services/payouts/paymentReport');
    const r = await paymentReport(MONTH);
    const line = (p: any) => r.lines.find((l: any) => l.kind === 'AGENT_COMPLETION' && l.recipientId === p.id);
    const a = line(bad); // refused first, then sent again and paid
    assert.deepEqual([a.status, a.method, a.amount, a.fee, a.feeEstimated], ['PAID', 'PAYSTACK', 240, 1, true]);
    assert.match(a.reference, /^TRF_/);
    assert.equal(a.paidBy && typeof a.paidBy, 'string');
    assert.ok(a.paidAt && a.phone && a.failedTries >= 1);
    const rev = line(ok); // paid, then reversed: owed again
    assert.deepEqual([rev.status, rev.method, rev.paidAt], ['FAILED', null, null]);
    assert.ok(rev.lastFailure);
    const h = line(hand);
    assert.deepEqual([h.status, h.method, h.reference, h.fee], ['PAID', 'MANUAL', 'CASH', null]);
    assert.equal(line(none).status, 'NOT_PAID');
    const sec = r.sections.find((x: any) => x.kind === 'AGENT_COMPLETION');
    assert.equal(sec.status, 'APPROVED');
    assert.equal(Math.round((sec.paid + sec.inProgress + sec.notPaid) * 100), Math.round(sec.total * 100));
    const m = r.totals.byMethod;
    assert.equal(Math.round((m.PAYSTACK.amount + m.HUBTEL.amount + m.MANUAL.amount) * 100), Math.round(r.totals.paid * 100));
    assert.equal(m.PAYSTACK.count + m.HUBTEL.count + m.MANUAL.count, r.totals.paidCount);
    assert.equal(r.totals.complete, false, 'someone is still owed');
    for (const l of r.lines.filter((x: any) => x.status === 'FAILED')) assert.ok(l.lastFailure, 'failed lines say why');
  });
  await check('references are 36 characters or fewer, letters and digits only', async () => {
    const refs = (await db.commissionTransfer.findMany({ where: { month: MONTH, initiatedById: boss.id }, select: { reference: true } })).map((r: any) => r.reference).filter((r: string) => !r.startsWith('comm-test-'));
    assert.ok(refs.length >= 5);
    for (const r of refs) { assert.ok(r.length <= 36, r); assert.match(r, /^cma3101[0-9a-f]{24}$/); }
  });

  // ── Hubtel ────────────────────────────────────────────────────────────────
  console.log('\nHubtel');
  await check('Hubtel cannot be chosen while switched off', async () => {
    await assert.rejects(svc.setPayoutGateway('HUBTEL', boss.id), /not switched on/);
  });
  process.env.HUBTEL_PAYOUTS_ENABLED = 'true';
  await svc.setPayoutGateway('HUBTEL', boss.id);
  const HM = '2031-03';
  const oldH = await db.agentCompletionPayPeriod.findUnique({ where: { month: HM } });
  if (oldH) { await db.agentCompletionPayout.deleteMany({ where: { periodId: oldH.id } }); await db.agentCompletionPayPeriod.delete({ where: { id: oldH.id } }); }
  const hp = await db.agentCompletionPayPeriod.create({ data: { month: HM, status: 'APPROVED', closedById: boss.id, settingsSnapshot: { amountPerCompletion: 20, threshold: 10, startMonth: '2031-01' } } });
  const hpay: Record<string, string> = {};
  const hperson = async (first: string, number: string, network = 'MTN') => {
    const u = await person(first, { number, network, name: `${first} Test`, check: 'MATCHED' });
    hpay[first] = (await db.agentCompletionPayout.create({ data: { periodId: hp.id, agentId: u.id, completedToDate: 10, qualified: true, count: 10, rate: 20, total: 100, contracts: [] } })).id;
    return u;
  };
  await hperson('HOk', '0241100001');
  await hperson('HLow', '0241100002');
  await hperson('HBlock', '0241100003');
  await hperson('HLost', '0201100004', 'TELECEL');
  await hperson('HQuiet', '0241100005');
  await hperson('HForged', '0241100006');
  await hperson('HIp', '0241100007');
  await hperson('HBadNum', '0261100008', 'AIRTELTIGO');
  hub.plan.set('233241100003', 'forbidden');
  hub.plan.set('233201100004', 'noanswer');
  hub.plan.set('233261100008', 'fail2001');
  const htr = async (who: string) => db.commissionTransfer.findFirst({ where: { payoutId: hpay[who] }, orderBy: { createdAt: 'desc' } });
  const hrow = async (who: string) => db.agentCompletionPayout.findUnique({ where: { id: hpay[who] } });
  const settleH = async () => { for (let i = 0; i < 50; i++) { const busy = await db.commissionTransfer.count({ where: { month: HM, status: 'QUEUED' } }); if (!busy) break; await sleep(100); } await sleep(300); };
  const age = (id: string, minutes: number) => db.$executeRawUnsafe(`UPDATE "CommissionTransfer" SET "createdAt" = now() - ($2 || ' minutes')::interval, "updatedAt" = now() - ($2 || ' minutes')::interval WHERE id = $1`, id, String(minutes));

  await check('send: request matches Hubtel’s format; reference ≤ 36 characters', async () => {
    const r = await svc.sendPayouts({ kind: 'AGENT_COMPLETION', month: HM, adminId: boss.id, items: Object.values(hpay).map((payoutId) => ({ payoutId })) });
    assert.equal(r.queued, 8);
    assert.equal(r.gateway, 'HUBTEL');
    await settleH();
    const t = await htr('HOk');
    const sent = hub.sends.find((x) => x.ClientReference === t.reference);
    assert.ok(t.reference.length <= 36 && /^cma3103[0-9a-f]{24}$/.test(t.reference), t.reference);
    assert.deepEqual([sent.RecipientMsisdn, sent.Channel, sent.Amount], ['233241100001', 'mtn-gh', 100]);
    assert.equal(sent.Description, 'AidooTech Completion Mar 2031');
    assert.equal(sent.PrimaryCallbackURL.split('?')[0], 'https://example.test/api/commission-payouts/hubtel/callback');
    assert.equal(hub.sends.find((x) => x.RecipientMsisdn === '233201100004').Channel, 'vodafone-gh');
    assert.equal(t.status, 'PENDING', 'accepted (0001) waits for the callback');
    assert.equal((await hrow('HOk')).status, 'PENDING');
  });
  await check('success callback (trusted) marks it paid, without a status check', async () => {
    const t = await htr('HOk');
    const calls = hub.statusCalls.length;
    const cb = parse({ ResponseCode: '0000', Data: { ClientReference: t.reference, TransactionId: 'HTX-DONE', Description: 'Transaction successful', Amount: 100, Charges: 0.5, AmountDebited: 100.5 } });
    assert.equal(await svc.handleHubtelPayoutCallback(cb, { tokenTrusted: true, fromHubtelIp: false }), true);
    assert.equal((await htr('HOk')).status, 'SUCCESS');
    const p = await hrow('HOk');
    assert.equal(p.status, 'PAID');
    assert.equal(p.reference, 'HUBTEL HTX-DONE');
    assert.equal(hub.statusCalls.length, calls);
  });
  await check('failure callback 4075 (trusted): failed with the top-up message, still owed', async () => {
    const t = await htr('HLow');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '4075', Data: { ClientReference: t.reference, Description: 'Insufficient prepaid balance' } }), { tokenTrusted: true, fromHubtelIp: false });
    const after = await htr('HLow');
    assert.equal(after.status, 'FAILED');
    assert.match(after.failureReason, /Top it up/);
    assert.equal((await hrow('HLow')).status, 'PENDING');
  });
  await check('403 from Hubtel: failed with the whitelist message', async () => {
    const t = await htr('HBlock');
    assert.equal(t.status, 'FAILED');
    assert.match(t.failureReason, /whitelist/);
  });
  await check('failure code 2001 at send: failed with a plain reason', async () => {
    const t = await htr('HBadNum');
    assert.equal(t.status, 'FAILED');
    assert.match(t.failureReason, /not registered for mobile money/);
  });
  await check('no answer: left sending; no status check before 5 minutes', async () => {
    const t = await htr('HLost');
    assert.equal(t.status, 'SENDING');
    const calls = hub.statusCalls.length;
    await db.$executeRawUnsafe(`UPDATE "CommissionTransfer" SET "updatedAt" = now() - interval '3 minutes' WHERE id = $1`, t.id);
    await svc.sweepCommissionTransfers();
    await svc.listPayable('AGENT_COMPLETION', HM);
    assert.equal(hub.statusCalls.length, calls);
    assert.equal((await htr('HLost')).status, 'SENDING');
  });
  await check('after 5 minutes the status check (transactionStatus: success) marks it paid — not failed', async () => {
    const t = await htr('HLost');
    await age(t.id, 6);
    await svc.sweepCommissionTransfers();
    assert.ok(hub.statusCalls.includes(t.reference));
    assert.equal((await htr('HLost')).status, 'SUCCESS');
    assert.equal((await hrow('HLost')).status, 'PAID');
    assert.equal(hub.sends.filter((x) => x.ClientReference === t.reference).length, 1, 'sent once');
  });
  await check('untrusted failure callback (no token, not Hubtel’s IP) is checked with Hubtel first', async () => {
    const t = await htr('HForged');
    hub.status.set(t.reference, 'success');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '2001', Data: { ClientReference: t.reference, Description: 'forged' } }), { tokenTrusted: false, fromHubtelIp: false });
    assert.equal((await htr('HForged')).status, 'SUCCESS');
  });
  await check('untrusted success callback is not believed while Hubtel says pending', async () => {
    const t = await htr('HQuiet');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '0000', Data: { ClientReference: t.reference } }), { tokenTrusted: false, fromHubtelIp: false });
    assert.equal((await htr('HQuiet')).status, 'PENDING');
    assert.equal((await hrow('HQuiet')).status, 'PENDING');
  });
  await check('a "success" claiming to come from Hubtel’s IP (no token) is not believed on its own', async () => {
    const t = await htr('HIp');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '0000', Data: { ClientReference: t.reference, TransactionId: 'HTX-IP' } }), { tokenTrusted: false, fromHubtelIp: true });
    assert.equal((await hrow('HIp')).status, 'PENDING', 'Hubtel still says pending');
    hub.status.set(t.reference, 'success');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '0000', Data: { ClientReference: t.reference } }), { tokenTrusted: false });
    assert.equal((await hrow('HIp')).status, 'PAID', 'confirmed by the status check');
  });
  await check('Hubtel reverses a paid one: the payout is owed again', async () => {
    const t = await htr('HIp');
    hub.status.set(t.reference, 'reversed');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '2001', Data: { ClientReference: t.reference, Description: 'Reversed' } }), { tokenTrusted: true });
    assert.equal((await htr('HIp')).status, 'REVERSED');
    assert.equal((await hrow('HIp')).status, 'PENDING');
  });
  await check('still unknown after 24 hours: failed with "check the Hubtel dashboard"', async () => {
    const t = await htr('HQuiet');
    await age(t.id, 25 * 60);
    await svc.sweepCommissionTransfers();
    const after = await htr('HQuiet');
    assert.equal(after.status, 'FAILED');
    assert.match(after.failureReason, /Hubtel dashboard/);
  });
  await check('a callback for a finished transfer changes nothing', async () => {
    const t = await htr('HOk');
    await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '2001', Data: { ClientReference: t.reference } }), { tokenTrusted: true, fromHubtelIp: true });
    assert.equal((await htr('HOk')).status, 'SUCCESS');
  });
  // ── Payment test page ─────────────────────────────────────────────────────
  console.log('\nPayment test page');
  const gt = require('../services/gatewayTests');
  await check('Hubtel payout test: short reference, sent once, callback recorded; no commission touched', async () => {
    const before = await db.commissionTransfer.count();
    const r = await gt.startGatewayTest({ adminId: boss.id, kind: 'PAYOUT', gateway: 'HUBTEL', amount: 1, phone: '024 110 0099', network: 'MTN' });
    assert.equal(r.state, 'PENDING');
    assert.equal(r.code, '0001');
    assert.ok(gt.isPayoutTestRef(r.reference), r.reference);
    assert.equal(hub.sends.filter((x) => x.ClientReference === r.reference).length, 1);
    assert.equal(await db.commissionTransfer.count(), before);
    assert.equal(await svc.handleHubtelPayoutCallback(parse({ ResponseCode: '0000', Data: { ClientReference: r.reference } }), { tokenTrusted: true, fromHubtelIp: false }), false);
    await gt.recordGatewayTestNotification(r.reference, 'callback', { state: 'SUCCESS', code: '0000' });
    const t = await gt.getGatewayTest(r.reference);
    assert.equal(t.state, 'SUCCESS');
    assert.equal(t.notified, true);
  });
  await check('Hubtel payout test runs before payouts are switched on; status check reads transactionStatus', async () => {
    process.env.HUBTEL_PAYOUTS_ENABLED = 'false';
    const r = await gt.startGatewayTest({ adminId: boss.id, kind: 'PAYOUT', gateway: 'HUBTEL', amount: 2, phone: '0241100098', network: 'MTN' });
    process.env.HUBTEL_PAYOUTS_ENABLED = 'true';
    hub.status.set(r.reference, 'success');
    const t = await gt.checkGatewayTest(r.reference, boss.id);
    assert.equal(t.state, 'SUCCESS');
  });
  await check('Paystack payout test: recipient made, transfer sent, webhook-style result kept', async () => {
    fake.plan.set('0241100097', 'pending');
    const r = await gt.startGatewayTest({ adminId: boss.id, kind: 'PAYOUT', gateway: 'PAYSTACK', amount: 1.5, phone: '0241100097', network: 'MTN' });
    assert.equal(r.state, 'PENDING');
    assert.equal(fake.transfers.find((x) => x.reference === r.reference).amount, 150);
    fake.verify.set(r.reference, { status: 'success', amount: 150 });
    assert.equal((await gt.checkGatewayTest(r.reference, boss.id)).state, 'SUCCESS');
  });
  await check('Hubtel collect test: prompt sent, status Paid read as success, never credited', async () => {
    const payments = await db.paymentTransaction.count();
    const r = await gt.startGatewayTest({ adminId: boss.id, kind: 'COLLECT', gateway: 'HUBTEL', amount: 0.5, phone: '0241100096', network: 'MTN' });
    assert.equal(r.state, 'PENDING');
    assert.ok(gt.isHubtelCollectTestRef(r.reference));
    assert.equal(hub.collects[hub.collects.length - 1].ClientReference, r.reference);
    assert.equal((await gt.checkGatewayTest(r.reference, boss.id)).state, 'PENDING');
    hub.collectStatus.set(r.reference, 'Paid');
    assert.equal((await gt.checkGatewayTest(r.reference, boss.id)).state, 'SUCCESS');
    assert.equal(await db.paymentTransaction.count(), payments);
  });
  await check('test page refuses bad input and Paystack collect (has its own tab)', async () => {
    await assert.rejects(gt.startGatewayTest({ adminId: boss.id, kind: 'PAYOUT', gateway: 'HUBTEL', amount: 1, phone: '12345', network: 'MTN' }), /10-digit/);
    await assert.rejects(gt.startGatewayTest({ adminId: boss.id, kind: 'PAYOUT', gateway: 'HUBTEL', amount: 50, phone: '0241100095', network: 'MTN' }), /between/);
    await assert.rejects(gt.startGatewayTest({ adminId: boss.id, kind: 'COLLECT', gateway: 'PAYSTACK', amount: 1, phone: '0241100095', network: 'MTN' }), /collect tab/);
    const list = await gt.listGatewayTests();
    assert.ok(list.length >= 4);
  });
  await svc.setPayoutGateway('PAYSTACK', boss.id);
  process.env.HUBTEL_PAYOUTS_ENABLED = 'false';

  await check('every payment sent, failed or reversed has an audit entry', async () => {
    const n = await db.auditLog.count({ where: { action: { in: ['COMMISSION_PAYOUT_SENT', 'COMMISSION_PAYOUT_FAILED', 'COMMISSION_PAYOUT_REVERSED'] }, createdAt: { gte: new Date(Date.now() - 10 * 60_000) } } });
    assert.ok(n >= 10, `got ${n}`);
  });

  const gw2 = await db.paymentGatewaySettings.findFirst({ orderBy: { createdAt: 'asc' } });
  if (gw2 && gwBefore) await db.paymentGatewaySettings.update({ where: { id: gw2.id }, data: { payoutGateway: gwBefore } });
  server.close();
  await prisma.$disconnect();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
