/**
 * Put money back on instalment schedules that ask for less than the contract
 * is owed, so it is collected (owner's rule: nothing is waived).
 *
 * Cause: amending a contract (price or count) rebuilt the unpaid instalments
 * to total "finance amount minus everything paid", but a part-paid instalment
 * kept its part payment too, so that part payment was subtracted twice and the
 * schedule came out short by it. Contract totals were always right (they are
 * summed from the payments); only the schedule is short.
 *
 *   npx ts-node --transpile-only src/scripts/restoreShrunkSchedules.ts                     # preview only
 *   npx ts-node --transpile-only src/scripts/restoreShrunkSchedules.ts --apply --due=YYYY-MM-DD
 *   add --only=CON...,CON... to limit it to some contracts
 *
 * Only contracts where the schedule's paid amounts match the money received
 * exactly, and the schedule total is short of the finance amount by exactly
 * the balance the schedule fails to ask for, are touched:
 *  - schedule still running (some instalment not paid): the shortfall is
 *    added to the last unpaid instalment;
 *  - schedule finished (every instalment paid): a new instalment for the
 *    shortfall is added, due on --due (required to apply these). The contract
 *    end date moves to that day.
 * Each fix writes an audit entry with the schedule as it was. Everything else
 * that disagrees is listed for a person to look at, and left alone.
 */
import prisma from '../config/database';
import { createAuditLog } from '../services/auditService';

const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice('--only='.length).split(',').filter(Boolean);
const DUE_ARG = (process.argv.find((a) => a.startsWith('--due=')) || '').slice('--due='.length);
const round2 = (n: number) => Math.round(n * 100) / 100;

function parseDue(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const due = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(due.getTime()) ? null : due;
}

async function main() {
  const due = DUE_ARG ? parseDue(DUE_ARG) : null;
  if (DUE_ARG && !due) throw new Error('--due must be YYYY-MM-DD');
  if (due && due.getTime() < Date.now() - 86_400_000) throw new Error('--due must be today or later');

  const contracts = await prisma.hirePurchaseContract.findMany({
    where: { status: { in: ['ACTIVE', 'DEFAULTED'] }, ...(ONLY.length ? { contractNumber: { in: ONLY } } : {}) },
    select: {
      id: true, contractNumber: true, status: true, totalPrice: true, depositAmount: true, financeAmount: true,
      totalPaid: true, outstandingBalance: true, totalInstallments: true, endDate: true, paymentFrequency: true,
      customer: { select: { firstName: true, lastName: true } },
      installments: { orderBy: { installmentNo: 'asc' }, select: { id: true, installmentNo: true, dueDate: true, amount: true, paidAmount: true, status: true, paidAt: true } },
      payments: { where: { status: 'SUCCESS' }, select: { amount: true, unlockFee: true } },
    },
  });

  const isPaid = (i: { status: string; amount: number; paidAmount: number }) => i.status === 'PAID' || i.paidAmount >= i.amount - 0.005;
  const target = (c: typeof contracts[number]) => [...c.installments].reverse().find((i) => !isPaid(i)) ?? null;
  const toFix: Array<{ c: typeof contracts[number]; short: number; finished: boolean }> = [];
  const review: string[] = [];

  for (const c of contracts) {
    if (!c.installments.length) continue;
    const schedTotal = round2(c.installments.reduce((s, i) => s + i.amount, 0));
    const schedPaid = round2(c.installments.reduce((s, i) => s + i.paidAmount, 0));
    const schedLeft = round2(schedTotal - schedPaid);
    const money = round2(c.payments.reduce((s, p) => s + p.amount - (p.unlockFee || 0), 0));
    const owed = round2(c.outstandingBalance);
    if (Math.abs(owed - schedLeft) <= 1) continue; // schedule asks for what is owed (to within rounding)

    const short = round2(c.financeAmount - schedTotal);
    const clean = Math.abs(money - schedPaid) <= 0.05 && short >= 0.05 && Math.abs(owed - (schedLeft + short)) <= 0.05;
    const who = `${c.contractNumber} ${c.customer.firstName} ${c.customer.lastName}`.replace(/\s+/g, ' ');
    if (!clean) {
      const why = Math.abs(money - schedPaid) > 0.05
        ? `schedule shows ${schedPaid.toFixed(2)} paid but ${money.toFixed(2)} was received`
        : owed < schedLeft ? `schedule asks for ${schedLeft.toFixed(2)}, more than the ${owed.toFixed(2)} owed` : `schedule total ${schedTotal.toFixed(2)} vs finance ${c.financeAmount.toFixed(2)}`;
      review.push(`${who}: owed ${owed.toFixed(2)}, schedule asks ${schedLeft.toFixed(2)} (${why})`);
      continue;
    }
    toFix.push({ c, short, finished: target(c) === null });
  }

  console.log(`${APPLY ? 'APPLYING' : 'PREVIEW'}: ${toFix.length} schedule(s) to restore, ${review.length} to look at by hand\n`);
  for (const { c, short, finished } of toFix) {
    const last = c.installments[c.installments.length - 1];
    const t = target(c);
    const who = `${c.contractNumber} ${c.customer.firstName} ${c.customer.lastName}`.replace(/\s+/g, ' ');
    const plan = finished || !t
      ? `all paid: add instalment #${last.installmentNo + 1} of GHS ${short.toFixed(2)} due ${due ? due.toISOString().slice(0, 10) : '(needs --due)'}`
      : `last unpaid instalment #${t.installmentNo} (due ${t.dueDate.toISOString().slice(0, 10)}, ${t.status}) ${t.amount.toFixed(2)} -> ${round2(t.amount + short).toFixed(2)}`;
    console.log(`  ${who}: owed ${c.outstandingBalance.toFixed(2)}, schedule short by ${short.toFixed(2)} -> ${plan}`);
  }
  if (review.length) {
    console.log('\nLeft alone, for a person to check:');
    for (const r of review) console.log(`  ${r}`);
  }
  if (!APPLY) { console.log('\nPreview only. Nothing was changed.'); return; }
  if (toFix.some((f) => f.finished) && !due) throw new Error('Some schedules are finished: pass --due=YYYY-MM-DD for the new instalment');

  let done = 0;
  for (const { c, short, finished } of toFix) {
    const last = c.installments[c.installments.length - 1];
    const t = target(c);
    const before = c.installments.map((i) => ({ no: i.installmentNo, due: i.dueDate, amount: i.amount, paid: i.paidAmount, status: i.status }));
    await prisma.$transaction(async (tx) => {
      // Re-read inside the transaction: skip if anything moved since the preview.
      const now = await tx.installmentSchedule.findMany({ where: { contractId: c.id }, select: { amount: true, paidAmount: true } });
      const total = round2(now.reduce((s, i) => s + i.amount, 0));
      if (Math.abs(round2(c.financeAmount - total) - short) > 0.005) throw new Error(`${c.contractNumber} changed since the preview; run it again`);
      if (finished || !t) {
        await tx.installmentSchedule.create({ data: { contractId: c.id, installmentNo: last.installmentNo + 1, dueDate: due!, amount: short, paidAmount: 0, status: 'PENDING' } });
        await tx.hirePurchaseContract.update({ where: { id: c.id }, data: { totalInstallments: c.installments.length + 1, endDate: due! > c.endDate ? due! : c.endDate } });
      } else {
        await tx.installmentSchedule.update({ where: { id: t.id }, data: { amount: round2(t.amount + short) } });
      }
    });
    await createAuditLog({
      action: 'SCHEDULE_SHORTFALL_RESTORED',
      entity: 'HirePurchaseContract',
      entityId: c.id,
      oldValues: { contractNumber: c.contractNumber, installments: before },
      newValues: {
        contractNumber: c.contractNumber,
        restored: short,
        how: finished || !t ? `new instalment #${last.installmentNo + 1} due ${due!.toISOString().slice(0, 10)}` : `added to instalment #${t.installmentNo}`,
        reason: 'An amendment counted a part payment twice, so the schedule asked for less than the contract is owed. Restored so it is collected.',
      },
    });
    done++;
    console.log(`  restored ${c.contractNumber}`);
  }
  console.log(`\nDone: ${done} schedule(s) restored.`);
}

main()
  .catch((e) => { console.error(e?.message || e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
