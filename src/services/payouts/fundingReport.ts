/**
 * Commission funding report: for a month, how much agent completion commission
 * and cluster leader pay is owed, how much is already paid, and how much must
 * be in the payout account (Paystack or Hubtel) before "Send payments".
 *
 * Works for any month: an open month shows the figures so far (they can still
 * move until the month is closed), a closed or approved month shows the frozen
 * figures. Earlier approved months that are not fully paid are listed too, as
 * that money comes out of the same account.
 */
import prisma from '../../config/database';
import * as completionPay from '../agentCompletionPayService';
import * as scorecard from '../clusterScorecard/periods';
import * as paystack from '../gateways/paystack';
import { PayoutGateway, PayoutKind, getPayoutGateway } from './commissionPayouts';

const db = prisma as any;
const round2 = (n: number) => Math.round(n * 100) / 100;
const IN_PROGRESS = ['QUEUED', 'SENDING', 'PENDING'];

export type FundingStage = 'BEFORE_START' | 'OPEN' | 'CLOSED' | 'APPROVED';
export type LineState = 'PAID' | 'IN_PROGRESS' | 'READY' | 'NO_NUMBER' | 'NOT_APPROVED';

export interface FundingLine {
  kind: PayoutKind;
  recipientId: string;
  name: string;
  role: string;
  amount: number;
  state: LineState;
  payoutNumber: string | null;
  network: string | null;
  nameCheck: string | null;
}

export interface FundingSection {
  kind: PayoutKind;
  label: string;
  stage: FundingStage;
  people: number;
  total: number;
  paid: number;
  inProgress: number;
  /** Owed and not yet paid or on its way. */
  toPay: number;
  /** Part of toPay owed to people with no payout number (cannot be sent yet). */
  noNumber: number;
  noNumberPeople: number;
}

export interface FundingReport {
  month: string;
  gateway: PayoutGateway;
  /** Paystack GHS balance; null for Hubtel (no balance API) or when unavailable. */
  balance: number | null;
  sections: FundingSection[];
  lines: FundingLine[];
  /** Approved months before this one with money still owed. */
  earlier: Array<{ kind: PayoutKind; label: string; month: string; people: number; amount: number }>;
  totals: {
    total: number;
    paid: number;
    inProgress: number;
    toPay: number;
    noNumber: number;
    earlier: number;
    /** This month's toPay plus earlier approved months still owed. */
    needed: number;
    /** needed less the balance, never below zero; null when the balance is unknown. */
    topUp: number | null;
  };
  generatedAt: string;
}

const LABEL: Record<PayoutKind, string> = { AGENT_COMPLETION: 'Agent completion commission', CLUSTER_LEADER: 'Cluster leader pay' };

function stageOf(status: 'PREVIEW' | 'CLOSED' | 'APPROVED', before: boolean): FundingStage {
  if (before) return 'BEFORE_START';
  return status === 'PREVIEW' ? 'OPEN' : status;
}

export async function fundingReport(month: string): Promise<FundingReport> {
  const [agentView, leaderView, gateway] = await Promise.all([
    completionPay.getMonth(month),
    scorecard.getMonth(month),
    getPayoutGateway(),
  ]);
  const transfers = await db.commissionTransfer.findMany({
    where: { month, status: { in: IN_PROGRESS } },
    select: { kind: true, recipientId: true, amount: true },
  });
  const moving = new Set(transfers.map((t: any) => `${t.kind}:${t.recipientId}`));

  const raw: Array<{ kind: PayoutKind; stage: FundingStage; id: string; name: string; role: string; amount: number; paid: boolean; payout: any }> = [];
  const agentStage = stageOf(agentView.status, agentView.beforeStart);
  for (const a of agentView.agents) {
    if (!(a.total > 0)) continue;
    raw.push({ kind: 'AGENT_COMPLETION', stage: agentStage, id: a.agentId, name: a.name, role: a.role, amount: a.total, paid: a.status === 'PAID', payout: a.payout });
  }
  const leaderStage = stageOf(leaderView.status, leaderView.beforeEffective);
  for (const l of leaderView.leaders) {
    if (!(l.total > 0)) continue;
    raw.push({ kind: 'CLUSTER_LEADER', stage: leaderStage, id: l.leaderId, name: l.name, role: 'CLUSTER_LEADER', amount: l.total, paid: l.status === 'PAID', payout: l.payout });
  }

  const lines: FundingLine[] = raw.map((r) => {
    let state: LineState;
    if (r.paid) state = 'PAID';
    else if (moving.has(`${r.kind}:${r.id}`)) state = 'IN_PROGRESS';
    else if (!r.payout?.number) state = 'NO_NUMBER';
    else if (r.stage !== 'APPROVED') state = 'NOT_APPROVED';
    else state = 'READY';
    return {
      kind: r.kind, recipientId: r.id, name: r.name, role: r.role, amount: round2(r.amount), state,
      payoutNumber: r.payout?.number ?? null, network: r.payout?.network ?? null, nameCheck: r.payout?.check ?? null,
    };
  });
  lines.sort((a, b) => a.kind.localeCompare(b.kind) || b.amount - a.amount || a.name.localeCompare(b.name));

  const sum = (xs: FundingLine[]) => round2(xs.reduce((s, x) => s + x.amount, 0));
  const sections: FundingSection[] = (['AGENT_COMPLETION', 'CLUSTER_LEADER'] as PayoutKind[]).map((kind) => {
    const own = lines.filter((l) => l.kind === kind);
    const unpaid = own.filter((l) => l.state !== 'PAID' && l.state !== 'IN_PROGRESS');
    const noNum = own.filter((l) => l.state === 'NO_NUMBER');
    return {
      kind,
      label: LABEL[kind],
      stage: kind === 'AGENT_COMPLETION' ? agentStage : leaderStage,
      people: own.length,
      total: sum(own),
      paid: sum(own.filter((l) => l.state === 'PAID')),
      inProgress: sum(own.filter((l) => l.state === 'IN_PROGRESS')),
      toPay: sum(unpaid),
      noNumber: sum(noNum),
      noNumberPeople: noNum.length,
    };
  });

  // Earlier approved months still owed: same account, so counted in what is needed.
  const earlier: FundingReport['earlier'] = [];
  for (const [kind, periodModel, payoutModel] of [
    ['AGENT_COMPLETION', 'agentCompletionPayPeriod', 'agentCompletionPayout'],
    ['CLUSTER_LEADER', 'clusterScorecardPeriod', 'clusterPayout'],
  ] as const) {
    const periods = await db[periodModel].findMany({ where: { status: 'APPROVED', month: { lt: month } }, select: { id: true, month: true }, orderBy: { month: 'asc' } });
    for (const p of periods) {
      const owed = await db[payoutModel].findMany({ where: { periodId: p.id, status: { not: 'PAID' }, total: { gt: 0 } }, select: { id: true, total: true } });
      if (!owed.length) continue;
      // Payments already on their way have left (or are leaving) the account: not needed again.
      const moving = new Set((await db.commissionTransfer.findMany({
        where: { kind, payoutId: { in: owed.map((o: any) => o.id) }, status: { in: IN_PROGRESS } },
        select: { payoutId: true },
      })).map((t: any) => t.payoutId));
      const still = owed.filter((o: any) => !moving.has(o.id));
      if (still.length) earlier.push({ kind, label: LABEL[kind], month: p.month, people: still.length, amount: round2(still.reduce((s: number, o: any) => s + o.total, 0)) });
    }
  }

  let balance: number | null = null;
  if (gateway === 'PAYSTACK' && paystack.isPaystackConfigured()) {
    try { balance = await paystack.getGhsBalance(); } catch (err) { console.warn('Funding report: Paystack balance unavailable', (err as Error)?.message || err); }
  }

  const toPay = round2(sections.reduce((s, x) => s + x.toPay, 0));
  const earlierTotal = round2(earlier.reduce((s, e) => s + e.amount, 0));
  const needed = round2(toPay + earlierTotal);
  return {
    month,
    gateway,
    balance,
    sections,
    lines,
    earlier,
    totals: {
      total: round2(sections.reduce((s, x) => s + x.total, 0)),
      paid: round2(sections.reduce((s, x) => s + x.paid, 0)),
      inProgress: round2(sections.reduce((s, x) => s + x.inProgress, 0)),
      toPay,
      noNumber: round2(sections.reduce((s, x) => s + x.noNumber, 0)),
      earlier: earlierTotal,
      needed,
      topUp: balance === null ? null : round2(Math.max(0, needed - balance)),
    },
    generatedAt: new Date().toISOString(),
  };
}
