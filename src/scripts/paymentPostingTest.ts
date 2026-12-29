/**
 * A payment is marked paid and put on the instalments in one step.
 * Before the fix, a posting that failed part-way left the payment SUCCESS
 * with its money on no instalment, and every later callback was ignored
 * (CON2612ZIT355, 29 Dec 2026). LOCAL TEST DATABASE ONLY: it reshapes an
 * active contract.
 *
 *   DATABASE_URL=postgresql://pt:pt@localhost:55433/hp KNOX_GUARD_DRY_RUN=true PAYTRIGGER_DRY_RUN=true \
 *     npx ts-node --transpile-only src/scripts/paymentPostingTest.ts
 */
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: this test changes data and only runs against a local database.');
  process.exit(1);
}
import assert from 'assert';
import prisma from '../config/database';
import { processHubtelCallback } from '../services/hubtelService';
import { setPostingFaultForTest, createAndPostPayment } from '../services/paymentPosting';
import { sweepHubtelCustomerPayments } from '../services/gateways/settle';

const r2 = (n: number) => Math.round(n * 100) / 100;
const db = prisma as any;

(async () => {
  const cands = await db.hirePurchaseContract.findMany({ where: { status: 'ACTIVE' }, include: { installments: { orderBy: { installmentNo: 'asc' } } } });
  const c = cands.find((x: any) => x.installments.length >= 6 && x.installments.length <= 24 && x.financeAmount > 600);
  assert.ok(c, 'need an active contract with 6-24 instalments in the test DB');
  const id = c.id;
  const n = c.installments.length;
  const amt = r2(c.financeAmount / n);

  // Clean slate: no payments or late charges, nothing paid, #1 and #2 overdue.
  await db.penalty.deleteMany({ where: { contractId: id } });
  await db.paymentRetry.deleteMany({ where: { payment: { contractId: id } } });
  await db.paymentTransaction.deleteMany({ where: { contractId: id } });
  for (const i of c.installments) {
    const last = i.installmentNo === n;
    await db.installmentSchedule.update({
      where: { id: i.id },
      data: {
        amount: last ? r2(c.financeAmount - amt * (n - 1)) : amt,
        paidAmount: 0, paidAt: null,
        status: i.installmentNo <= 2 ? 'OVERDUE' : 'PENDING',
        dueDate: new Date(Date.now() + (i.installmentNo - 3) * 7 * 86400000),
      },
    });
  }
  await db.hirePurchaseContract.update({ where: { id }, data: { totalPaid: c.depositAmount, outstandingBalance: c.financeAmount, penaltyOutstanding: 0, status: 'ACTIVE', completedAt: null } });

  let seq = 0;
  const waiting = (amount: number, minutesAgo = 0) => db.paymentTransaction.create({
    data: {
      transactionRef: `PPT${Date.now()}${seq++}`,
      contractId: id,
      customerId_uuid: c.customerId_uuid,
      amount,
      paymentMethod: 'HUBTEL_MOMO',
      gateway: 'HUBTEL',
      status: 'PENDING',
      externalRef: `ext-${seq}`,
      createdAt: new Date(Date.now() - minutesAgo * 60_000),
    },
  });
  const paid = (ref: string) => ({ ResponseCode: '0000', Message: 'success', Data: { ClientReference: ref, Amount: 0, TransactionId: `tx-${ref}`, Description: 'test' } });
  const state = async () => {
    const k = await db.hirePurchaseContract.findUnique({ where: { id } });
    const inst = await db.installmentSchedule.findMany({ where: { contractId: id }, orderBy: { installmentNo: 'asc' } });
    const onSchedule = r2(inst.reduce((s: number, i: any) => s + i.paidAmount, 0));
    const pays = await db.paymentTransaction.findMany({ where: { contractId: id, status: 'SUCCESS' } });
    const received = r2(pays.reduce((s: number, p: any) => s + p.amount - (p.unlockFee ?? 0), 0));
    return { k, inst, onSchedule, received };
  };
  const balanced = async (label: string) => {
    const s = await state();
    console.log(`${label}: received ${s.received}, on the schedule ${s.onSchedule}, balance ${s.k.outstandingBalance}`);
    assert.ok(Math.abs(s.received - s.onSchedule) < 0.01, `${label}: every cedi received is on the schedule`);
    assert.ok(Math.abs(s.k.totalPaid - r2(c.depositAmount + s.received)) < 0.01, `${label}: total paid`);
    assert.ok(Math.abs(s.k.outstandingBalance - r2(c.financeAmount - s.received)) < 0.01, `${label}: balance`);
    return s;
  };

  // 1. Posting fails part-way: nothing changes, and the payment still waits.
  const p1 = await waiting(amt);
  setPostingFaultForTest((pid) => { if (pid === p1.id) throw new Error('simulated dropped connection'); });
  await assert.rejects(processHubtelCallback(paid(p1.transactionRef)), /simulated dropped connection/);
  setPostingFaultForTest(null);
  assert.equal((await db.paymentTransaction.findUnique({ where: { id: p1.id } })).status, 'PENDING', 'a failed posting leaves the payment waiting');
  let s = await balanced('after a failed posting');
  assert.equal(s.onSchedule, 0, 'nothing on the schedule yet');

  // 2. The repeated callback posts it, once.
  await processHubtelCallback(paid(p1.transactionRef));
  await processHubtelCallback(paid(p1.transactionRef));
  s = await balanced('after the repeated callback (twice)');
  assert.equal(s.inst[0].status, 'PAID', '#1 paid');
  assert.equal(s.received, amt);

  // 3. Two copies of one callback at the same moment post once.
  const p2 = await waiting(r2(amt / 2));
  await Promise.all([processHubtelCallback(paid(p2.transactionRef)), processHubtelCallback(paid(p2.transactionRef))]);
  s = await balanced('after two copies at once');
  assert.ok(Math.abs(s.received - r2(amt * 1.5)) < 0.01, 'posted once');

  // 4. Two different payments at the same moment both land, without filling the same gap twice.
  const p3 = await waiting(r2(amt / 2));
  const p4 = await waiting(amt);
  await Promise.all([processHubtelCallback(paid(p3.transactionRef)), processHubtelCallback(paid(p4.transactionRef))]);
  s = await balanced('after two payments at once');
  assert.equal(s.inst[1].status, 'PAID', '#2 paid');
  assert.equal(s.inst[2].status, 'PAID', '#3 paid');
  assert.ok(s.inst.every((i: any) => i.paidAmount <= i.amount + 0.005), 'no instalment overfilled');

  // 5. Staff cash goes in posted.
  await createAndPostPayment({ transactionRef: `PPT${Date.now()}cash`, contractId: id, customerId_uuid: c.customerId_uuid, amount: 10, paymentMethod: 'CASH', paymentDate: new Date() });
  s = await balanced('after staff cash');

  // 6. The sweep posts a payment Hubtel says is paid but whose callback never came,
  //    leaves alone one still waiting and one too new to ask about.
  const stuck = await waiting(20, 30);
  const stillWaiting = await waiting(15, 30);
  const tooNew = await waiting(5, 1);
  const asked: string[] = [];
  const fake = async (ref: string) => {
    asked.push(ref);
    if (ref === stuck.transactionRef) return { data: { status: 'Paid' } };
    return { data: { status: 'Pending' } };
  };
  const r = await sweepHubtelCustomerPayments(new Date(), fake);
  console.log('sweep:', r);
  assert.ok(!asked.includes(tooNew.transactionRef), 'a payment under five minutes old is not asked about');
  assert.equal((await db.paymentTransaction.findUnique({ where: { id: stuck.id } })).status, 'SUCCESS');
  assert.equal((await db.paymentTransaction.findUnique({ where: { id: stillWaiting.id } })).status, 'PENDING');
  s = await balanced('after the sweep');
  const again = await sweepHubtelCustomerPayments(new Date(), fake);
  assert.equal(again.settled, 0, 'a second sweep posts nothing again');
  await balanced('after a second sweep');

  // 7. Hubtel unreachable: the sweep stops after three errors in a row.
  const extra = [await waiting(1, 20), await waiting(1, 21), await waiting(1, 22)];
  let calls = 0;
  const down = await sweepHubtelCustomerPayments(new Date(), async () => { calls++; throw new Error('ECONNRESET'); });
  assert.equal(calls, 3, 'stops after three errors in a row');
  assert.equal(down.errors, 3);
  await balanced('after Hubtel was unreachable');

  await db.paymentTransaction.deleteMany({ where: { id: { in: [stillWaiting.id, tooNew.id, ...extra.map((x: any) => x.id)] } } });

  // 8. Staff paying one instalment: the payment, the instalment and the totals
  //    are saved together, and two staff paying the same gap at once cannot both land.
  const { payInstallment } = await import('../controllers/contractController');
  const admin = await db.adminUser.findFirst({ where: { email: 'admin@hirepurchase.com' } });
  s = await state();
  const target = s.inst.find((i: any) => i.status !== 'PAID');
  const left = r2(target.amount - target.paidAmount);
  const payOne = async (amount: number) => {
    let status = 200;
    const res: any = { status(x: number) { status = x; return res; }, json() { return res; } };
    await payInstallment({ params: { contractId: id, installmentId: target.id }, body: { amount, paymentMethod: 'CASH', reference: `pi-${Date.now()}-${Math.random()}`, notes: 'posting test' }, headers: {}, ip: '127.0.0.1', user: { id: admin.id, role: 'SUPER_ADMIN' } } as any, res);
    return status;
  };
  const codes = (await Promise.all([payOne(left), payOne(left)])).sort();
  console.log('two staff paying the same instalment at once:', codes);
  assert.deepEqual(codes, [201, 409]);
  s = await balanced('after paying one instalment');
  assert.equal(s.inst.find((i: any) => i.id === target.id).status, 'PAID');
  console.log('ALL OK');
  await prisma.$disconnect();
})().catch(async (e) => { setPostingFaultForTest(null); console.error('FAIL', e?.message || e); await prisma.$disconnect(); process.exit(1); });
