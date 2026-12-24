import prisma from '../config/database';

/**
 * The people a recovery caller may need to ring about a customer: the agent
 * who sold to them, that agent's cluster leader, and the guarantor.
 */
export interface Person {
  name: string;
  phone: string | null;
}
export interface CustomerContacts {
  agent: Person | null;
  clusterLeader: Person | null;
  guarantor: Person | null;
}

const person = (u: { firstName: string; lastName: string; phone: string | null } | null | undefined): Person | null =>
  u ? { name: `${u.firstName} ${u.lastName}`.trim(), phone: u.phone } : null;

export async function customerContacts(customerUuids: string[]): Promise<Map<string, CustomerContacts>> {
  const out = new Map<string, CustomerContacts>();
  const uuids = [...new Set(customerUuids.filter(Boolean))];
  if (!uuids.length) return out;
  const customers = await prisma.customer.findMany({
    where: { id_uuid: { in: uuids } },
    select: {
      id_uuid: true,
      guarantorName: true,
      guarantorPhone: true,
      createdBy: { select: { id: true, firstName: true, lastName: true, phone: true } },
      // The agent on the customer's current contract; whoever registered them otherwise.
      contracts: {
        where: { status: { in: ['ACTIVE', 'DEFAULTED'] } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { createdBy: { select: { id: true, firstName: true, lastName: true, phone: true } } },
      },
    },
  });
  const agentOf = new Map(customers.map((c) => [c.id_uuid as string, c.contracts[0]?.createdBy ?? c.createdBy ?? null]));
  const agentIds = [...new Set([...agentOf.values()].filter(Boolean).map((a) => a!.id))];
  const clusters = agentIds.length
    ? await prisma.clusterAgentAssignment.findMany({
        where: { agentId: { in: agentIds } },
        select: { agentId: true, clusterAgent: { select: { firstName: true, lastName: true, phone: true, isActive: true } } },
      })
    : [];
  const leaderOf = new Map(clusters.filter((c) => c.clusterAgent.isActive).map((c) => [c.agentId, c.clusterAgent]));
  for (const c of customers) {
    const agent = agentOf.get(c.id_uuid as string) ?? null;
    out.set(c.id_uuid as string, {
      agent: person(agent),
      clusterLeader: agent ? person(leaderOf.get(agent.id)) : null,
      guarantor: c.guarantorName || c.guarantorPhone ? { name: c.guarantorName ?? 'Guarantor', phone: c.guarantorPhone ?? null } : null,
    });
  }
  return out;
}
