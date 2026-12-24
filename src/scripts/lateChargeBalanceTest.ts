/**
 * Money paid towards late charges must not count as paying off the phone.
 * Before the fix, a customer who paid a GHS 50 late charge reached a zero
 * balance (and COMPLETED) still owing GHS 50 on the instalments.
 * LOCAL TEST DATABASE ONLY: it reshapes an active contract.
 *
 *   DATABASE_URL=postgresql://pt:pt@localhost:55433/hp npx ts-node --transpile-only src/scripts/lateChargeBalanceTest.ts
 */
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: this test changes data and only runs against a local database.');
  process.exit(1);
}
import assert from 'assert';
import prisma from '../config/database';
import { recordManualPayment, rebuildContractFromPayments } from '../controllers/paymentController';

const r2 = (n: number) => Math.round(n * 100) / 100;

async function pay(contractId: string, amount: number, adminId: string) {
  let status = 200; let out: any;
  const res: any = { status(s: number) { status = s; return res; }, json(j: any) { out = j; return res; } };
  await recordManualPayment({ body: { contractId, amount, paymentMethod: 'CASH', reference: `t-${Date.now()}-${Math.random()}`, notes: 'late charge test' }, headers: {}, ip: '127.0.0.1', get: () => undefined, user: { id: adminId, role: 'SUPER_ADMIN' }, admin: { id: adminId, role: 'SUPER_ADMIN' } } as any, res);
  assert.ok(status < 300, `payment refused: ${status} ${JSON.stringify(out)}`);
}

(async () => {
  const db = prisma as any;
  const admin = await db.adminUser.findFirst({ where: { email: 'admin@hirepurchase.com' } });
  const cands = await db.hirePurchaseContract.findMany({ where: { status: 'ACTIVE' }, include: { installments: { orderBy: { installmentNo: 'asc' } } } });
  const c = cands.find((x: any) => x.installments.length >= 2 && x.installments.length <= 24 && x.financeAmount > 300);
  assert.ok(c, 'need an active contract with 2-24 instalments in the test DB');
  const id = c.id;

  // Clean slate: no payments, no late charges, nothing paid; #1 a week overdue.
  await db.penalty.deleteMany({ where: { contractId: id } });
  await db.paymentTransaction.deleteMany({ where: { contractId: id } });
  const n = c.installments.length;
  const amt = r2(c.financeAmount / n);
  for (const i of c.installments) {
    const last = i.installmentNo === n;
    await db.installmentSchedule.update({
      where: { id: i.id },
      data: {
        amount: last ? r2(c.financeAmount - amt * (n - 1)) : amt,
        paidAmount: 0, paidAt: null,
        status: i.installmentNo === 1 ? 'OVERDUE' : 'PENDING',
        dueDate: i.installmentNo === 1 ? new Date(Date.now() - 7 * 86400000) : new Date(Date.now() + i.installmentNo * 7 * 86400000),
      },
    });
  }
  await db.penalty.create({ data: { contractId: id, amount: 50, reason: 'test late charge', kind: 'LATE_INSTALLMENT' } });
  await db.hirePurchaseContract.update({ where: { id }, data: { totalPaid: c.depositAmount, outstandingBalance: c.financeAmount, penaltyOutstanding: 50, status: 'ACTIVE', completedAt: null } });

  const read = async () => {
    const k = await db.hirePurchaseContract.findUnique({ where: { id } });
    const inst = await db.installmentSchedule.findMany({ where: { contractId: id } });
    const asks = r2(inst.reduce((s: number, i: any) => s + i.amount - i.paidAmount, 0));
    return { k, asks };
  };

  // 1. Pay instalment #1 plus the late charge.
  await pay(id, r2(amt + 50), admin.id);
  let s = await read();
  console.log('after #1 + late charge: owed', s.k.outstandingBalance, 'schedule asks', s.asks, 'late charges owed', s.k.penaltyOutstanding);
  assert.ok(Math.abs(s.k.penaltyOutstanding) < 0.01, 'late charge paid');
  assert.ok(Math.abs(s.k.outstandingBalance - s.asks) < 0.01, 'balance matches what the schedule asks');
  assert.ok(Math.abs(s.k.outstandingBalance - r2(c.financeAmount - amt)) < 0.01, 'balance = finance less instalment #1');
  assert.ok(Math.abs(s.k.totalPaid - r2(c.depositAmount + amt + 50)) < 0.01, 'total paid still counts every cedi received');

  // 2. Pay all but GHS 50 of the rest. Old code completed the contract here.
  await pay(id, r2(s.k.outstandingBalance - 50), admin.id);
  s = await read();
  console.log('after paying all but 50: status', s.k.status, 'owed', s.k.outstandingBalance, 'schedule asks', s.asks);
  assert.equal(s.k.status, 'ACTIVE', 'must not complete while 50 is still owed on the schedule');
  assert.ok(Math.abs(s.k.outstandingBalance - 50) < 0.01);

  // 3. A rebuild fills instalments first and late charges last, so the 50
  // still owed moves onto the late charge. The total owed must not change,
  // and the balance must still match what the schedule asks.
  await prisma.$transaction(async (tx) => rebuildContractFromPayments(id, tx), { timeout: 60000, maxWait: 10000 });
  s = await read();
  console.log('after rebuild: status', s.k.status, 'owed', s.k.outstandingBalance, 'schedule asks', s.asks, 'late charges owed', s.k.penaltyOutstanding);
  assert.equal(s.k.status, 'ACTIVE', 'must not complete while a late charge is unpaid');
  assert.ok(Math.abs(s.k.outstandingBalance - s.asks) < 0.01, 'balance matches the schedule');
  assert.ok(Math.abs(s.k.outstandingBalance + s.k.penaltyOutstanding - 50) < 0.01, 'still 50 owed in total');

  // 4. The last 50 completes it.
  await pay(id, 50, admin.id);
  s = await read();
  console.log('after the last 50: status', s.k.status, 'owed', s.k.outstandingBalance, 'schedule asks', s.asks);
  assert.equal(s.k.status, 'COMPLETED');
  assert.ok(Math.abs(s.k.outstandingBalance) < 0.01 && Math.abs(s.asks) < 0.01);

  console.log('ALL OK');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FAIL', e?.message || e); await prisma.$disconnect(); process.exit(1); });
