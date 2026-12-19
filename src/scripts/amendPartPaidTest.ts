/**
 * Amending a contract with a part-paid instalment must keep the schedule
 * asking for exactly what is owed (the part payment used to be taken off
 * twice). LOCAL TEST DATABASE ONLY: it reshapes an active contract.
 *
 *   DATABASE_URL=postgresql://pt:pt@localhost:55433/hp npx ts-node --transpile-only src/scripts/amendPartPaidTest.ts
 */
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: this test changes data and only runs against a local database.');
  process.exit(1);
}
import assert from 'assert';
import prisma from '../config/database';
import { amendContract } from '../controllers/contractController';
const r2 = (n: number) => Math.round(n * 100) / 100;
async function call(id: string, body: any, adminId: string) {
  let status = 200; let out: any;
  const res: any = { status(s: number) { status = s; return res; }, json(j: any) { out = j; return res; } };
  await amendContract({ params: { id }, body, headers: {}, ip: '127.0.0.1', get: () => undefined, user: { id: adminId, role: 'SUPER_ADMIN' }, admin: { id: adminId, role: 'SUPER_ADMIN' } } as any, res);
  return { status, out };
}
(async () => {
  const db = prisma as any;
  const admin = await db.adminUser.findFirst({ where: { email: 'admin@hirepurchase.com' } });
  const cands = await db.hirePurchaseContract.findMany({ where: { status: 'ACTIVE' }, include: { installments: { orderBy: { installmentNo: 'asc' } } }, take: 200 });
  const c = cands.find((x: any) => x.installments.length >= 6 && x.installments.length <= 24 && x.financeAmount > 300);
  assert.ok(c, 'need an active 12-week contract in the test DB');
  // Shape it like Lydia's: #1 paid, #2 part paid, the rest unpaid.
  const n = c.installments.length; const amt = r2(c.financeAmount / n); assert.ok(n >= 4, 'need 4+ instalments');
  for (const i of c.installments) {
    const paid = i.installmentNo === 1 ? amt : i.installmentNo === 2 ? 75.66 : 0;
    await db.installmentSchedule.update({ where: { id: i.id }, data: { amount: amt, paidAmount: paid, status: paid >= amt ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING' } });
  }
  const paid = r2(amt + 75.66);
  await db.hirePurchaseContract.update({ where: { id: c.id }, data: { totalPaid: r2(c.depositAmount + paid), outstandingBalance: r2(c.totalPrice - c.depositAmount - paid) } });

  const newPrice = c.totalPrice + 180;
  const r = await call(c.id, { totalPrice: newPrice, reason: 'test' }, admin.id);
  assert.equal(r.status, 200, JSON.stringify(r.out));
  const after = await db.installmentSchedule.findMany({ where: { contractId: c.id } });
  const k = await db.hirePurchaseContract.findUnique({ where: { id: c.id } });
  const total = r2(after.reduce((s: number, i: any) => s + i.amount, 0));
  const left = r2(after.reduce((s: number, i: any) => s + i.amount - i.paidAmount, 0));
  console.log('finance', k.financeAmount, 'schedule total', total, 'schedule asks', left, 'contract owed', k.outstandingBalance);
  assert.ok(Math.abs(total - k.financeAmount) < 0.1, 'schedule total covers the finance amount');
  assert.ok(Math.abs(left - k.outstandingBalance) < 0.1, 'schedule asks for what is owed');
  // Back to the original price: still consistent.
  const back = await call(c.id, { totalPrice: c.totalPrice, reason: 'test back' }, admin.id);
  assert.equal(back.status, 200);
  const after2 = await db.installmentSchedule.findMany({ where: { contractId: c.id } });
  const k2 = await db.hirePurchaseContract.findUnique({ where: { id: c.id } });
  const left2 = r2(after2.reduce((s: number, i: any) => s + i.amount - i.paidAmount, 0));
  console.log('after going back: schedule asks', left2, 'owed', k2.outstandingBalance);
  assert.ok(Math.abs(left2 - k2.outstandingBalance) < 0.1);
  // Cutting to 1 remaining instalment would drop part-paid ones? #2 is kept first, so 2 total instalments keeps #2.
  const cut = await call(c.id, { totalInstallments: 2, reason: 'test cut' }, admin.id);
  console.log('cut to 2 instalments:', cut.status, cut.out?.error ?? 'ok');
  console.log('ALL OK');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FAIL', e?.message || e); await prisma.$disconnect(); process.exit(1); });
