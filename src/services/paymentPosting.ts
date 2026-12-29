/**
 * Posting a customer payment: putting its money on the overdue instalments,
 * late charges and later instalments, and updating the contract's totals.
 *
 * A payment becomes SUCCESS and is posted in ONE database transaction.
 * Before, it was marked SUCCESS first and posted after. When the posting
 * failed (a slow or dropped database connection), the payment stayed SUCCESS
 * with its money on no instalment, and every later callback was ignored as
 * "already successful": a customer who had paid was locked for an "overdue"
 * instalment (CON2612ZIT355, 29 Dec 2026). Now a failure changes nothing: the
 * payment is still waiting (or failed), so the gateway's next callback, a
 * status check or the ten-minute sweep posts it later.
 *
 * Exactly once: only the call that moves the payment to SUCCESS posts it,
 * and payments on the same contract are posted one at a time (the contract's
 * row is locked), so two arriving together never fill the same instalment
 * from a stale view.
 *
 * What follows the posting (opening a paid unlock window, closing settled
 * unlocks and agent bars, judging the phone, telling PayTrigger) runs after
 * the commit. It never undoes the money, and its errors are logged rather
 * than thrown, so a caller never reports a recorded payment as failed and
 * invites a second one. The device is judged again by the scheduled checks.
 */
import prisma from '../config/database';
import { roundMoney } from '../utils/helpers';
import { allocatePaymentAcrossContract, moneyTowardsPrice, principalOutstanding } from './paymentAllocationService';
import { applyTemporaryUnlock } from './paidUnlockService';
import { settleTemporaryUnlockOnPayment } from './temporaryUnlockService';
import { safelyEvaluateManagedDeviceForContract } from './deviceControlPolicyService';
import { notifyPayTrigger } from './payTrigger/events';

/** The production database can take several seconds per query when busy; the default 5 s limit was too tight. */
export const POSTING_TX_OPTIONS = { maxWait: 15_000, timeout: 30_000 };

export interface PostedPayment {
  paymentId: string;
  transactionRef: string;
  contractId: string;
}

// Lets a test make the posting fail part-way, as a dropped connection would.
let faultForTest: ((paymentId: string) => void) | null = null;
export function setPostingFaultForTest(fault: ((paymentId: string) => void) | null): void {
  faultForTest = fault;
}

/**
 * Post a payment that is SUCCESS inside `tx`: allocate its money (less any
 * unlock fee) and recompute the contract's totals, completing it when nothing
 * is left to pay. Null when the payment is not SUCCESS or has no contract.
 */
async function postInTx(tx: any, paymentId: string): Promise<PostedPayment | null> {
  const payment = await tx.paymentTransaction.findUnique({
    where: { id: paymentId },
    select: { id: true, transactionRef: true, contractId: true, amount: true, unlockFee: true, status: true },
  });
  if (!payment || payment.status !== 'SUCCESS' || !payment.contractId) return null;

  // One posting per contract at a time, and the instalments read after the lock.
  await tx.$queryRaw`SELECT id FROM "HirePurchaseContract" WHERE id = ${payment.contractId} FOR UPDATE`;
  const contract = await tx.hirePurchaseContract.findUnique({
    where: { id: payment.contractId },
    select: {
      id: true, totalPrice: true, depositAmount: true, completedAt: true,
      installments: { where: { status: { in: ['PENDING', 'PARTIAL', 'OVERDUE'] } }, orderBy: { installmentNo: 'asc' } },
    },
  });
  if (!contract) return null;

  // An unlock's charge is the company's fee, not money towards the contract.
  await allocatePaymentAcrossContract({
    contractId: contract.id,
    installments: contract.installments,
    amount: roundMoney(payment.amount - (payment.unlockFee ?? 0)),
    tx,
  });
  faultForTest?.(paymentId);

  // Totals from all successful payments, so they cannot drift.
  const { paymentsSum, towardsPrice } = await moneyTowardsPrice(contract.id, tx);
  const outstanding = principalOutstanding(contract, towardsPrice);
  const update: Record<string, unknown> = {
    totalPaid: roundMoney(contract.depositAmount + paymentsSum),
    outstandingBalance: Math.max(0, outstanding),
  };
  // Unpaid late charges block completion: completing releases the phone,
  // the only way left to collect them. Read after allocation, which may have
  // just cleared them.
  const penaltyDue = (await tx.hirePurchaseContract.findUnique({ where: { id: contract.id }, select: { penaltyOutstanding: true } }))?.penaltyOutstanding ?? 0;
  if (outstanding <= 0.005 && penaltyDue <= 0.005) {
    update.status = 'COMPLETED';
    update.outstandingBalance = 0;
    // Completion pay and the scorecards count completions by this date.
    update.completedAt = contract.completedAt ?? new Date();
  }
  await tx.hirePurchaseContract.update({ where: { id: contract.id }, data: update });
  return { paymentId: payment.id, transactionRef: payment.transactionRef, contractId: contract.id };
}

/** Steps after the money is in. Logged, never thrown (see the note at the top). */
async function afterPosting(p: PostedPayment): Promise<void> {
  const step = async (name: string, fn: () => Promise<unknown> | unknown) => {
    try {
      await fn();
    } catch (error: any) {
      console.error(`[PaymentPosting] ${name} failed after posting ${p.transactionRef}:`, error?.message || error);
    }
  };
  // A charge made for a paid temporary unlock opens its window now the money is in.
  await step('paid unlock', () => applyTemporaryUnlock(p.transactionRef, p.paymentId));
  // Close any unlock window or agent bar just settled, before the phone is judged.
  await step('unlock settlement', () => settleTemporaryUnlockOnPayment(p.contractId));
  await step('device check', () => safelyEvaluateManagedDeviceForContract(p.contractId));
  await step('PayTrigger', () => notifyPayTrigger(p.contractId, 'PAYMENT'));
}

/**
 * Move a payment to SUCCESS from one of `from` and post it, together. False
 * when the payment was not in one of those states (already settled, or
 * reversed): nothing is changed or posted.
 */
export async function claimAndPostPayment(
  paymentId: string,
  claim: { from: string[]; data?: Record<string, unknown> },
): Promise<boolean> {
  const posted = await prisma.$transaction(async (tx) => {
    const claimed = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, status: { in: claim.from } },
      data: { ...(claim.data ?? {}), status: 'SUCCESS' },
    });
    if (claimed.count === 0) return false as const;
    return postInTx(tx, paymentId);
  }, POSTING_TX_OPTIONS);
  if (posted === false) return false;
  if (posted) await afterPosting(posted);
  return true;
}

/** Record money received (cash, a staff unlock payment) as SUCCESS and post it, together. */
export async function createAndPostPayment(data: Record<string, unknown>): Promise<any> {
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.paymentTransaction.create({ data: { ...data, status: 'SUCCESS' } as any });
    return { payment, posted: await postInTx(tx, payment.id) };
  }, POSTING_TX_OPTIONS);
  if (result.posted) await afterPosting(result.posted);
  return result.payment;
}

/**
 * Post a payment that is already SUCCESS and has never been posted. Only for
 * tests and repairs: every live path claims or creates and posts together.
 */
export async function postRecordedPayment(paymentId: string): Promise<void> {
  const posted = await prisma.$transaction((tx) => postInTx(tx, paymentId), POSTING_TX_OPTIONS);
  if (posted) await afterPosting(posted);
}
