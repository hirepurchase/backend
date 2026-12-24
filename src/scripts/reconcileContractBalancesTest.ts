/**
 * Checks reconcileContractBalances on one reshaped contract per kind of
 * disagreement. LOCAL TEST DATABASE ONLY.
 *
 *   DATABASE_URL=postgresql://pt:pt@localhost:55433/hp npx ts-node --transpile-only src/scripts/reconcileContractBalancesTest.ts
 */
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: this test changes data and only runs against a local database.');
  process.exit(1);
}
import assert from 'assert';
import { execFileSync } from 'child_process';
import prisma from '../config/database';

const r2 = (n: number) => Math.round(n * 100) / 100;
const DAY = 86_400_000;
const DUE = new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);

type Shape = { amounts: number[]; paid: number[]; payments: number[]; latePaid?: number; storedOwed: number };

(async () => {
  const db = prisma as any;
  const c = await db.hirePurchaseContract.findFirst({ where: { status: 'ACTIVE' } });
  assert.ok(c, 'need an active contract in the test DB');
  const id = c.id;
  const F = 1000;
  await db.hirePurchaseContract.update({ where: { id }, data: { financeAmount: F, depositAmount: 200, totalPrice: 1200 } });

  async function shape(s: Shape) {
    await db.penalty.deleteMany({ where: { contractId: id } });
    await db.paymentTransaction.deleteMany({ where: { contractId: id } });
    await db.installmentSchedule.deleteMany({ where: { contractId: id } });
    const dues = [-21, -14, -7, 7, 14].map((d) => new Date(Date.now() + d * DAY));
    for (let k = 0; k < s.amounts.length; k++) {
      const paid = s.paid[k] ?? 0;
      await db.installmentSchedule.create({ data: {
        contractId: id, installmentNo: k + 1, dueDate: dues[k], amount: s.amounts[k], paidAmount: paid,
        status: paid >= s.amounts[k] - 0.005 ? 'PAID' : dues[k] < new Date() ? 'OVERDUE' : paid > 0 ? 'PARTIAL' : 'PENDING',
        paidAt: paid >= s.amounts[k] - 0.005 ? new Date(Date.now() - 30 * DAY) : null,
      } });
    }
    for (const amount of s.payments) {
      await db.paymentTransaction.create({ data: { transactionRef: `rt-${Date.now()}-${Math.random()}`, contractId: id, customerId_uuid: c.customerId_uuid, amount, paymentMethod: 'CASH', status: 'SUCCESS', paymentDate: new Date() } });
    }
    if (s.latePaid) await db.penalty.create({ data: { contractId: id, amount: s.latePaid, paidAmount: s.latePaid, isPaid: true, paidAt: new Date(), reason: 'test', kind: 'LATE_INSTALLMENT' } });
    const money = s.payments.reduce((a, b) => a + b, 0);
    await db.hirePurchaseContract.update({ where: { id }, data: { totalPaid: r2(200 + money), outstandingBalance: s.storedOwed, penaltyOutstanding: 0, totalInstallments: s.amounts.length, status: 'ACTIVE', completedAt: null } });
  }
  function run(): string {
    return execFileSync('npx', ['ts-node', '--transpile-only', 'src/scripts/reconcileContractBalances.ts', '--apply', `--due=${DUE}`, `--only=${c.contractNumber}`], { env: process.env, encoding: 'utf8' });
  }
  async function state() {
    const k = await db.hirePurchaseContract.findUnique({ where: { id } });
    const inst = await db.installmentSchedule.findMany({ where: { contractId: id }, orderBy: { installmentNo: 'asc' } });
    const total = r2(inst.reduce((a: number, i: any) => a + i.amount, 0));
    const paid = r2(inst.reduce((a: number, i: any) => a + i.paidAmount, 0));
    return { k, inst, total, paid, asks: r2(total - paid) };
  }
  const agrees = (s: any, towards: number) => {
    assert.ok(Math.abs(s.total - F) < 0.01, `schedule total ${s.total} = finance`);
    assert.ok(Math.abs(s.paid - towards) < 0.01, `schedule paid ${s.paid} = money towards price ${towards}`);
    assert.ok(Math.abs(s.asks - s.k.outstandingBalance) < 0.01, `schedule asks ${s.asks} = balance ${s.k.outstandingBalance}`);
  };

  // A: late charge paid; schedule right; balance understated by the late charge.
  await shape({ amounts: [250, 250, 250, 250], paid: [250], payments: [300], latePaid: 50, storedOwed: 700 });
  let out = run(); let s = await state();
  console.log('A', s.k.outstandingBalance, s.inst.map((i: any) => `${i.amount}/${i.paidAmount}`).join(' '));
  assert.match(out, /corrected/); agrees(s, 250);
  assert.equal(s.k.outstandingBalance, 750);
  assert.ok(s.inst.slice(1, 3).every((i: any) => new Date(i.dueDate) < new Date()), 'genuine arrears keep their dates');
  assert.equal((await db.penalty.findFirst({ where: { contractId: id } })).paidAmount, 50, 'late charge untouched');

  // B: schedule 100 short and money under-credited by 20; all paid on the schedule.
  await shape({ amounts: [250, 250, 250, 150], paid: [250, 250, 250, 150], payments: [920], storedOwed: 80 });
  out = run(); s = await state();
  console.log('B', s.k.outstandingBalance, s.inst.map((i: any) => `${i.amount}/${i.paidAmount}`).join(' '));
  assert.match(out, /corrected/); agrees(s, 920);
  assert.equal(s.inst.length, 5); assert.equal(s.inst[4].amount, 100); assert.equal(s.inst[4].paidAmount, 20);
  assert.equal(new Date(s.inst[4].dueDate).toISOString().slice(0, 10), DUE);
  assert.equal(s.k.totalInstallments, 5); assert.equal(s.k.outstandingBalance, 80);

  // C: schedule shows 750 paid but only 600 came in (double-post leftover).
  await shape({ amounts: [250, 250, 250, 250], paid: [250, 250, 250], payments: [600], storedOwed: 400 });
  out = run(); s = await state();
  console.log('C', s.k.outstandingBalance, s.inst.map((i: any) => `${i.amount}/${i.paidAmount}/${i.status}/${new Date(i.dueDate).toISOString().slice(0, 10)}`).join(' '));
  assert.match(out, /corrected/); agrees(s, 600);
  assert.equal(s.inst[2].paidAmount, 100); assert.equal(s.inst[2].status, 'PARTIAL');
  assert.equal(new Date(s.inst[2].dueDate).toISOString().slice(0, 10), DUE, 'lost money and past due: moved');
  assert.equal(s.inst[0].status, 'PAID'); assert.equal(s.inst[1].status, 'PAID');

  // D: rounding left the schedule 3.50 over.
  await shape({ amounts: [250, 250, 250, 253.5], paid: [250], payments: [250], storedOwed: 750 });
  out = run(); s = await state();
  console.log('D', s.k.outstandingBalance, s.inst.map((i: any) => `${i.amount}/${i.paidAmount}`).join(' '));
  assert.match(out, /corrected/); agrees(s, 250);
  assert.equal(s.inst[3].amount, 250);

  // E: fully paid once corrected: left for a person, nothing written.
  await shape({ amounts: [250, 250, 250, 250], paid: [250, 250, 250, 200], payments: [1000], storedOwed: 50 });
  out = run(); s = await state();
  assert.match(out, /complete it by hand/); assert.doesNotMatch(out, /corrected CON/);
  assert.equal(s.k.outstandingBalance, 50); assert.equal(s.paid, 950);

  // F: already agrees: not touched.
  await shape({ amounts: [250, 250, 250, 250], paid: [250, 100], payments: [350], storedOwed: 650 });
  out = run();
  assert.match(out, /0 contract\(s\) to correct, 0 to look at/);

  console.log('ALL OK');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FAIL', e?.message || e); await prisma.$disconnect(); process.exit(1); });
