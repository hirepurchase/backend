import * as crypto from 'crypto';
import cron from 'node-cron';
import prisma from '../config/database';
import { CUSTOMER_SERVICE_ROLE } from '../constants/roles';
import { PERMISSIONS } from '../constants/permissions';
import { buildCallRows } from './callQueueService';
import { enqueueSingletonJob } from './backgroundJobService';
import { BROKEN_PROMISE_GRACE_DAYS, brokenPromises, followUpReason } from './brokenPromiseService';
import { customerContacts } from './customerContactsService';

/**
 * Each morning's recovery and reminder calls, shared among customer service.
 *
 * At 08:20 — after overdue marking (08:00), unlock expiry (08:05) and
 * penalties (08:15) — everyone who needs a call today is listed once:
 *
 *   RECOVERY   behind on an active contract, or a phone in the wrong lock state
 *   PROMISE    promised to pay today            ┐ back to the officer who
 *   FOLLOW_UP  a follow-up was set for today    ┘ arranged it, if still here
 *   BROKEN_PROMISE  promised at least 2 days ago, not kept, still behind:
 *                   a follow-up, dealt at random like a recovery
 *   REMINDER   a weekly or monthly instalment due today or tomorrow
 *
 * Promises and follow-ups go to whoever arranged them, so the customer hears
 * from the same person. Everyone else is shuffled and dealt so every active
 * customer service account ends up with the same number of calls. Each list
 * keeps the order the calls matter in. A day is shared once; running again
 * changes nothing. An administrator can reshare the calls not yet made among
 * the officers who are in, for absences.
 */

export type AllocationKind = 'RECOVERY' | 'REMINDER' | 'PROMISE' | 'FOLLOW_UP' | 'BROKEN_PROMISE';

/** When the morning share runs; before this, the previous share is still the working list. */
export const SHARE_HOUR = 8;
export const SHARE_MINUTE = 20;
const DAY_MS = 86_400_000;

export function dayKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startOfDay(d: Date): Date {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  return s;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Who the calls are shared among: active customer service accounts, and
 * anyone given the recovery-calls duty on their own (whatever their role).
 */
export async function customerServiceOfficerIds(): Promise<string[]> {
  const granted = await prisma.adminUserPermission
    .findMany({ where: { permission: PERMISSIONS.MAKE_RECOVERY_CALLS }, select: { adminUserId: true } })
    .catch(() => [] as Array<{ adminUserId: string }>);
  const rows = await prisma.adminUser.findMany({
    where: { isActive: true, OR: [{ role: { name: CUSTOMER_SERVICE_ROLE } }, { id: { in: granted.map((g) => g.adminUserId) } }] },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => r.id);
}

interface Candidate {
  customerUuid: string;
  kind: AllocationKind;
  reason: string | null;
  /** Set for promises and follow-ups: who arranged them. */
  pinnedTo?: string;
}

/** Everyone who needs a call today, in the order the calls matter. */
export async function callCandidates(now = new Date(), officers: Set<string> = new Set()): Promise<Candidate[]> {
  const today = startOfDay(now);
  const tomorrowEnd = new Date(today.getTime() + 2 * DAY_MS);

  const recoveryRows = await buildCallRows({}, () => true);
  const recoveries: Candidate[] = recoveryRows
    .filter((r) => r.customer.uuid)
    .map((r) => ({
      customerUuid: r.customer.uuid,
      kind: 'RECOVERY' as const,
      reason: r.urgentReason ?? (r.daysOverdue ? `${r.daysOverdue} day${r.daysOverdue === 1 ? '' : 's'} overdue · GHS ${round2(r.amountOverdue).toFixed(2)}` : null),
      urgent: r.isUrgent,
    }));

  // Promises to pay today and follow-ups set for today — the latest call per customer decides.
  const arranged = await prisma.contactAttempt.findMany({
    where: {
      OR: [
        { promiseToPayDate: { gte: today, lt: new Date(today.getTime() + DAY_MS) } },
        { nextFollowUpAt: { gte: today, lt: new Date(today.getTime() + DAY_MS) } },
      ],
    },
    orderBy: { contactedAt: 'desc' },
    select: { customerId_uuid: true, officerId: true, promiseToPayDate: true, promiseToPayAmount: true },
  });
  const pinned = new Map<string, Candidate>();
  for (const a of arranged) {
    if (pinned.has(a.customerId_uuid)) continue;
    const isPromise = !!a.promiseToPayDate && a.promiseToPayDate >= today && a.promiseToPayDate < new Date(today.getTime() + DAY_MS);
    pinned.set(a.customerId_uuid, {
      customerUuid: a.customerId_uuid,
      kind: isPromise ? 'PROMISE' : 'FOLLOW_UP',
      reason: isPromise
        ? `Promised to pay today${a.promiseToPayAmount ? ` · GHS ${round2(a.promiseToPayAmount).toFixed(2)}` : ''}`
        : 'Follow-up set for today',
      pinnedTo: officers.has(a.officerId) ? a.officerId : undefined,
    });
  }

  // Promises not kept: a follow-up call, ahead of the other recoveries.
  const broken = await brokenPromises({ graceDays: BROKEN_PROMISE_GRACE_DAYS }, now).catch((err) => {
    console.error('[call-share] broken promises skipped:', (err as Error).message);
    return [];
  });

  // Reminders: weekly and monthly payers with an instalment due today or tomorrow.
  const dueSoon = await prisma.installmentSchedule.findMany({
    where: {
      status: { in: ['PENDING', 'PARTIAL'] },
      dueDate: { gte: today, lt: tomorrowEnd },
      contract: { status: 'ACTIVE', paymentFrequency: { in: ['WEEKLY', 'MONTHLY'] } },
    },
    orderBy: { dueDate: 'asc' },
    select: { dueDate: true, amount: true, paidAmount: true, contract: { select: { customerId_uuid: true } } },
  });

  // Order: urgent recoveries, then promises and follow-ups, then other
  // recoveries (longest overdue first), then reminders. Each customer once.
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const push = (c: Candidate) => {
    if (seen.has(c.customerUuid)) return;
    seen.add(c.customerUuid);
    out.push(c);
  };
  for (const r of recoveries) if ((r as any).urgent && !pinned.has(r.customerUuid)) push(r);
  for (const p of pinned.values()) push(p);
  for (const b of broken) push({ customerUuid: b.customerUuid, kind: 'BROKEN_PROMISE', reason: followUpReason(b) });
  for (const r of recoveries) push(r);
  for (const d of dueSoon) {
    const isToday = d.dueDate < new Date(today.getTime() + DAY_MS);
    push({
      customerUuid: d.contract.customerId_uuid,
      kind: 'REMINDER',
      reason: `Payment of GHS ${round2(d.amount - d.paidAmount).toFixed(2)} due ${isToday ? 'today' : 'tomorrow'}`,
    });
  }
  return out;
}

/** Deal calls so totals stay even, at random among those with the fewest. */
function deal(officers: string[], start: Map<string, number>): () => string {
  const load = new Map(officers.map((o) => [o, start.get(o) ?? 0]));
  return () => {
    const least = Math.min(...load.values());
    const tied = officers.filter((o) => load.get(o) === least);
    const pick = tied[crypto.randomInt(tied.length)];
    load.set(pick, (load.get(pick) ?? 0) + 1);
    return pick;
  };
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export interface ShareSummary {
  day: string;
  created: number;
  total: number;
  officers: number;
  alreadyShared: boolean;
}

/** Share out today's calls. Runs once a day; a second run changes nothing. */
export async function shareDay(now = new Date()): Promise<ShareSummary> {
  const day = dayKey(now);
  const existing = await prisma.callAllocation.count({ where: { day } });
  const officers = await customerServiceOfficerIds();
  if (existing > 0) return { day, created: 0, total: existing, officers: officers.length, alreadyShared: true };
  if (!officers.length) return { day, created: 0, total: 0, officers: 0, alreadyShared: false };

  const candidates = await callCandidates(now, new Set(officers));
  const pinnedCount = new Map<string, number>();
  for (const c of candidates) if (c.pinnedTo) pinnedCount.set(c.pinnedTo, (pinnedCount.get(c.pinnedTo) ?? 0) + 1);
  const next = deal(officers, pinnedCount);

  // Who gets each unpinned call is random; the order calls are listed in is not.
  const officerFor = new Map<string, string>();
  for (const c of shuffle(candidates.filter((c) => !c.pinnedTo))) officerFor.set(c.customerUuid, next());

  const rows = candidates.map((c, priority) => ({
    day,
    customerId_uuid: c.customerUuid,
    officerId: c.pinnedTo ?? officerFor.get(c.customerUuid)!,
    kind: c.kind,
    priority,
    reason: c.reason,
  }));
  let created = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    created += (await prisma.callAllocation.createMany({ data: rows.slice(i, i + 1000), skipDuplicates: true })).count;
  }
  return { day, created, total: created, officers: officers.length, alreadyShared: false };
}

/** The call did not reach the customer, so it stays on the list to try again. */
const RETRY_OUTCOMES = ['NO_ANSWER', 'UNREACHABLE'];

/**
 * The latest outcome today for each customer someone has called (a welcome
 * call does not count). A customer with no entry has not been called today.
 */
async function callsToday(customerUuids: string[], now: Date): Promise<Map<string, string>> {
  if (!customerUuids.length) return new Map();
  const rows = await prisma.contactAttempt.findMany({
    where: { customerId_uuid: { in: customerUuids }, contactedAt: { gte: startOfDay(now) }, purpose: { not: 'VERIFICATION' } },
    select: { customerId_uuid: true, outcome: true },
    orderBy: { contactedAt: 'asc' },
  });
  return new Map(rows.map((r) => [r.customerId_uuid, r.outcome]));
}

/**
 * The share an officer is working from now: today's once it has run, and
 * before 08:20 the most recent earlier one (so the list is never empty while
 * the morning jobs are still marking what is overdue).
 */
export async function workingDay(now = new Date()): Promise<string | null> {
  const today = dayKey(now);
  if (await prisma.callAllocation.findFirst({ where: { day: today }, select: { id: true } })) return today;
  const beforeShare = now.getHours() < SHARE_HOUR || (now.getHours() === SHARE_HOUR && now.getMinutes() < SHARE_MINUTE);
  if (!beforeShare) {
    await shareDay(now);
    return today;
  }
  const last = await prisma.callAllocation.findFirst({ where: { day: { lt: today } }, orderBy: { day: 'desc' }, select: { day: true } });
  return last?.day ?? null;
}

/** Is this customer on the officer's current call list? False on any error. */
export async function isSharedTo(officerId: string, customerUuid: string, now = new Date()): Promise<boolean> {
  try {
    const day = await workingDayIfShared(now);
    if (!day) return false;
    return !!(await prisma.callAllocation.findFirst({ where: { day, officerId, customerId_uuid: customerUuid }, select: { id: true } }));
  } catch {
    return false;
  }
}

/** As workingDay, but never shares a day as a side effect. */
export async function workingDayIfShared(now: Date): Promise<string | null> {
  const today = dayKey(now);
  if (await prisma.callAllocation.findFirst({ where: { day: today }, select: { id: true } })) return today;
  const last = await prisma.callAllocation.findFirst({ where: { day: { lt: today } }, orderBy: { day: 'desc' }, select: { day: true } });
  return last?.day ?? null;
}

/** One officer's calls for the working day, in priority order, with whether each has been made. */
export async function officerAllocations(officerId: string, now = new Date()) {
  const day = await workingDay(now);
  if (!day) return { day: null, allocations: [] as Array<{ customerUuid: string; kind: string; reason: string | null; priority: number; called: boolean; retry: boolean }> };
  const rows = await prisma.callAllocation.findMany({ where: { day, officerId }, orderBy: { priority: 'asc' } });
  const calls = await callsToday(rows.map((r) => r.customerId_uuid), now);
  return {
    day,
    allocations: rows.map((r) => {
      const outcome = calls.get(r.customerId_uuid);
      return {
        customerUuid: r.customerId_uuid,
        kind: r.kind,
        reason: r.reason,
        priority: r.priority,
        called: outcome !== undefined,
        retry: !!outcome && RETRY_OUTCOMES.includes(outcome),
      };
    }),
  };
}

/** Active recovery-call supervisors: anyone given the duty on their own. */
export async function supervisorIds(): Promise<string[]> {
  const granted = await prisma.adminUserPermission
    .findMany({ where: { permission: PERMISSIONS.SUPERVISE_RECOVERY_CALLS }, select: { adminUserId: true } })
    .catch(() => [] as Array<{ adminUserId: string }>);
  const rows = await prisma.adminUser.findMany({ where: { isActive: true, id: { in: granted.map((g) => g.adminUserId) } }, select: { id: true } });
  return rows.map((r) => r.id);
}

/**
 * Who supervises each caller on a day: callers dealt at random and evenly
 * among the supervisors, a fresh draw each day and the same all day long (it
 * is worked out from the date, so nothing is stored).
 */
export function supervisorRota(day: string, callerIds: string[], supervisors: string[]): Map<string, string> {
  const rota = new Map<string, string>();
  if (!supervisors.length) return rota;
  const draw = (id: string) => crypto.createHash('sha256').update(`${day}:${id}`).digest('hex');
  const callers = [...callerIds].sort((a, b) => draw(a).localeCompare(draw(b)));
  const sups = [...supervisors].sort((a, b) => draw(a).localeCompare(draw(b)));
  callers.forEach((c, i) => rota.set(c, sups[i % sups.length]));
  return rota;
}

/** Per-officer counts for a day, for the admin page. */
export async function daySummary(now = new Date()) {
  const day = await workingDay(now);
  const callerIds = await customerServiceOfficerIds();
  const officers = await prisma.adminUser.findMany({
    where: { id: { in: callerIds } },
    select: { id: true, firstName: true, lastName: true },
    orderBy: { firstName: 'asc' },
  });
  const supIds = await supervisorIds();
  const supUsers = await prisma.adminUser.findMany({ where: { id: { in: supIds } }, select: { id: true, firstName: true, lastName: true }, orderBy: { firstName: 'asc' } });
  const rota = supervisorRota(day ?? dayKey(now), callerIds, supIds);
  const supName = new Map(supUsers.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));
  const supervision = (id: string) => ({ supervisorId: rota.get(id) ?? null, supervisor: rota.has(id) ? supName.get(rota.get(id)!) ?? null : null });
  const supervisors = supUsers.map((u) => ({ id: u.id, name: `${u.firstName} ${u.lastName}`.trim(), callerIds: callerIds.filter((c) => rota.get(c) === u.id) }));
  if (!day) return { day: null, supervisors, officers: officers.map((o) => ({ id: o.id, name: `${o.firstName} ${o.lastName}`.trim(), isCaller: true, ...supervision(o.id), total: 0, called: 0, byKind: {} })) };
  const rows = await prisma.callAllocation.findMany({ where: { day }, select: { officerId: true, kind: true, customerId_uuid: true } });
  const called = await callsToday(rows.map((r) => r.customerId_uuid), now);
  const ids = new Set([...officers.map((o) => o.id), ...rows.map((r) => r.officerId)]);
  const extra = await prisma.adminUser.findMany({ where: { id: { in: [...ids].filter((id) => !officers.some((o) => o.id === id)) } }, select: { id: true, firstName: true, lastName: true } });
  return {
    day,
    supervisors,
    officers: [...officers, ...extra].map((o) => {
      const mine = rows.filter((r) => r.officerId === o.id);
      const byKind: Record<string, number> = {};
      for (const r of mine) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
      // isCaller: false for someone still holding calls who no longer makes them (calls can't be moved to them).
      return { id: o.id, name: `${o.firstName} ${o.lastName}`.trim(), isCaller: officers.some((c) => c.id === o.id), ...supervision(o.id), total: mine.length, called: mine.filter((r) => called.has(r.customerId_uuid)).length, byKind };
    }),
  };
}

/**
 * Move the calls not yet made by officers who are out to the officers who are in
 * (for absences). Calls already made stay put. Returns how many moved.
 */
export async function reshareDay(officerIds: string[], now = new Date()): Promise<{ day: string | null; moved: number }> {
  const day = await workingDay(now);
  if (!day) return { day, moved: 0 };
  const valid = (await customerServiceOfficerIds()).filter((id) => officerIds.includes(id));
  if (!valid.length) throw new Error('Choose at least one active customer service officer');
  const rows = await prisma.callAllocation.findMany({ where: { day }, select: { id: true, officerId: true, customerId_uuid: true, priority: true } });
  const called = await callsToday(rows.map((r) => r.customerId_uuid), now);
  // Officers who are in keep their lists (and their promises); only the calls
  // not yet made by someone who is out move, to whoever has the fewest.
  const stranded = rows.filter((r) => !valid.includes(r.officerId) && !called.has(r.customerId_uuid));
  const start = new Map<string, number>();
  for (const r of rows) if (valid.includes(r.officerId)) start.set(r.officerId, (start.get(r.officerId) ?? 0) + 1);
  const next = deal(valid, start);
  const moves = shuffle(stranded).map((r) => ({ id: r.id, from: r.officerId, to: next() }));
  for (const m of moves) await prisma.callAllocation.update({ where: { id: m.id }, data: { officerId: m.to } });
  return { day, moved: moves.length };
}

/**
 * One caller's list for the working day, for a supervisor: each customer, why
 * they are on it, and the latest call made to them today (by anyone).
 */
export async function officerDayList(officerId: string, now = new Date()) {
  const day = await workingDay(now);
  if (!day) return { day: null, calls: [] };
  const rows = await prisma.callAllocation.findMany({
    where: { day, officerId },
    orderBy: { priority: 'asc' },
    select: { customerId_uuid: true, kind: true, reason: true },
  });
  const uuids = rows.map((r) => r.customerId_uuid);
  const [customers, attempts, contacts] = await Promise.all([
    prisma.customer.findMany({ where: { id_uuid: { in: uuids } }, select: { id: true, id_uuid: true, firstName: true, lastName: true, phone: true } }),
    prisma.contactAttempt.findMany({
      where: { customerId_uuid: { in: uuids }, contactedAt: { gte: startOfDay(now) }, purpose: { not: 'VERIFICATION' } },
      select: {
        customerId_uuid: true, outcome: true, notes: true, contactedAt: true, promiseToPayDate: true, promiseToPayAmount: true,
        officer: { select: { firstName: true, lastName: true } },
      },
      orderBy: { contactedAt: 'asc' },
    }),
    customerContacts(uuids),
  ]);
  const byUuid = new Map(customers.map((c) => [c.id_uuid, c]));
  const last = new Map(attempts.map((a) => [a.customerId_uuid, a]));
  return {
    day,
    calls: rows.map((r) => {
      const c = byUuid.get(r.customerId_uuid);
      const a = last.get(r.customerId_uuid);
      return {
        customerUuid: r.customerId_uuid,
        customerId: c?.id ?? null,
        name: c ? `${c.firstName} ${c.lastName}`.trim() : 'Unknown customer',
        phone: c?.phone ?? null,
        kind: r.kind,
        reason: r.reason,
        called: !!a,
        retry: !!a && RETRY_OUTCOMES.includes(a.outcome),
        contacts: contacts.get(r.customerId_uuid) ?? null,
        lastCall: a
          ? {
              outcome: a.outcome, notes: a.notes, at: a.contactedAt, promiseToPayDate: a.promiseToPayDate, promiseToPayAmount: a.promiseToPayAmount,
              by: `${a.officer.firstName} ${a.officer.lastName}`.trim(),
            }
          : null,
      };
    }),
  };
}

/**
 * Move calls from one caller to another, for a supervisor: either the chosen
 * customers, or `count` calls not yet made spread through the list, so both
 * lists keep a mix of urgent and routine calls. A count leaves promises and
 * follow-ups with whoever arranged them; choosing them by name moves them.
 * Calls already answered stay put (a call that did not get through can move).
 */
export async function moveCalls(
  input: { fromOfficerId: string; toOfficerId: string; customerUuids?: string[]; count?: number },
  now = new Date(),
): Promise<{ day: string | null; moved: number; customerUuids: string[] }> {
  const { fromOfficerId, toOfficerId } = input;
  if (!fromOfficerId || !toOfficerId) throw new Error('Choose who the calls are moving from and to');
  if (fromOfficerId === toOfficerId) throw new Error('Choose a different caller to move the calls to');
  if (!(await customerServiceOfficerIds()).includes(toOfficerId)) throw new Error('Calls can only go to an active recovery caller');
  const day = await workingDay(now);
  if (!day) return { day, moved: 0, customerUuids: [] };

  const rows = await prisma.callAllocation.findMany({
    where: { day, officerId: fromOfficerId },
    orderBy: { priority: 'asc' },
    select: { id: true, customerId_uuid: true, kind: true },
  });
  const called = await callsToday(rows.map((r) => r.customerId_uuid), now);
  let pick: typeof rows;
  if (input.customerUuids?.length) {
    const wanted = new Set(input.customerUuids.map(String));
    pick = rows.filter((r) => wanted.has(r.customerId_uuid) && (!called.has(r.customerId_uuid) || RETRY_OUTCOMES.includes(called.get(r.customerId_uuid)!)));
  } else if (Number.isFinite(input.count) && (input.count as number) >= 1) {
    const movable = rows.filter((r) => !called.has(r.customerId_uuid) && r.kind !== 'PROMISE' && r.kind !== 'FOLLOW_UP');
    const n = Math.min(Math.floor(input.count as number), movable.length);
    pick = Array.from({ length: n }, (_, i) => movable[Math.floor((i * movable.length) / n)]);
  } else {
    throw new Error('Choose the calls to move, or how many');
  }
  if (pick.length) {
    await prisma.callAllocation.updateMany({ where: { id: { in: pick.map((p) => p.id) }, day, officerId: fromOfficerId }, data: { officerId: toOfficerId } });
  }
  return { day, moved: pick.length, customerUuids: pick.map((p) => p.customerId_uuid) };
}

/** Who has each customer on the current call list, and whether anyone has called them today. */
export async function currentHolders(customerUuids: string[], now = new Date()) {
  const out = new Map<string, { day: string; officerId: string; officer: string; kind: string; called: boolean; outcome: string | null }>();
  const day = await workingDayIfShared(now);
  if (!day || !customerUuids.length) return out;
  const rows = await prisma.callAllocation.findMany({ where: { day, customerId_uuid: { in: customerUuids } }, select: { customerId_uuid: true, officerId: true, kind: true } });
  const [officers, called] = await Promise.all([
    prisma.adminUser.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.officerId))] } }, select: { id: true, firstName: true, lastName: true } }),
    callsToday(rows.map((r) => r.customerId_uuid), now),
  ]);
  const nameOf = new Map(officers.map((o) => [o.id, `${o.firstName} ${o.lastName}`.trim()]));
  for (const r of rows) {
    out.set(r.customerId_uuid, { day, officerId: r.officerId, officer: nameOf.get(r.officerId) ?? 'Unknown', kind: r.kind, called: called.has(r.customerId_uuid), outcome: called.get(r.customerId_uuid) ?? null });
  }
  return out;
}

/**
 * Put customers at the top of a caller's list today as follow-ups (a
 * supervisor sending back broken promises). A customer already on today's
 * list moves to that caller; one who is not is added. Only once today's calls
 * are shared (08:20): before then the list being worked is yesterday's and the
 * morning share would replace it. A customer already reached today is left
 * alone (a call that did not get through can be sent again).
 */
export async function assignFollowUps(
  items: Array<{ customerUuid: string; reason: string }>,
  toOfficerId: string,
  now = new Date(),
): Promise<{ day: string; assigned: number; skipped: Array<{ customerUuid: string; why: string }> }> {
  if (!items.length) throw new Error('Choose the customers to follow up');
  if (!(await customerServiceOfficerIds()).includes(toOfficerId)) throw new Error('Follow-ups can only go to an active recovery caller');
  const day = await workingDay(now);
  if (day !== dayKey(now)) throw new Error('Today’s calls are shared at 08:20. Send follow-ups after that.');

  const uuids = items.map((i) => i.customerUuid);
  const [existing, called, top] = await Promise.all([
    prisma.callAllocation.findMany({ where: { day, customerId_uuid: { in: uuids } }, select: { id: true, customerId_uuid: true } }),
    callsToday(uuids, now),
    prisma.callAllocation.aggregate({ where: { day }, _min: { priority: true } }),
  ]);
  const rowFor = new Map(existing.map((e) => [e.customerId_uuid, e.id]));
  // Above everything already on the list, in the order given.
  let priority = Math.min(0, top._min.priority ?? 0) - items.length - 1;
  const skipped: Array<{ customerUuid: string; why: string }> = [];
  let assigned = 0;
  for (const item of items) {
    const outcome = called.get(item.customerUuid);
    if (outcome && !RETRY_OUTCOMES.includes(outcome)) {
      skipped.push({ customerUuid: item.customerUuid, why: 'already reached today' });
      continue;
    }
    const data = { officerId: toOfficerId, kind: 'BROKEN_PROMISE', reason: item.reason, priority: priority++ };
    const id = rowFor.get(item.customerUuid);
    if (id) await prisma.callAllocation.update({ where: { id }, data });
    else await prisma.callAllocation.create({ data: { day, customerId_uuid: item.customerUuid, ...data } });
    assigned++;
  }
  return { day, assigned, skipped };
}

/** One cron job at 08:20, plus a catch-up at start-up if today has not been shared. */
export function startCallAllocationScheduler(): void {
  const run = () => {
    const enqueued = enqueueSingletonJob('customer-service-call-share', async () => {
      try {
        const s = await shareDay();
        console.log(`📞 Call share ${s.day}: ${s.alreadyShared ? 'already shared' : `${s.created} calls among ${s.officers} officers`}`);
      } catch (err) {
        console.error('Call share failed', err);
      }
    });
    if (!enqueued) console.log('⏭️  Call share still running — skipped');
  };
  try {
    cron.schedule(`${SHARE_MINUTE} ${SHARE_HOUR} * * *`, run);
    const now = new Date();
    if (now.getHours() > SHARE_HOUR || (now.getHours() === SHARE_HOUR && now.getMinutes() >= SHARE_MINUTE)) setTimeout(run, 30_000).unref?.();
  } catch (err) {
    console.error('Call share scheduler failed to start', err);
  }
}
