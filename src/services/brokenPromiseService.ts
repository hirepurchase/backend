import prisma from '../config/database';
import { buildCallRows } from './callQueueService';

/**
 * Promises to pay that were not kept, for recovery-call supervisors to send
 * back to a caller for a follow-up.
 *
 * A customer is listed when their latest promise (a newer promise replaces an
 * older one):
 *  - fell due at least `graceDays` days ago (and not more than `maxAgeDays`);
 *  - has not been met: less than the promised amount paid since it was made,
 *    or nothing at all when no amount was given;
 *  - and they are still behind on an active contract.
 * They drop off once they pay what they promised, catch up, or promise again.
 */

const DAY_MS = 86_400_000;
/** Days after the promised date before a promise counts as broken in the morning share. */
export const BROKEN_PROMISE_GRACE_DAYS = 2;
const round2 = (n: number) => Math.round(n * 100) / 100;
function startOfDay(d: Date): Date {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  return s;
}
const fullName = (o: { firstName: string; lastName: string } | null | undefined) => (o ? `${o.firstName} ${o.lastName}`.trim() : 'Unknown');

export interface BrokenPromise {
  customerUuid: string;
  customerId: string | null;
  name: string;
  phone: string | null;
  promisedAt: Date;
  promiseDate: Date;
  promisedAmount: number | null;
  promisedTo: string;
  promiseNotes: string | null;
  daysLate: number;
  paidSince: number;
  amountOverdue: number;
  daysOverdue: number;
  callsSince: number;
  lastCallSince: { outcome: string; at: Date; by: string } | null;
  /** Who has them on today's list; filled in by the caller of brokenPromises. */
  today?: { day: string; officerId: string; officer: string; kind: string; called: boolean; outcome: string | null } | null;
  promisedToId: string;
}

export async function brokenPromises(opts: { graceDays?: number; maxAgeDays?: number } = {}, now = new Date()): Promise<BrokenPromise[]> {
  const graceDays = Math.min(30, Math.max(0, Math.floor(opts.graceDays ?? 2)));
  const maxAgeDays = Math.min(120, Math.max(graceDays + 1, Math.floor(opts.maxAgeDays ?? 30)));
  const today = startOfDay(now);
  // Promise day + grace days <= today.
  const dueBefore = new Date(today.getTime() - (graceDays - 1) * DAY_MS);
  const notOlderThan = new Date(today.getTime() - maxAgeDays * DAY_MS);

  const candidates = await prisma.contactAttempt.findMany({
    where: { promiseToPayDate: { gte: notOlderThan, lt: dueBefore } },
    select: { id: true, customerId_uuid: true },
  });
  if (!candidates.length) return [];
  const candidateIds = new Set(candidates.map((c) => c.id));
  const uuids = [...new Set(candidates.map((c) => c.customerId_uuid))];

  const promises = await prisma.contactAttempt.findMany({
    where: { customerId_uuid: { in: uuids }, promiseToPayDate: { not: null } },
    orderBy: { contactedAt: 'desc' },
    select: {
      id: true, customerId_uuid: true, contactedAt: true, promiseToPayDate: true, promiseToPayAmount: true, notes: true,
      officerId: true,
      officer: { select: { firstName: true, lastName: true } },
    },
  });
  const latest = new Map<string, (typeof promises)[number]>();
  for (const p of promises) if (!latest.has(p.customerId_uuid)) latest.set(p.customerId_uuid, p);
  const live = [...latest.values()].filter((p) => candidateIds.has(p.id));
  if (!live.length) return [];

  const liveUuids = live.map((p) => p.customerId_uuid);
  const since = new Date(Math.min(...live.map((p) => p.contactedAt.getTime())));
  const [payments, laterCalls, behind] = await Promise.all([
    prisma.paymentTransaction.findMany({
      where: { customerId_uuid: { in: liveUuids }, status: 'SUCCESS', OR: [{ paymentDate: { gte: since } }, { paymentDate: null, createdAt: { gte: since } }] },
      select: { customerId_uuid: true, amount: true, paymentDate: true, createdAt: true },
    }),
    prisma.contactAttempt.findMany({
      where: { customerId_uuid: { in: liveUuids }, contactedAt: { gt: since }, purpose: { not: 'VERIFICATION' } },
      orderBy: { contactedAt: 'asc' },
      select: { id: true, customerId_uuid: true, contactedAt: true, outcome: true, officer: { select: { firstName: true, lastName: true } } },
    }),
    buildCallRows({ customerId_uuid: { in: liveUuids } }, () => false),
  ]);
  const behindBy = new Map(behind.filter((r) => r.customer?.uuid).map((r) => [r.customer.uuid as string, r]));

  const out: BrokenPromise[] = [];
  for (const p of live) {
    const row = behindBy.get(p.customerId_uuid);
    if (!row || row.amountOverdue <= 0.005) continue; // caught up
    const paid = round2(
      payments
        .filter((x) => x.customerId_uuid === p.customerId_uuid && (x.paymentDate ?? x.createdAt) >= p.contactedAt)
        .reduce((s, x) => s + x.amount, 0),
    );
    const kept = p.promiseToPayAmount ? paid >= p.promiseToPayAmount - 0.005 : paid > 0.005;
    if (kept) continue;
    const after = laterCalls.filter((c) => c.customerId_uuid === p.customerId_uuid && c.id !== p.id && c.contactedAt > p.contactedAt);
    const last = after[after.length - 1];
    out.push({
      customerUuid: p.customerId_uuid,
      customerId: row.customer.id ?? null,
      name: row.customer.name,
      phone: row.customer.phone ?? null,
      promisedAt: p.contactedAt,
      promiseDate: p.promiseToPayDate!,
      promisedAmount: p.promiseToPayAmount,
      promisedTo: fullName(p.officer),
      promisedToId: p.officerId,
      promiseNotes: p.notes,
      daysLate: Math.round((today.getTime() - startOfDay(p.promiseToPayDate!).getTime()) / DAY_MS),
      paidSince: paid,
      amountOverdue: row.amountOverdue,
      daysOverdue: row.daysOverdue,
      callsSince: after.length,
      lastCallSince: last ? { outcome: last.outcome, at: last.contactedAt, by: fullName(last.officer) } : null,
    });
  }
  // Longest broken first.
  return out.sort((a, b) => a.promiseDate.getTime() - b.promiseDate.getTime() || b.amountOverdue - a.amountOverdue);
}

/** The line a caller sees on their list for a broken-promise follow-up. */
export function followUpReason(b: BrokenPromise): string {
  const when = b.promiseDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const amount = b.promisedAmount ? `GHS ${b.promisedAmount.toFixed(2)}` : 'to pay';
  const paid = b.paidSince > 0.005 ? `GHS ${b.paidSince.toFixed(2)} paid since` : 'nothing paid since';
  return `Broken promise: ${amount} by ${when} (to ${b.promisedTo}), ${paid} · GHS ${b.amountOverdue.toFixed(2)} overdue`;
}
