import { Response } from 'express';
import prisma from '../config/database';
import { AuthenticatedRequest, AdminUserPayload } from '../types';
import { myProgress } from '../services/agentCompletionPayService';

const db = prisma as any;
const round2 = (n: number) => Math.round(n * 100) / 100;
const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/**
 * GET /earnings/mine — everything the signed-in agent or cluster leader earns,
 * in one place: commission kept at each sale, the monthly completion
 * commission, leader pay (for leaders), what has been paid and what is on its
 * way, and whether their payout number is set.
 */
export async function getMyEarnings(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const me = req.user as AdminUserPayload;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);

    const [user, ledger, allTime, owed, recent] = await Promise.all([
      db.adminUser.findUnique({ where: { id: me.id }, select: { payoutMomoNumber: true, payoutMomoNetwork: true, payoutMomoName: true, payoutMomoCheck: true } }),
      db.agentDepositLedger.findMany({ where: { agentId: me.id, status: { not: 'CANCELLED' }, createdAt: { gte: yearStart < sixMonthsAgo ? yearStart : sixMonthsAgo } }, select: { createdAt: true, commissionAmount: true } }),
      db.agentDepositLedger.aggregate({ where: { agentId: me.id, status: { not: 'CANCELLED' } }, _count: { _all: true }, _sum: { commissionAmount: true } }),
      db.agentDepositLedger.aggregate({ where: { agentId: me.id, status: 'PENDING', outstandingBalance: { gt: 0 } }, _count: { _all: true }, _sum: { outstandingBalance: true } }),
      db.commissionTransfer.findMany({ where: { recipientId: me.id, status: { in: ['QUEUED', 'SENDING', 'PENDING'] } }, select: { amount: true, kind: true, payoutId: true } }),
    ]);

    const sum = (rows: any[]) => round2(rows.reduce((s, r) => s + (r.commissionAmount || 0), 0));
    const thisMonthRows = ledger.filter((r: any) => r.createdAt >= monthStart);
    const thisYearRows = ledger.filter((r: any) => r.createdAt >= yearStart);
    const months: Array<{ month: string; sales: number; saleCommission: number; completionPaid: number; leaderPaid: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const m = monthKey(new Date(now.getFullYear(), now.getMonth() - i, 1));
      const rows = ledger.filter((r: any) => monthKey(r.createdAt) === m);
      months.push({ month: m, sales: rows.length, saleCommission: sum(rows), completionPaid: 0, leaderPaid: 0 });
    }

    // Monthly pay, by the month it was earned for.
    const completionRows = await db.agentCompletionPayout.findMany({ where: { agentId: me.id, total: { gt: 0 } }, select: { id: true, periodId: true, total: true, count: true, carriedOver: true, status: true, paidAt: true, reference: true } });
    const leaderRows = me.role === 'CLUSTER_AGENT'
      ? await db.clusterPayout.findMany({ where: { clusterAgentId: me.id, total: { gt: 0 } }, select: { id: true, periodId: true, total: true, status: true, paidAt: true, reference: true } })
      : [];
    const [cPeriods, lPeriods] = await Promise.all([
      db.agentCompletionPayPeriod.findMany({ where: { id: { in: completionRows.map((r: any) => r.periodId) } }, select: { id: true, month: true, status: true } }),
      db.clusterScorecardPeriod.findMany({ where: { id: { in: leaderRows.map((r: any) => r.periodId) } }, select: { id: true, month: true, status: true } }),
    ]);
    const cBy = new Map(cPeriods.map((p: any) => [p.id, p]));
    const lBy = new Map(lPeriods.map((p: any) => [p.id, p]));
    const payouts = [
      ...completionRows.map((r: any) => ({ id: r.id, kind: 'COMPLETION' as const, month: (cBy.get(r.periodId) as any)?.month, approved: (cBy.get(r.periodId) as any)?.status === 'APPROVED', amount: r.total, count: r.count, carriedOver: r.carriedOver ?? 0, status: r.status, paidAt: r.paidAt, reference: r.reference })),
      ...leaderRows.map((r: any) => ({ id: r.id, kind: 'LEADER' as const, month: (lBy.get(r.periodId) as any)?.month, approved: (lBy.get(r.periodId) as any)?.status === 'APPROVED', amount: r.total, count: null, carriedOver: 0, status: r.status, paidAt: r.paidAt, reference: r.reference })),
    ].filter((p) => p.month).sort((a, b) => b.month.localeCompare(a.month));
    for (const p of payouts) {
      const row = months.find((m) => m.month === p.month);
      if (row && p.status === 'PAID') {
        if (p.kind === 'COMPLETION') row.completionPaid = round2(row.completionPaid + p.amount);
        else row.leaderPaid = round2(row.leaderPaid + p.amount);
      }
    }
    const paidThisYear = round2(payouts.filter((p) => p.status === 'PAID' && p.paidAt && new Date(p.paidAt) >= yearStart).reduce((s, p) => s + p.amount, 0));
    const waitingApproval = round2(payouts.filter((p) => p.status !== 'PAID' && !p.approved).reduce((s, p) => s + p.amount, 0));
    // Approved and not yet sent; anything already on its way is counted in onTheWay instead.
    const moving = new Set(recent.map((t: any) => `${t.kind === 'AGENT_COMPLETION' ? 'COMPLETION' : 'LEADER'}:${t.payoutId}`));
    const approvedUnpaid = round2(payouts.filter((p) => p.status !== 'PAID' && p.approved && !moving.has(`${p.kind}:${p.id}`)).reduce((s, p) => s + p.amount, 0));

    // Leader pay so far this month (live, not yet owed).
    let leaderThisMonth: { month: string; total: number; lines: Array<{ label: string; count: number; payout: number }> } | null = null;
    if (me.role === 'CLUSTER_AGENT') {
      try {
        const { getMonth } = await import('../services/clusterScorecard/periods');
        const { INDICATOR_BY_KEY } = await import('../services/clusterScorecard/definitions');
        const m = monthKey(now);
        const view = await getMonth(m, [me.id]);
        const card = view.leaders.find((l) => l.leaderId === me.id);
        if (card) {
          leaderThisMonth = {
            month: m,
            total: card.total,
            lines: card.lines.filter((l) => l.payout !== 0).map((l) => ({ label: INDICATOR_BY_KEY.get(l.key)?.label ?? l.key, count: l.count, payout: l.payout })),
          };
        }
      } catch (err) {
        console.warn('Earnings: leader preview unavailable', (err as Error)?.message || err);
      }
    }

    res.json({
      role: me.role,
      payoutAccount: user?.payoutMomoNumber ? { number: user.payoutMomoNumber, network: user.payoutMomoNetwork, registeredName: user.payoutMomoName, check: user.payoutMomoCheck } : null,
      sale: {
        thisMonth: { count: thisMonthRows.length, amount: sum(thisMonthRows) },
        thisYear: { count: thisYearRows.length, amount: sum(thisYearRows) },
        allTime: { count: allTime._count._all, amount: round2(allTime._sum.commissionAmount ?? 0) },
        depositsToPayIn: { count: owed._count._all, amount: round2(owed._sum.outstandingBalance ?? 0) },
      },
      completion: await myProgress(me.id),
      leaderThisMonth,
      payouts: payouts.slice(0, 24),
      totals: {
        paidThisYear,
        onTheWay: round2(recent.reduce((s: number, r: any) => s + r.amount, 0)),
        approvedUnpaid,
        waitingApproval,
      },
      months,
    });
  } catch (error) {
    console.error('Earnings error:', error);
    res.status(500).json({ error: 'Failed to load your earnings' });
  }
}

const STAGE_LABEL: Record<string, string> = {
  NOT_STARTED: 'Not part of the scheme yet',
  OPEN: 'Month still running — figures can change',
  NOT_CLOSED: 'Month ended — waiting to be closed',
  AWAITING_APPROVAL: 'Closed — waiting for approval',
  APPROVED: 'Approved — payment on its way',
  PAID: 'Paid',
  NOTHING: 'Nothing earned this month',
};

/**
 * GET /earnings/mine/month/:month — one month in detail for the signed-in
 * agent or cluster leader: each sale and the commission kept, the completion
 * commission with every customer it covers, leader pay by measure (leaders),
 * and for each whether it has been paid, when, and the reference.
 */
export async function getMyEarningsMonth(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const me = req.user as AdminUserPayload;
    const month = String(req.params.month || '');
    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) {
      res.status(400).json({ error: 'Month must be YYYY-MM' });
      return;
    }
    const now = new Date();
    const thisMonth = monthKey(now);
    if (month > thisMonth) {
      res.status(400).json({ error: 'That month has not started yet' });
      return;
    }
    const from = new Date(Number(m[1]), Number(m[2]) - 1, 1);
    const to = new Date(Number(m[1]), Number(m[2]), 1);
    const ended = now >= to;

    // ── Sales: commission kept at each sale approved this month.
    const ledger = await db.agentDepositLedger.findMany({
      where: { agentId: me.id, status: { not: 'CANCELLED' }, createdAt: { gte: from, lt: to } },
      orderBy: { createdAt: 'asc' },
      select: { contractId: true, contractNumber: true, customerName: true, createdAt: true, depositAmount: true, commissionAmount: true, amountDueCompany: true, amountPaid: true, outstandingBalance: true, status: true },
    });
    const sales = ledger.map((l: any) => ({
      contractId: l.contractId,
      contractNumber: l.contractNumber,
      customerName: l.customerName,
      date: l.createdAt,
      deposit: l.depositAmount,
      commissionKept: l.commissionAmount,
      dueToCompany: l.amountDueCompany,
      paidIn: l.amountPaid,
      stillToPayIn: l.outstandingBalance,
      depositStatus: l.status === 'PAID' ? 'PAID_IN' : 'NOT_PAID_IN',
    }));

    // Payments through the system for this month, latest first.
    const transfers = await db.commissionTransfer.findMany({
      where: { recipientId: me.id, month },
      orderBy: { createdAt: 'desc' },
      select: { kind: true, status: true, failureReason: true, createdAt: true, completedAt: true, gateway: true },
    });
    const transferFor = (kind: string) => {
      const t = transfers.find((x: any) => x.kind === kind);
      return t ? { status: t.status, gateway: t.gateway, failureReason: t.failureReason, at: t.completedAt ?? t.createdAt } : null;
    };

    // ── Completion commission.
    const acp = await import('../services/agentCompletionPayService');
    const cView = await acp.getMonth(month, { agentIds: [me.id] });
    const cLine = cView.agents.find((a) => a.agentId === me.id) ?? null;
    const coveredIds = (cLine?.contracts ?? []).map((c) => c.id);
    const names = coveredIds.length
      ? await db.hirePurchaseContract.findMany({ where: { id: { in: coveredIds } }, select: { id: true, customer: { select: { firstName: true, lastName: true } } } })
      : [];
    const nameById = new Map(names.map((n: any) => [n.id, `${n.customer.firstName} ${n.customer.lastName}`.trim()]));
    const stageOf = (periodStatus: string, lineStatus: string | undefined, total: number, beforeStart: boolean) => {
      if (beforeStart) return 'NOT_STARTED';
      if (periodStatus === 'PREVIEW') return total > 0 ? (ended ? 'NOT_CLOSED' : 'OPEN') : (ended ? 'NOTHING' : 'OPEN');
      if (total <= 0) return 'NOTHING';
      if (lineStatus === 'PAID') return 'PAID';
      return periodStatus === 'APPROVED' ? 'APPROVED' : 'AWAITING_APPROVAL';
    };
    const cTotal = cLine?.total ?? 0;
    const cStage = stageOf(cView.status, cLine?.status, cTotal, cView.beforeStart);
    const completion = {
      stage: cStage,
      stageLabel: STAGE_LABEL[cStage],
      settings: { amountPerCompletion: cView.settings.amountPerCompletion, threshold: cView.settings.threshold, maxPerMonth: cView.settings.maxPerMonth ?? null },
      completedToDate: cLine?.completedToDate ?? 0,
      completedThisMonth: cLine?.completedThisMonth ?? 0,
      qualified: cLine?.qualified ?? false,
      toGo: cLine?.toGo ?? cView.settings.threshold,
      count: cLine?.count ?? 0,
      carriedOver: cLine?.carriedOver ?? 0,
      rate: cLine?.rate ?? cView.settings.amountPerCompletion,
      total: cTotal,
      paidAt: cLine?.paidAt ?? null,
      reference: cLine?.reference ?? null,
      transfer: transferFor('AGENT_COMPLETION'),
      customers: (cLine?.contracts ?? []).map((c) => ({ contractId: c.id, contractNumber: c.contractNumber, customerName: nameById.get(c.id) ?? null, completedAt: c.completedAt })),
    };

    // ── Cluster leader pay (leaders only).
    let leader: any = null;
    if (me.role === 'CLUSTER_AGENT') {
      const { getMonth } = await import('../services/clusterScorecard/periods');
      const { INDICATOR_BY_KEY } = await import('../services/clusterScorecard/definitions');
      const lView = await getMonth(month, [me.id]);
      const card = lView.leaders.find((l) => l.leaderId === me.id) ?? null;
      const lTotal = card?.total ?? 0;
      const lStage = stageOf(lView.status, card?.status, lTotal, !!lView.beforeEffective);
      leader = {
        stage: lStage,
        stageLabel: lView.beforeEffective ? 'Before leader pay started — not paid' : STAGE_LABEL[lStage],
        agentCount: card?.agentCount ?? 0,
        base: card?.base ?? 0,
        deductions: card?.deductions ?? 0,
        total: lTotal,
        paidAt: card?.paidAt ?? null,
        reference: card?.reference ?? null,
        transfer: transferFor('CLUSTER_LEADER'),
        // Only what earned (or deducted) money; nothing before leader pay started.
        lines: (lView.beforeEffective ? [] : card?.lines ?? [])
          .filter((l) => l.payout !== 0)
          .map((l) => ({ label: INDICATOR_BY_KEY.get(l.key)?.label ?? l.key, count: l.count, explanation: l.explanation, payout: l.payout })),
      };
    }

    const saleCommission = round2(sales.reduce((s: number, x: any) => s + x.commissionKept, 0));
    const monthly = [completion, ...(leader ? [leader] : [])];
    res.json({
      month,
      ended,
      sales,
      completion,
      leader,
      totals: {
        saleCommission,
        stillToPayIn: round2(sales.reduce((s: number, x: any) => s + x.stillToPayIn, 0)),
        monthlyEarned: round2(monthly.reduce((s, x) => s + (x.stage === 'NOT_STARTED' ? 0 : x.total), 0)),
        monthlyPaid: round2(monthly.reduce((s, x) => s + (x.stage === 'PAID' ? x.total : 0), 0)),
      },
    });
  } catch (error) {
    console.error('Earnings month error:', error);
    res.status(500).json({ error: 'Failed to load that month' });
  }
}
