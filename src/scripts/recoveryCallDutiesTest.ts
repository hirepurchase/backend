/**
 * Recovery calls and their supervisors as duties given to one person —
 * LOCAL TEST DATABASE ONLY.
 *
 *   DATABASE_URL=postgresql://pt:pt@localhost:55433/hp npx ts-node --transpile-only src/scripts/recoveryCallDutiesTest.ts
 *
 * A caller by grant joins the morning share and works from it like customer
 * service; a supervisor by grant sees every caller's list and the whole call
 * log, and moves calls between callers.
 */
const url = process.env.DATABASE_URL || '';
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not a localhost test database.');
  process.exit(2);
}
process.env.ENABLE_SMS_NOTIFICATIONS = 'false';
process.env.ENABLE_EMAIL_NOTIFICATIONS = 'false';

import assert from 'assert';
import prisma from '../config/database';
import { effectivePermissions, setGrantedPermissions } from '../services/userPermissionService';
import { assignFollowUps, customerServiceOfficerIds, dayKey, daySummary, moveCalls, officerDayList, shareDay, supervisorIds, supervisorRota } from '../services/callAllocationService';
import { brokenPromises } from '../services/brokenPromiseService';
import { customerContacts } from '../services/customerContactsService';
import { buildCallRows } from '../services/callQueueService';
import { getCsoCallQueue } from '../controllers/customerServiceController';
import { getCustomerContactHistory, listContactAttempts } from '../controllers/contactAttemptController';
import { getAllCustomers, getCustomerById, reverifyCustomerPhones } from '../controllers/customerController';
import { globalSearch } from '../controllers/searchController';
import { isRecoveryCaller, supervisesRecoveryCalls } from '../constants/roles';

const TAG = `rc${Date.now()}`;
let failures = 0;
async function check(name: string, fn: () => Promise<unknown> | unknown) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    failures++;
    console.log(`  ✘ ${name}\n      ${err?.message || err}`);
  }
}
async function call(handler: (req: any, res: any) => Promise<unknown>, user: { id: string; role: string; permissions: string[] }, query: Record<string, string> = {}, params: Record<string, string> = {}) {
  let status = 200;
  let payload: any;
  const res: any = { status(s: number) { status = s; return res; }, json(b: unknown) { payload = b; return res; } };
  await handler({ user: { email: 'x', ...user }, body: {}, params, query, ip: '127.0.0.1', headers: {} }, res);
  return { status, body: payload };
}
const perms = async (id: string) => effectivePermissions((await prisma.adminUser.findUnique({ where: { id }, include: { role: { include: { permissions: true } } } }))!);

async function main() {
  await prisma.adminUser.updateMany({ where: { role: { name: 'CUSTOMER_SERVICE' } }, data: { isActive: false } });
  // Recovery calls can also be given to one person: start with no one else holding them.
  await prisma.adminUserPermission.deleteMany({ where: { permission: { in: ['MAKE_RECOVERY_CALLS', 'SUPERVISE_RECOVERY_CALLS'] } } });
  const role = (name: string) => prisma.role.upsert({ where: { name }, create: { name }, update: {} });
  const [csRole, staffRole] = await Promise.all([role('CUSTOMER_SERVICE'), role(`${TAG}_STAFF`)]);
  const mk = (name: string, roleId: string) =>
    prisma.adminUser.create({ data: { email: `${TAG}-${name.toLowerCase()}@t.local`, password: 'x', firstName: name, lastName: TAG, phone: '0000000000', roleId } });
  const C = await mk('Caller', csRole.id); // customer service by role
  const G = await mk('Granted', staffRole.id); // recovery calls given to them alone
  const S = await mk('Supervisor', staffRole.id); // supervises, makes no calls
  const O = await mk('Other', staffRole.id); // neither

  console.log('The two duties');
  await check('both can be given to one user', async () => {
    await setGrantedPermissions(G.id, ['MAKE_RECOVERY_CALLS'], C.id);
    await setGrantedPermissions(S.id, ['SUPERVISE_RECOVERY_CALLS', 'VERIFY_CUSTOMER'], C.id);
    assert.ok((await perms(G.id)).includes('MAKE_RECOVERY_CALLS'));
    const sp = await perms(S.id);
    assert.ok(sp.includes('SUPERVISE_RECOVERY_CALLS') && sp.includes('VERIFY_CUSTOMER'), 'welcome calls kept alongside');
  });
  await check('callers: customer service by role and the granted caller; not the supervisor or anyone else', async () => {
    const ids = await customerServiceOfficerIds();
    assert.ok(ids.includes(C.id) && ids.includes(G.id));
    assert.ok(!ids.includes(S.id) && !ids.includes(O.id));
  });
  await check('who works from the shared list, who supervises', async () => {
    assert.ok(isRecoveryCaller({ role: 'CUSTOMER_SERVICE', permissions: [] }));
    assert.ok(isRecoveryCaller({ role: 'ADMIN', permissions: await perms(G.id) }));
    assert.ok(!isRecoveryCaller({ role: 'ADMIN', permissions: await perms(S.id) }));
    assert.ok(supervisesRecoveryCalls({ permissions: await perms(S.id) }));
    assert.ok(!supervisesRecoveryCalls({ permissions: await perms(G.id) }));
  });

  // Today's share: ten calls, all with the customer service caller.
  const day = dayKey();
  await prisma.callAllocation.deleteMany({ where: { day } });
  const customers = await prisma.customer.findMany({ take: 10, select: { id_uuid: true } });
  assert.strictEqual(customers.length, 10, 'need 10 customers in the test DB');
  const uuid = (i: number) => customers[i].id_uuid!;
  const kinds = ['PROMISE', 'FOLLOW_UP', 'RECOVERY', 'RECOVERY', 'RECOVERY', 'RECOVERY', 'RECOVERY', 'RECOVERY', 'RECOVERY', 'RECOVERY'];
  await prisma.callAllocation.createMany({ data: kinds.map((kind, i) => ({ day, customerId_uuid: uuid(i), officerId: C.id, kind, priority: i, reason: `test ${i}` })) });
  await prisma.contactAttempt.deleteMany({ where: { customerId_uuid: { in: customers.map((c) => c.id_uuid!) }, contactedAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) } } });
  await prisma.contactAttempt.create({ data: { customerId_uuid: uuid(2), officerId: C.id, purpose: 'COLLECTION', outcome: 'REACHED', notes: 'will pay Friday' } });
  await prisma.contactAttempt.create({ data: { customerId_uuid: uuid(3), officerId: C.id, purpose: 'COLLECTION', outcome: 'NO_ANSWER' } });

  console.log('A supervisor looks at a caller’s list');
  await check('every call, why, and what happened today', async () => {
    const list = await officerDayList(C.id);
    assert.strictEqual(list.day, day);
    assert.strictEqual(list.calls.length, 10);
    assert.ok(list.calls[2].called && !list.calls[2].retry);
    assert.strictEqual(list.calls[2].lastCall?.notes, 'will pay Friday');
    assert.strictEqual(list.calls[2].lastCall?.by, `Caller ${TAG}`);
    assert.ok(list.calls[3].called && list.calls[3].retry, 'no answer: to try again');
    assert.ok(!list.calls[5].called && list.calls[5].lastCall === null);
  });
  await check('the summary lists the granted caller', async () => {
    const s = await daySummary();
    assert.ok(s.officers.some((o) => o.id === G.id) && s.officers.some((o) => o.id === C.id));
  });

  console.log('Moving calls');
  await check('not to someone who makes no recovery calls', async () => {
    await assert.rejects(moveCalls({ fromOfficerId: C.id, toOfficerId: S.id, count: 2 }), /active recovery caller/);
  });
  await check('not to the same caller, and not without saying which or how many', async () => {
    await assert.rejects(moveCalls({ fromOfficerId: C.id, toOfficerId: C.id, count: 2 }), /different caller/);
    await assert.rejects(moveCalls({ fromOfficerId: C.id, toOfficerId: G.id }), /how many/);
  });
  await check('a count moves calls not yet made, leaving promises and follow-ups', async () => {
    const r = await moveCalls({ fromOfficerId: C.id, toOfficerId: G.id, count: 4 });
    assert.strictEqual(r.moved, 4);
    const moved = new Set(r.customerUuids);
    for (const i of [0, 1, 2, 3]) assert.ok(!moved.has(uuid(i)), `call ${i} must stay`);
    assert.strictEqual(await prisma.callAllocation.count({ where: { day, officerId: G.id } }), 4);
  });
  await check('chosen by name: a promise and a call that did not get through move; an answered call stays', async () => {
    const r = await moveCalls({ fromOfficerId: C.id, toOfficerId: G.id, customerUuids: [uuid(0), uuid(2), uuid(3)] });
    assert.strictEqual(r.moved, 2);
    assert.ok(r.customerUuids.includes(uuid(0)) && r.customerUuids.includes(uuid(3)));
    assert.strictEqual((await prisma.callAllocation.findFirst({ where: { day, customerId_uuid: uuid(2) } }))?.officerId, C.id);
  });
  await check('asking for more than there are moves what is left', async () => {
    const before = await prisma.callAllocation.count({ where: { day, officerId: C.id } });
    const r = await moveCalls({ fromOfficerId: C.id, toOfficerId: G.id, count: 999 });
    // Left with C: the follow-up and the answered call.
    assert.strictEqual(r.moved, before - 2);
    await moveCalls({ fromOfficerId: G.id, toOfficerId: C.id, count: 3 }); // and back, for what follows
  });

  console.log('Working from the list and reviewing calls');
  await check('the granted caller works from their shared list, like customer service', async () => {
    const r = await call(getCsoCallQueue, { id: G.id, role: `${TAG}_STAFF`, permissions: await perms(G.id) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'SHARED');
    assert.strictEqual(r.body.sharedCount, await prisma.callAllocation.count({ where: { day, officerId: G.id } }));
  });
  await check('the supervisor sees the whole call log; someone with no portfolio sees none of it', async () => {
    const all = await prisma.contactAttempt.count();
    const sup = await call(listContactAttempts, { id: S.id, role: `${TAG}_STAFF`, permissions: await perms(S.id) });
    assert.strictEqual(sup.status, 200, JSON.stringify(sup.body));
    assert.strictEqual(sup.body.pagination.total, all);
    const other = await call(listContactAttempts, { id: O.id, role: `${TAG}_STAFF`, permissions: ['MANAGE_CONTACT_ATTEMPTS'] });
    assert.strictEqual(other.body.pagination.total, 0);
  });

  console.log('Broken promises');
  const DAY = 86_400_000;
  const behind = (await buildCallRows({}, () => false)).filter((r) => r.customer.uuid && r.amountOverdue > 0).slice(0, 4);
  assert.strictEqual(behind.length, 4, 'need 4 customers behind on payments in the test DB');
  const [P1, P2, P3, P4] = behind.map((r) => r.customer.uuid as string);
  await prisma.contactAttempt.deleteMany({ where: { customerId_uuid: { in: [P1, P2, P3, P4] } } });
  const promise = (uuid: string, madeDaysAgo: number, dueDaysAgo: number, amount: number | null) =>
    prisma.contactAttempt.create({ data: { customerId_uuid: uuid, officerId: C.id, purpose: 'COLLECTION', outcome: 'PROMISE_TO_PAY', contactedAt: new Date(Date.now() - madeDaysAgo * DAY), promiseToPayDate: new Date(Date.now() - dueDaysAgo * DAY), promiseToPayAmount: amount } });
  await promise(P1, 5, 3, 100); // broken: due 3 days ago, nothing paid
  await promise(P2, 3, 1, 100); // due yesterday: not yet with 2 days' grace
  await promise(P3, 5, 3, 50); // kept: 60 paid since
  await promise(P4, 6, 4, 80); // replaced by a newer promise, due in 2 days
  await prisma.contactAttempt.create({ data: { customerId_uuid: P4, officerId: C.id, purpose: 'COLLECTION', outcome: 'PROMISE_TO_PAY', contactedAt: new Date(Date.now() - DAY), promiseToPayDate: new Date(Date.now() + 2 * DAY), promiseToPayAmount: 80 } });
  const p3Contract = await prisma.hirePurchaseContract.findFirst({ where: { customerId_uuid: P3, status: 'ACTIVE' }, select: { id: true } });
  const pay = await prisma.paymentTransaction.create({ data: { transactionRef: `${TAG}-p3`, contractId: p3Contract!.id, customerId_uuid: P3, amount: 60, paymentMethod: 'CASH', status: 'SUCCESS', paymentDate: new Date(Date.now() - 2 * DAY) } });

  await check('only the promise that fell due 2+ days ago, unpaid, with the customer still behind', async () => {
    const list = (await brokenPromises({ graceDays: 2 })).map((b) => b.customerUuid);
    assert.ok(list.includes(P1), 'P1 broken');
    assert.ok(!list.includes(P2), 'P2 not yet');
    assert.ok(!list.includes(P3), 'P3 kept');
    assert.ok(!list.includes(P4), 'P4 promised again');
    const b = (await brokenPromises({ graceDays: 2 })).find((x) => x.customerUuid === P1)!;
    assert.strictEqual(b.promisedAmount, 100); assert.strictEqual(b.daysLate, 3); assert.strictEqual(b.promisedTo, `Caller ${TAG}`);
  });
  await check('with 1 day of grace, yesterday’s promise counts too', async () => {
    assert.ok((await brokenPromises({ graceDays: 1 })).some((b) => b.customerUuid === P2));
  });
  await check('the morning share deals broken promises out as follow-ups', async () => {
    await prisma.callAllocation.deleteMany({ where: { day } });
    await shareDay();
    const row = await prisma.callAllocation.findFirst({ where: { day, customerId_uuid: P1 } });
    assert.strictEqual(row?.kind, 'BROKEN_PROMISE');
    assert.match(row!.reason ?? '', /Broken promise: GHS 100\.00/);
    assert.ok([C.id, G.id].includes(row!.officerId));
  });
  await check('a supervisor sends one to a chosen caller, top of their list; never to a non-caller', async () => {
    const r = await assignFollowUps([{ customerUuid: P1, reason: 'Broken promise: test' }], C.id);
    assert.strictEqual(r.assigned, 1);
    const mine = await prisma.callAllocation.findMany({ where: { day, officerId: C.id }, orderBy: { priority: 'asc' } });
    assert.strictEqual(mine[0].customerId_uuid, P1); assert.strictEqual(mine[0].kind, 'BROKEN_PROMISE');
    await assert.rejects(assignFollowUps([{ customerUuid: P1, reason: 'x' }], S.id), /active recovery caller/);
  });
  await check('not before the morning share (the list being worked would be replaced)', async () => {
    const early = new Date(); early.setHours(7, 0, 0, 0);
    await prisma.callAllocation.deleteMany({ where: { day } });
    await assert.rejects(assignFollowUps([{ customerUuid: P1, reason: 'x' }], C.id, early), /08:20/);
  });

  console.log('Looking up any customer (read only)');
  {
    const cust = await prisma.customer.findFirst({ where: { id_uuid: P1 }, select: { id: true, membershipId: true, createdById: true } });
    assert.ok(cust && cust.createdById !== G.id && cust.createdById !== S.id, 'P1 belongs to another agent');
    // A seller's own-customers view, as a sales agent given recovery calls has.
    const seller = async (id: string) => ({ id, role: `${TAG}_STAFF`, permissions: [...(await perms(id)), 'VIEW_OWN_CUSTOMERS', 'UPDATE_CUSTOMER'] });
    await check('a recovery caller opens another agent’s customer, their call history, the list and search', async () => {
      const u = await seller(G.id);
      const page = await call(getCustomerById, u, {}, { id: cust!.id });
      assert.strictEqual(page.status, 200, JSON.stringify(page.body));
      const hist = await call(getCustomerContactHistory, u, {}, { customerId: cust!.id });
      assert.strictEqual(hist.status, 200, JSON.stringify(hist.body));
      const list = await call(getAllCustomers, u, { search: cust!.membershipId, limit: '100' });
      assert.strictEqual(list.status, 200, JSON.stringify(list.body));
      assert.ok(JSON.stringify(list.body).includes(cust!.id), 'in the customer list');
      const found = await call(globalSearch, u, { q: cust!.membershipId });
      assert.ok((found.body.results ?? []).some((r: any) => JSON.stringify(r).includes(cust!.id)), 'in search');
    });
    await check('so does a supervisor', async () => {
      const page = await call(getCustomerById, await seller(S.id), {}, { id: cust!.id });
      assert.strictEqual(page.status, 200, JSON.stringify(page.body));
    });
    await check('without either duty the same user still sees only their own customers', async () => {
      const page = await call(getCustomerById, await seller(O.id), {}, { id: cust!.id });
      assert.strictEqual(page.status, 403);
      const list = await call(getAllCustomers, await seller(O.id), { search: cust!.membershipId, limit: '100' });
      assert.ok(!JSON.stringify(list.body).includes(cust!.id));
    });
    await check('looking is all: changing another agent’s customer keeps the normal rule', async () => {
      const r = await call(reverifyCustomerPhones, await seller(G.id), {}, { id: cust!.id });
      assert.strictEqual(r.status, 403, JSON.stringify(r.body));
    });
  }

  console.log('Supervisors drawn at random each day');
  const S2 = await mk('SupervisorTwo', staffRole.id);
  await setGrantedPermissions(S2.id, ['SUPERVISE_RECOVERY_CALLS'], C.id);
  await check('callers split evenly among supervisors, the same all day, a fresh draw on other days', async () => {
    const sups = await supervisorIds();
    assert.ok(sups.includes(S.id) && sups.includes(S2.id) && !sups.includes(G.id));
    const callers = ['a', 'b', 'c', 'd'];
    const r1 = supervisorRota('2026-12-24', callers, [S.id, S2.id]);
    assert.deepStrictEqual([...r1.entries()].sort(), [...supervisorRota('2026-12-24', callers, [S.id, S2.id]).entries()].sort(), 'same all day');
    assert.strictEqual([...r1.values()].filter((v) => v === S.id).length, 2, 'even');
    const draws = new Set(Array.from({ length: 14 }, (_, i) => JSON.stringify([...supervisorRota(`2027-01-${String(i + 1).padStart(2, '0')}`, callers, [S.id, S2.id]).entries()].sort())));
    assert.ok(draws.size > 1, 'changes from day to day');
  });
  await check('the day summary names each caller’s supervisor', async () => {
    const sum = await daySummary();
    const c = sum.officers.find((o: any) => o.id === C.id) as any;
    assert.ok((await supervisorIds()).includes(c.supervisorId), 'one of the active supervisors');
    assert.ok(sum.supervisors.some((x: any) => x.id === S.id));
  });

  console.log('Who else to call');
  await check('agent, their cluster leader and the guarantor come with each customer', async () => {
    const contract = await prisma.hirePurchaseContract.findFirst({ where: { customerId_uuid: P1, status: 'ACTIVE' }, select: { createdById: true } });
    const leader = await mk('Leader', staffRole.id);
    const before = await prisma.clusterAgentAssignment.findUnique({ where: { agentId: contract!.createdById } });
    if (!before) await prisma.clusterAgentAssignment.create({ data: { clusterAgentId: leader.id, agentId: contract!.createdById, assignedById: leader.id } });
    const cust = await prisma.customer.findFirst({ where: { id_uuid: P1 }, select: { id: true, guarantorName: true, guarantorPhone: true } });
    await prisma.customer.update({ where: { id: cust!.id }, data: { guarantorName: 'Grace Guarantor', guarantorPhone: '0241112223' } });
    const k = (await customerContacts([P1])).get(P1)!;
    assert.ok(k.agent?.name, 'agent');
    assert.ok(k.clusterLeader?.name, 'cluster leader');
    assert.deepStrictEqual(k.guarantor, { name: 'Grace Guarantor', phone: '0241112223' });
    await prisma.customer.update({ where: { id: cust!.id }, data: { guarantorName: cust!.guarantorName, guarantorPhone: cust!.guarantorPhone } });
    if (!before) await prisma.clusterAgentAssignment.deleteMany({ where: { agentId: contract!.createdById, clusterAgentId: leader.id } });
  });
  await prisma.paymentTransaction.delete({ where: { id: pay.id } });
  await prisma.contactAttempt.deleteMany({ where: { customerId_uuid: { in: [P1, P2, P3, P4] }, officerId: C.id } });

  // Tidy up what this test made.
  await prisma.callAllocation.deleteMany({ where: { day } });
  await prisma.contactAttempt.deleteMany({ where: { officerId: { in: [C.id, G.id] } } });
  await prisma.adminUserPermission.deleteMany({ where: { adminUserId: { in: [G.id, S.id, S2.id] } } });
  await prisma.adminUser.updateMany({ where: { lastName: TAG }, data: { isActive: false } });

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((e) => { console.error('FAIL', e?.message || e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
