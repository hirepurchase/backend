import { Response } from 'express';
import { AuthenticatedRequest } from '../types';
import { createAuditLog } from '../services/auditService';
import { assignFollowUps, currentHolders, customerServiceOfficerIds, dayKey, daySummary, moveCalls, officerDayList, reshareDay, supervisorIds, supervisorRota, workingDayIfShared } from '../services/callAllocationService';
import { customerContacts } from '../services/customerContactsService';
import { brokenPromises, followUpReason } from '../services/brokenPromiseService';

/** GET /welcome-calls/allocations/today — how today's calls are shared, per officer. */
export async function getTodaysAllocations(_req: AuthenticatedRequest, res: Response) {
  try {
    res.json(await daySummary());
  } catch (err) {
    res.status(500).json({ error: (err as Error).message || 'Failed to load today’s calls' });
  }
}

/** POST /welcome-calls/allocations/reshare { officerIds } — share calls not yet made among those who are in. */
export async function reshareTodaysCalls(req: AuthenticatedRequest, res: Response) {
  const officerIds = Array.isArray(req.body?.officerIds) ? req.body.officerIds.map(String) : null;
  if (!officerIds?.length) return res.status(400).json({ error: 'Choose who is working today' });
  try {
    const result = await reshareDay(officerIds);
    await createAuditLog({
      userId: req.user!.id,
      action: 'RESHARE_CUSTOMER_SERVICE_CALLS',
      entity: 'CallAllocation',
      entityId: result.day ?? undefined,
      newValues: { officerIds, moved: result.moved },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
    res.json({ ...result, summary: await daySummary() });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message || 'Failed to reshare calls' });
  }
}

/** GET /welcome-calls/allocations/officer/:id — one caller's calls today, with what happened. */
export async function getOfficerDayCalls(req: AuthenticatedRequest, res: Response) {
  try {
    res.json(await officerDayList(String(req.params.id)));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message || 'Failed to load the calls' });
  }
}

/** POST /welcome-calls/allocations/move { fromOfficerId, toOfficerId, customerUuids? | count? } */
export async function moveTodaysCalls(req: AuthenticatedRequest, res: Response) {
  const body = req.body ?? {};
  const input = {
    fromOfficerId: String(body.fromOfficerId ?? ''),
    toOfficerId: String(body.toOfficerId ?? ''),
    customerUuids: Array.isArray(body.customerUuids) ? body.customerUuids.map(String).slice(0, 5000) : undefined,
    count: body.count === undefined || body.count === null || body.count === '' ? undefined : Number(body.count),
  };
  try {
    const result = await moveCalls(input);
    await createAuditLog({
      userId: req.user!.id,
      action: 'MOVE_CUSTOMER_SERVICE_CALLS',
      entity: 'CallAllocation',
      entityId: result.day ?? undefined,
      newValues: { fromOfficerId: input.fromOfficerId, toOfficerId: input.toOfficerId, asked: input.customerUuids?.length ?? input.count, moved: result.moved },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
    res.json({ day: result.day, moved: result.moved, summary: await daySummary() });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message || 'Failed to move the calls' });
  }
}

const graceOf = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 2;
};

/** GET /welcome-calls/broken-promises?graceDays=2 — promises not kept, for supervisors. */
export async function getBrokenPromises(req: AuthenticatedRequest, res: Response) {
  try {
    const graceDays = graceOf(req.query.graceDays);
    const list = await brokenPromises({ graceDays });
    const uuids = list.map((b) => b.customerUuid);
    const [holders, contacts, callers, sups, day] = await Promise.all([
      currentHolders(uuids), customerContacts(uuids), customerServiceOfficerIds(), supervisorIds(), workingDayIfShared(new Date()),
    ]);
    // The callers this supervisor looks after today (none for someone who is not on the rota).
    const rota = supervisorRota(day ?? dayKey(), callers, sups);
    const myCallerIds = callers.filter((c) => rota.get(c) === req.user!.id);
    res.json({
      graceDays,
      myCallerIds,
      promises: list.map((b) => ({ ...b, today: holders.get(b.customerUuid) ?? null, contacts: contacts.get(b.customerUuid) ?? null })),
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message || 'Failed to load broken promises' });
  }
}

/** POST /welcome-calls/broken-promises/assign { customerUuids, toOfficerId, graceDays } — send them back for a follow-up today. */
export async function assignBrokenPromiseFollowUps(req: AuthenticatedRequest, res: Response) {
  const body = req.body ?? {};
  const wanted: string[] = Array.isArray(body.customerUuids) ? body.customerUuids.map(String).slice(0, 2000) : [];
  const toOfficerId = String(body.toOfficerId ?? '');
  if (!wanted.length) return res.status(400).json({ error: 'Choose the customers to follow up' });
  try {
    // Only customers who are still on the broken-promise list, checked now.
    const list = await brokenPromises({ graceDays: graceOf(body.graceDays) });
    const byUuid = new Map(list.map((b) => [b.customerUuid, b]));
    const items = wanted.filter((u) => byUuid.has(u)).map((u) => ({ customerUuid: u, reason: followUpReason(byUuid.get(u)!) }));
    const notListed = wanted.filter((u) => !byUuid.has(u)).map((customerUuid) => ({ customerUuid, why: 'promise kept or no longer behind' }));
    if (!items.length) return res.status(400).json({ error: 'None of these customers still has a broken promise', skipped: notListed });
    const result = await assignFollowUps(items, toOfficerId);
    const skipped = [...notListed, ...result.skipped];
    await createAuditLog({
      userId: req.user!.id,
      action: 'ASSIGN_BROKEN_PROMISE_FOLLOW_UPS',
      entity: 'CallAllocation',
      entityId: result.day,
      newValues: { toOfficerId, assigned: result.assigned, customerUuids: items.map((i) => i.customerUuid), skipped },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });
    res.json({ day: result.day, assigned: result.assigned, skipped });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message || 'Failed to send the follow-ups' });
  }
}
