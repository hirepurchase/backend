/**
 * Make each running contract's balance, schedule and money agree, so every
 * cedi owed is collected (owner's rule: nothing is waived).
 *
 * For a contract to agree, all three must hold:
 *  1. the instalments add up to the finance amount;
 *  2. the instalments show as paid exactly the money received towards the
 *     price (payments, less unlock fees, less what went to late charges);
 *  3. the balance is the finance amount less that money, so it equals what
 *     the schedule still asks for.
 *
 * What went wrong before:
 *  - late-charge money was counted as paying the price, so the balance was
 *    understated by the late charges paid (fixed in code with this script);
 *  - amendments left some schedules short of the finance amount;
 *  - some schedules show more or less paid than the money received
 *    (leftovers of double-posting and of amendments);
 *  - rounding left some schedules a few cedis over the finance amount.
 *
 * What it does, per contract that disagrees:
 *  - schedule short: the shortfall goes on the last instalment if that is
 *    still unpaid after step 2, or a new instalment due --due if all are paid;
 *  - schedule over: the excess comes off the last instalment(s);
 *  - paid amounts wrong: instalments are re-filled oldest first from the money
 *    towards the price (late charges are left exactly as they are). An
 *    instalment that loses money it showed as paid, and is past due, moves to
 *    --due so the phone is not locked or charged for our bookkeeping error.
 *    Instalments that were already unpaid keep their dates;
 *  - balance and total paid are recomputed.
 * Each fix is checked inside its transaction and writes an audit entry with
 * the schedule and totals as they were.
 *
 * Left alone and listed for a person: contracts with no schedule, with
 * written-off instalments, whose price less deposit is not the finance amount,
 * that would be fully paid (completion runs commission and unlock steps, so a
 * person does it), or that received more than the finance amount.
 *
 *   npx ts-node --transpile-only src/scripts/reconcileContractBalances.ts                    # preview only
 *   npx ts-node --transpile-only src/scripts/reconcileContractBalances.ts --apply --due=YYYY-MM-DD
 *   add --only=CON...,CON... to limit it to some contracts
 *   --min=1 (default): only contracts off by more than this many cedis
 */
import prisma from '../config/database';
import { createAuditLog } from '../services/auditService';
import { moneyTowardsPrice } from '../services/paymentAllocationService';

const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice('--only='.length).split(',').filter(Boolean);
const DUE_ARG = (process.argv.find((a) => a.startsWith('--due=')) || '').slice('--due='.length);
const TOL = 0.01;
// Only contracts off by more than this are picked up (pesewa rounding on
// hundreds of schedules is left alone); each one picked is corrected exactly.
const MIN = Number((process.argv.find((a) => a.startsWith('--min=')) || '--min=1').slice('--min='.length));
const r2 = (n: number) => Math.round(n * 100) / 100;
const ymd = (d: Date) => d.toISOString().slice(0, 10);

type Inst = { id: string; installmentNo: number; dueDate: Date; amount: number; paidAmount: number; status: string; paidAt: Date | null };
type Row = { id: string | null; installmentNo: number; dueDate: Date; amount: number; paidAmount: number; status: string; paidAt: Date | null; old: Inst | null };

function parseDue(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const due = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(due.getTime()) ? null : due;
}

/** The schedule as it should be, worked out without writing anything. */
function plan(c: { financeAmount: number }, insts: Inst[], towardsPrice: number, due: Date | null, today: Date) {
  const rows: Row[] = insts.map((i) => ({ ...i, old: i }));
  const steps: string[] = [];
  const schedTotal = r2(rows.reduce((s, i) => s + i.amount, 0));
  const schedPaid = r2(rows.reduce((s, i) => s + i.paidAmount, 0));
  let refill = Math.abs(schedPaid - towardsPrice) > TOL;

  // 1. Schedule total = finance amount.
  const diff = r2(c.financeAmount - schedTotal);
  if (diff < -TOL) {
    let excess = -diff;
    for (let k = rows.length - 1; k >= 0 && excess > 0.005; k--) {
      const cut = r2(Math.min(excess, rows[k].amount));
      rows[k].amount = r2(rows[k].amount - cut);
      excess = r2(excess - cut);
      steps.push(`#${rows[k].installmentNo} ${r2(rows[k].amount + cut).toFixed(2)} -> ${rows[k].amount.toFixed(2)} (schedule was ${(-diff).toFixed(2)} over)`);
      if (rows[k].paidAmount > rows[k].amount + 0.005) refill = true;
    }
  } else if (diff > TOL) {
    // Would the last instalment still be unpaid once paid amounts are right?
    const lastUnpaid = refill
      ? towardsPrice < schedTotal - 0.005
      : rows[rows.length - 1].paidAmount < rows[rows.length - 1].amount - 0.005;
    const target = refill ? rows[rows.length - 1] : [...rows].reverse().find((i) => i.paidAmount < i.amount - 0.005) ?? null;
    if (lastUnpaid && target) {
      steps.push(`#${target.installmentNo} ${target.amount.toFixed(2)} -> ${r2(target.amount + diff).toFixed(2)} (schedule was ${diff.toFixed(2)} short)`);
      target.amount = r2(target.amount + diff);
    } else {
      const no = rows[rows.length - 1].installmentNo + 1;
      rows.push({ id: null, installmentNo: no, dueDate: due ?? new Date(NaN), amount: diff, paidAmount: 0, status: 'PENDING', paidAt: null, old: null });
      steps.push(`new #${no} GHS ${diff.toFixed(2)} due ${due ? ymd(due) : '(needs --due)'} (schedule was ${diff.toFixed(2)} short, all paid)`);
    }
  }

  // 2. Paid amounts = money towards the price, oldest first.
  if (refill) {
    let left = towardsPrice;
    for (const row of rows) {
      const pay = r2(Math.max(0, Math.min(left, row.amount)));
      left = r2(left - pay);
      row.paidAmount = pay;
    }
    steps.push(`instalments re-filled from GHS ${towardsPrice.toFixed(2)} received towards the price (they showed ${schedPaid.toFixed(2)})`);
    if (left > TOL) return { rows, steps, problem: `received ${left.toFixed(2)} more than the finance amount` };
  }

  // 3. Statuses and dates for the rows that changed.
  const moved: number[] = [];
  for (const row of rows) {
    const o = row.old;
    const lostMoney = o && row.paidAmount < o.paidAmount - 0.005;
    const unpaid = row.paidAmount < row.amount - 0.005;
    if (lostMoney && unpaid && row.dueDate < today) {
      if (due) row.dueDate = due;
      moved.push(row.installmentNo);
    }
    if (o && Math.abs(o.amount - row.amount) < 0.005 && Math.abs(o.paidAmount - row.paidAmount) < 0.005 && row.dueDate === o.dueDate) continue;
    if (!unpaid) {
      row.status = 'PAID';
      row.paidAt = o && o.status === 'PAID' && o.paidAt ? o.paidAt : new Date();
    } else {
      row.paidAt = null;
      row.status = row.dueDate < today ? 'OVERDUE' : row.paidAmount > 0.005 ? 'PARTIAL' : 'PENDING';
    }
  }
  if (moved.length) steps.push(`showed as paid, now not, and past due: ${moved.map((n) => `#${n}`).join(', ')} moved to ${due ? ymd(due) : '(needs --due)'}`);
  return { rows, steps, problem: null as string | null, needsDue: rows.some((r) => Number.isNaN(r.dueDate.getTime())) || (moved.length > 0 && !due) };
}

async function main() {
  const due = DUE_ARG ? parseDue(DUE_ARG) : null;
  if (DUE_ARG && !due) throw new Error('--due must be YYYY-MM-DD');
  if (due && due.getTime() < Date.now() - 86_400_000) throw new Error('--due must be today or later');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const contracts = await prisma.hirePurchaseContract.findMany({
    where: { status: { in: ['ACTIVE', 'DEFAULTED'] }, ...(ONLY.length ? { contractNumber: { in: ONLY } } : {}) },
    select: {
      id: true, contractNumber: true, status: true, totalPrice: true, depositAmount: true, financeAmount: true,
      totalPaid: true, outstandingBalance: true, penaltyOutstanding: true, totalInstallments: true, endDate: true,
      customer: { select: { firstName: true, lastName: true } },
      installments: { orderBy: { installmentNo: 'asc' }, select: { id: true, installmentNo: true, dueDate: true, amount: true, paidAmount: true, status: true, paidAt: true } },
      payments: { where: { status: 'SUCCESS' }, select: { amount: true, unlockFee: true } },
      penalties: { select: { paidAmount: true } },
    },
    orderBy: { contractNumber: 'asc' },
  });

  const fixes: Array<{ c: typeof contracts[number]; p: ReturnType<typeof plan>; paymentsSum: number; lateChargesPaid: number; towardsPrice: number; newOwed: number }> = [];
  const review: string[] = [];

  for (const c of contracts) {
    const who = `${c.contractNumber} ${c.customer.firstName} ${c.customer.lastName}`.replace(/\s+/g, ' ');
    // Same sums as moneyTowardsPrice, from rows already loaded.
    const paymentsSum = r2(c.payments.reduce((s, x) => s + x.amount - (x.unlockFee ?? 0), 0));
    const lateChargesPaid = r2(c.penalties.reduce((s, x) => s + (x.paidAmount ?? 0), 0));
    const towardsPrice = r2(paymentsSum - lateChargesPaid);
    const newOwed = r2(c.totalPrice - c.depositAmount - towardsPrice);
    const schedTotal = r2(c.installments.reduce((s, i) => s + i.amount, 0));
    const schedPaid = r2(c.installments.reduce((s, i) => s + i.paidAmount, 0));
    const off = Math.max(
      Math.abs(schedTotal - c.financeAmount),
      Math.abs(schedPaid - towardsPrice),
      Math.abs(c.outstandingBalance - newOwed),
      Math.abs(c.outstandingBalance - r2(schedTotal - schedPaid)),
    );
    if (off <= MIN) continue;

    const owedNow = `owed ${c.outstandingBalance.toFixed(2)}, schedule asks ${r2(schedTotal - schedPaid).toFixed(2)}`;
    if (!c.installments.length) { review.push(`${who}: no instalment schedule at all (price ${c.totalPrice.toFixed(2)}, ${owedNow})`); continue; }
    if (c.installments.some((i) => i.status === 'WRITTEN_OFF')) { review.push(`${who}: has written-off instalments (${owedNow})`); continue; }
    if (Math.abs(r2(c.totalPrice - c.depositAmount) - c.financeAmount) > TOL) { review.push(`${who}: price less deposit ${r2(c.totalPrice - c.depositAmount).toFixed(2)} is not the finance amount ${c.financeAmount.toFixed(2)}`); continue; }
    if (newOwed <= 0.005) { review.push(`${who}: fully paid once corrected (received ${towardsPrice.toFixed(2)} towards ${c.financeAmount.toFixed(2)}); complete it by hand`); continue; }

    const p = plan(c, c.installments, towardsPrice, due, today);
    if (p.problem) { review.push(`${who}: ${p.problem}`); continue; }
    fixes.push({ c, p, paymentsSum, lateChargesPaid, towardsPrice, newOwed });
  }

  console.log(`${APPLY ? 'APPLYING' : 'PREVIEW'}: ${fixes.length} contract(s) to correct, ${review.length} to look at by hand\n`);
  for (const { c, p, lateChargesPaid, newOwed } of fixes) {
    const who = `${c.contractNumber} ${c.customer.firstName} ${c.customer.lastName}`.replace(/\s+/g, ' ');
    const asks = r2(p.rows.reduce((s, i) => s + i.amount - i.paidAmount, 0));
    console.log(`  ${who} [${c.status}]: balance ${c.outstandingBalance.toFixed(2)} -> ${newOwed.toFixed(2)}${lateChargesPaid > 0.005 ? ` (late charges paid ${lateChargesPaid.toFixed(2)})` : ''}; schedule will ask ${asks.toFixed(2)}`);
    for (const s of p.steps) console.log(`      ${s}`);
  }
  if (review.length) {
    console.log('\nLeft alone, for a person to check:');
    for (const r of review) console.log(`  ${r}`);
  }
  if (!APPLY) { console.log('\nPreview only. Nothing was changed.'); return; }
  if (fixes.some((f) => f.p.needsDue)) throw new Error('Some fixes add or move an instalment: pass --due=YYYY-MM-DD');

  let done = 0;
  for (const { c, p, paymentsSum, towardsPrice, newOwed } of fixes) {
    const before = {
      totalPaid: c.totalPaid, outstandingBalance: c.outstandingBalance, totalInstallments: c.totalInstallments, endDate: c.endDate,
      installments: c.installments.map((i) => ({ no: i.installmentNo, due: i.dueDate, amount: i.amount, paid: i.paidAmount, status: i.status })),
    };
    try {
      await prisma.$transaction(async (tx) => {
        // Re-read inside the transaction: skip if anything moved since the preview.
        const k = await tx.hirePurchaseContract.findUniqueOrThrow({ where: { id: c.id }, select: { outstandingBalance: true, totalPaid: true, updatedAt: true } });
        const nowInst = await tx.installmentSchedule.findMany({ where: { contractId: c.id }, select: { amount: true, paidAmount: true } });
        const m = await moneyTowardsPrice(c.id, tx);
        if (Math.abs(k.outstandingBalance - c.outstandingBalance) > 0.005 || Math.abs(m.towardsPrice - towardsPrice) > 0.005 || nowInst.length !== c.installments.length
          || Math.abs(r2(nowInst.reduce((s, i) => s + i.paidAmount, 0)) - r2(c.installments.reduce((s, i) => s + i.paidAmount, 0))) > 0.005) {
          throw new Error('changed since the preview; run it again');
        }
        let endDate = c.endDate;
        for (const row of p.rows) {
          const o = row.old;
          if (!o) {
            await tx.installmentSchedule.create({ data: { contractId: c.id, installmentNo: row.installmentNo, dueDate: row.dueDate, amount: row.amount, paidAmount: row.paidAmount, status: row.status, paidAt: row.paidAt } });
          } else if (Math.abs(o.amount - row.amount) > 0.005 || Math.abs(o.paidAmount - row.paidAmount) > 0.005 || o.dueDate !== row.dueDate || o.status !== row.status) {
            await tx.installmentSchedule.update({ where: { id: o.id }, data: { amount: row.amount, paidAmount: row.paidAmount, dueDate: row.dueDate, status: row.status, paidAt: row.paidAt } });
          }
          if (row.dueDate > endDate) endDate = row.dueDate;
        }
        await tx.hirePurchaseContract.update({
          where: { id: c.id },
          data: { totalPaid: r2(c.depositAmount + paymentsSum), outstandingBalance: newOwed, totalInstallments: p.rows.length, endDate },
        });
        // The three rules must hold now, or nothing is written.
        const after = await tx.installmentSchedule.findMany({ where: { contractId: c.id }, select: { amount: true, paidAmount: true } });
        const total = r2(after.reduce((s, i) => s + i.amount, 0));
        const paid = r2(after.reduce((s, i) => s + i.paidAmount, 0));
        const off = (x: number, y: number) => Math.abs(x - y) > TOL + 0.005; // a pesewa either way, plus float noise
        if (off(total, c.financeAmount) || off(paid, towardsPrice) || off(r2(total - paid), newOwed)) {
          throw new Error(`check failed after correcting (schedule ${total}, paid ${paid}, owed ${newOwed})`);
        }
      }, { timeout: 60000, maxWait: 10000 });
    } catch (e: any) {
      console.log(`  SKIPPED ${c.contractNumber}: ${e?.message || e}`);
      continue;
    }
    await createAuditLog({
      action: 'CONTRACT_BALANCE_RECONCILED',
      entity: 'HirePurchaseContract',
      entityId: c.id,
      oldValues: { contractNumber: c.contractNumber, ...before },
      newValues: {
        contractNumber: c.contractNumber,
        outstandingBalance: newOwed,
        totalPaid: r2(c.depositAmount + paymentsSum),
        steps: p.steps,
        reason: 'Balance, schedule and money received made to agree, so everything owed is collected (late-charge money no longer counted towards the price).',
      },
    });
    done++;
    console.log(`  corrected ${c.contractNumber}`);
  }
  console.log(`\nDone: ${done} of ${fixes.length} contract(s) corrected.`);
}

main()
  .catch((e) => { console.error(e?.message || e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
