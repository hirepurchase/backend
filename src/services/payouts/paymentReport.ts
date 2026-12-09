/**
 * Commission payment report: for a closed month, who was paid, how much, when,
 * by whom and how (Paystack, Hubtel or marked paid by hand), with the gateway
 * reference for each payment, the fees, failed attempts and anyone still owed.
 *
 * It reads only what is recorded: payouts (frozen when the month closed),
 * commission transfers and their audit entries. Nothing is changed.
 */
import prisma from '../../config/database';
import { PayoutKind } from './commissionPayouts';

const db = prisma as any;
const round2 = (n: number) => Math.round(n * 100) / 100;
const IN_PROGRESS = ['QUEUED', 'SENDING', 'PENDING'];

/** Paystack does not report its transfer fee; it charges a flat fee per successful mobile money transfer. */
const PAYSTACK_TRANSFER_FEE = (() => {
  const n = Number(process.env.PAYSTACK_TRANSFER_FEE ?? 1);
  return Number.isFinite(n) && n >= 0 ? n : 1;
})();

export type PaymentLineStatus = 'PAID' | 'IN_PROGRESS' | 'FAILED' | 'NOT_PAID';
export type PaymentMethod = 'PAYSTACK' | 'HUBTEL' | 'MANUAL';

export interface PaymentLine {
  kind: PayoutKind;
  recipientId: string;
  name: string;
  amount: number;
  status: PaymentLineStatus;
  method: PaymentMethod | null;
  paidAt: string | null;
  paidBy: string | null;
  /** Wallet the money went to (or was last tried). */
  phone: string | null;
  network: string | null;
  registeredName: string | null;
  /** Gateway reference (e.g. Paystack TRF_..., Hubtel transaction id) or the note typed when marked paid by hand. */
  reference: string | null;
  fee: number | null;
  /** The fee is Paystack's usual flat fee, not one the gateway reported. */
  feeEstimated: boolean;
  /** Failed or reversed tries for this payout. */
  failedTries: number;
  /** Why the last try failed, when the payout is still not paid. */
  lastFailure: string | null;
}

export interface PaymentReportSection {
  kind: PayoutKind;
  label: string;
  /** NONE: the month was never closed for this scheme. */
  status: 'NONE' | 'CLOSED' | 'APPROVED';
  approvedAt: string | null;
  approvedBy: string | null;
  people: number;
  total: number;
  paid: number;
  paidCount: number;
  inProgress: number;
  notPaid: number;
  notPaidCount: number;
}

export interface PaymentReport {
  month: string;
  sections: PaymentReportSection[];
  lines: PaymentLine[];
  /** Payments that went through for a payout already marked paid (a possible double payment). */
  duplicates: Array<{ kind: PayoutKind; name: string; amount: number; gateway: string; reference: string | null; at: string }>;
  totals: {
    total: number;
    paid: number;
    paidCount: number;
    byMethod: Record<PaymentMethod, { count: number; amount: number }>;
    fees: number;
    feesEstimated: boolean;
    inProgress: number;
    notPaid: number;
    notPaidCount: number;
    failedTries: number;
    /** Everyone owed for the month is paid. */
    complete: boolean;
  };
  firstPaidAt: string | null;
  lastPaidAt: string | null;
  generatedAt: string;
}

const LABEL: Record<PayoutKind, string> = { AGENT_COMPLETION: 'Agent completion commission', CLUSTER_LEADER: 'Cluster leader pay' };
const MODELS: Record<PayoutKind, { period: string; payout: string; person: string }> = {
  AGENT_COMPLETION: { period: 'agentCompletionPayPeriod', payout: 'agentCompletionPayout', person: 'agentId' },
  CLUSTER_LEADER: { period: 'clusterScorecardPeriod', payout: 'clusterPayout', person: 'clusterAgentId' },
};

const fullName = (u: any) => (u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.replace(/\s+/g, ' ').trim() : '') || 'Unknown';
const parse = (s: string | null) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };

export async function paymentReport(month: string): Promise<PaymentReport> {
  const kinds: PayoutKind[] = ['AGENT_COMPLETION', 'CLUSTER_LEADER'];
  const periods: Record<string, any> = {};
  const payouts: Array<{ kind: PayoutKind; row: any }> = [];
  for (const kind of kinds) {
    const m = MODELS[kind];
    const period = await db[m.period].findUnique({ where: { month }, select: { id: true, status: true, approvedAt: true, approvedById: true } });
    periods[kind] = period;
    if (!period) continue;
    const rows = await db[m.payout].findMany({
      where: { periodId: period.id, total: { gt: 0 } },
      select: { id: true, [m.person]: true, total: true, status: true, paidAt: true, paidById: true, reference: true },
    });
    for (const row of rows) payouts.push({ kind, row: { ...row, personId: row[m.person] } });
  }

  const transfers = await db.commissionTransfer.findMany({
    where: { month },
    select: { id: true, kind: true, payoutId: true, recipientId: true, amount: true, gateway: true, phone: true, network: true, registeredName: true, reference: true, externalRef: true, status: true, failureReason: true, createdAt: true, completedAt: true },
    orderBy: { createdAt: 'asc' },
  });
  const byPayout = new Map<string, any[]>();
  for (const t of transfers) {
    const k = `${t.kind}:${t.payoutId}`;
    if (!byPayout.has(k)) byPayout.set(k, []);
    byPayout.get(k)!.push(t);
  }

  // Fees reported by the gateway (Hubtel does; Paystack does not).
  const successIds = transfers.filter((t: any) => t.status === 'SUCCESS').map((t: any) => t.id);
  const fees = new Map<string, number>();
  if (successIds.length) {
    const logs = await db.auditLog.findMany({ where: { action: 'COMMISSION_PAYOUT_SENT', entity: 'CommissionTransfer', entityId: { in: successIds } }, select: { entityId: true, newValues: true } });
    for (const l of logs) {
      const fee = Number(parse(l.newValues).fee);
      if (Number.isFinite(fee)) fees.set(l.entityId, fee);
    }
  }

  const dupLogs = await db.auditLog.findMany({ where: { action: 'COMMISSION_PAYOUT_DUPLICATE' }, select: { newValues: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
  const dupVals = dupLogs.map((l: any) => ({ v: parse(l.newValues), at: l.createdAt })).filter((d: any) => d.v.month === month);

  const userIds = new Set<string>();
  payouts.forEach((p) => { userIds.add(p.row.personId); if (p.row.paidById) userIds.add(p.row.paidById); });
  kinds.forEach((k) => { if (periods[k]?.approvedById) userIds.add(periods[k].approvedById); });
  dupVals.forEach((d: any) => { if (d.v.recipientId) userIds.add(d.v.recipientId); });
  const users = await db.adminUser.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, firstName: true, lastName: true } });
  const nameOf = new Map<string, string>(users.map((u: any) => [u.id, fullName(u)]));

  const lines: PaymentLine[] = payouts.map(({ kind, row }) => {
    const tries = byPayout.get(`${kind}:${row.id}`) ?? [];
    const success = [...tries].reverse().find((t) => t.status === 'SUCCESS');
    const moving = tries.find((t) => IN_PROGRESS.includes(t.status));
    const failedTries = tries.filter((t) => t.status === 'FAILED' || t.status === 'REVERSED');
    const lastTry = tries[tries.length - 1];
    const paid = row.status === 'PAID';
    let status: PaymentLineStatus;
    if (paid) status = 'PAID';
    else if (moving) status = 'IN_PROGRESS';
    else if (failedTries.length) status = 'FAILED';
    else status = 'NOT_PAID';
    const method: PaymentMethod | null = paid ? (success ? (success.gateway as PaymentMethod) : 'MANUAL') : null;
    const via = paid ? success : (moving ?? lastTry);
    let fee: number | null = null;
    let feeEstimated = false;
    if (paid && success) {
      if (fees.has(success.id)) fee = fees.get(success.id)!;
      else if (success.gateway === 'PAYSTACK') { fee = PAYSTACK_TRANSFER_FEE; feeEstimated = true; }
    }
    return {
      kind,
      recipientId: row.personId,
      name: nameOf.get(row.personId) ?? 'Unknown',
      amount: round2(row.total),
      status,
      method,
      paidAt: paid ? (row.paidAt ? new Date(row.paidAt).toISOString() : null) : null,
      paidBy: paid && row.paidById ? nameOf.get(row.paidById) ?? null : null,
      phone: via?.phone ?? null,
      network: via?.network ?? null,
      registeredName: via?.registeredName ?? null,
      reference: paid ? (success ? success.externalRef ?? success.reference : row.reference ?? null) : null,
      fee: fee === null ? null : round2(fee),
      feeEstimated,
      failedTries: failedTries.length,
      lastFailure: !paid && !moving && lastTry && (lastTry.status === 'FAILED' || lastTry.status === 'REVERSED') ? lastTry.failureReason ?? (lastTry.status === 'REVERSED' ? 'Reversed by the gateway' : 'Failed') : null,
    };
  });
  const ORDER: Record<PaymentLineStatus, number> = { FAILED: 0, IN_PROGRESS: 1, NOT_PAID: 2, PAID: 3 };
  lines.sort((a, b) => a.kind.localeCompare(b.kind) || ORDER[a.status] - ORDER[b.status] || b.amount - a.amount || a.name.localeCompare(b.name));

  const sum = (xs: PaymentLine[]) => round2(xs.reduce((s, x) => s + x.amount, 0));
  const sections: PaymentReportSection[] = kinds.map((kind) => {
    const own = lines.filter((l) => l.kind === kind);
    const p = periods[kind];
    const paid = own.filter((l) => l.status === 'PAID');
    const notPaid = own.filter((l) => l.status === 'FAILED' || l.status === 'NOT_PAID');
    return {
      kind,
      label: LABEL[kind],
      status: p ? (p.status === 'APPROVED' ? 'APPROVED' : 'CLOSED') : 'NONE',
      approvedAt: p?.approvedAt ? new Date(p.approvedAt).toISOString() : null,
      approvedBy: p?.approvedById ? nameOf.get(p.approvedById) ?? null : null,
      people: own.length,
      total: sum(own),
      paid: sum(paid),
      paidCount: paid.length,
      inProgress: sum(own.filter((l) => l.status === 'IN_PROGRESS')),
      notPaid: sum(notPaid),
      notPaidCount: notPaid.length,
    };
  });

  const paidLines = lines.filter((l) => l.status === 'PAID');
  const byMethod = { PAYSTACK: { count: 0, amount: 0 }, HUBTEL: { count: 0, amount: 0 }, MANUAL: { count: 0, amount: 0 } } as Record<PaymentMethod, { count: number; amount: number }>;
  for (const l of paidLines) { byMethod[l.method!].count += 1; byMethod[l.method!].amount = round2(byMethod[l.method!].amount + l.amount); }
  const paidTimes = paidLines.map((l) => l.paidAt).filter(Boolean).sort() as string[];
  const total = round2(sections.reduce((s, x) => s + x.total, 0));
  const notPaidCount = sections.reduce((s, x) => s + x.notPaidCount, 0);
  const inProgress = round2(sections.reduce((s, x) => s + x.inProgress, 0));

  return {
    month,
    sections,
    lines,
    duplicates: dupVals.map((d: any) => ({
      kind: d.v.kind, name: nameOf.get(d.v.recipientId) ?? 'Unknown', amount: round2(Number(d.v.amount) || 0), gateway: d.v.gateway, reference: d.v.externalRef ?? d.v.reference ?? null, at: new Date(d.at).toISOString(),
    })),
    totals: {
      total,
      paid: round2(sections.reduce((s, x) => s + x.paid, 0)),
      paidCount: paidLines.length,
      byMethod,
      fees: round2(paidLines.reduce((s, l) => s + (l.fee ?? 0), 0)),
      feesEstimated: paidLines.some((l) => l.feeEstimated),
      inProgress,
      notPaid: round2(sections.reduce((s, x) => s + x.notPaid, 0)),
      notPaidCount,
      failedTries: lines.reduce((s, l) => s + l.failedTries, 0),
      complete: lines.length > 0 && notPaidCount === 0 && inProgress === 0,
    },
    firstPaidAt: paidTimes[0] ?? null,
    lastPaidAt: paidTimes[paidTimes.length - 1] ?? null,
    generatedAt: new Date().toISOString(),
  };
}
