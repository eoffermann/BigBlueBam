import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';

// A helpdesk agent key is issued for one org (helpdesk_agent_api_keys
// .org_id, migration 0429). A plain Member holding a key counts as a
// helpdesk agent in that org only. Against a real, migrated Postgres:
//   - the helpdesk proxy guard (middleware/require-helpdesk-agent.ts)
//     admits the member in the key's org and refuses them in another org
//     they belong to;
//   - helpdesk.ticket visibility (single and bulk) and the unified activity
//     gate count the key only for its org;
//   - once its holder is removed from the key's org (revokeOrgMembership),
//     the key does not count there again when they are added back;
//   - a key with no org (a pre-0429 key the backfill could not bind) counts
//     in no org.
// Every case runs in a transaction that is rolled back. Skips only when no
// DATABASE_URL is set or the database is unreachable.

const holder = vi.hoisted(() => ({ tx: null as null | Record<string, unknown> }));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: 'postgres://unused', SESSION_SECRET: 'a'.repeat(32) },
}));
vi.mock('../src/db/index.js', () => ({
  db: new Proxy(
    {},
    {
      get(_t, prop) {
        if (!holder.tx) throw new Error('no transaction');
        const v = holder.tx[prop as string];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(holder.tx) : v;
      },
    },
  ),
  connection: { end: async () => undefined },
}));

import { loadAskerVisibility, preflightAccess } from '../src/services/visibility.service.js';
import { queryByEntity } from '../src/services/activity-unified.service.js';
import { requireHelpdeskAgent, userHoldsActiveHelpdeskAgentKey } from '../src/middleware/require-helpdesk-agent.js';
import { revokeOrgMembership } from '../src/services/role-resolver.js';
import { softDeleteUser } from '../src/services/user-deletion.service.js';

const url = process.env.DATABASE_URL;
let client: ReturnType<typeof postgres> | null = null;
let reachable = false;
if (url) {
  client = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await client`select 1`;
    reachable = true;
  } catch {
    reachable = false;
  }
}

afterAll(async () => {
  await client?.end({ timeout: 5 });
});

class Rollback extends Error {}

type Tx = { execute: (q: SQL) => Promise<unknown> };

async function inTx(fn: (tx: Tx) => Promise<void>) {
  if (!client) throw new Error('no database');
  const ddb = drizzle(client);
  try {
    await ddb.transaction(async (tx) => {
      holder.tx = tx as unknown as Record<string, unknown>;
      await fn(tx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    holder.tx = null;
  }
}

async function one(tx: Tx, q: SQL): Promise<string> {
  const rows = (await tx.execute(q)) as unknown as Array<{ id: string }>;
  const id = rows[0]?.id;
  if (!id) throw new Error('insert returned no row');
  return id;
}

const MEMBER_GROUP = '33333333-3333-4333-8333-333333333333';

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const makeOrg = (label: string) =>
    one(tx, sql`insert into organizations (name, slug) values (${`Hk ${label} ${tag}`}, ${`hk-${label}-${tag}`}) returning id`);
  const orgA = await makeOrg('a');
  const orgB = await makeOrg('b');

  const makeUser = async (name: string) =>
    one(
      tx,
      sql`insert into users (org_id, email, display_name) values (${orgA}, ${`${name}-${tag}@example.com`}, ${name}) returning id`,
    );
  const joinAsMember = async (userId: string, orgId: string) => {
    await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${userId}, ${orgId})`);
    await tx.execute(sql`
      insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
      values (${userId}, ${MEMBER_GROUP}, 'org', ${orgId}) on conflict do nothing`);
  };
  const addKey = async (userId: string, orgId: string | null) => {
    await tx.execute(sql`
      insert into helpdesk_agent_api_keys (bbb_user_id, org_id, name, key_hash, key_prefix)
      values (${userId}, ${orgId}, 'agent key', ${`hash-${tag}-${userId}`}, 'hdag_')`);
  };
  const makeTicket = async (orgId: string) => {
    const project = await one(
      tx,
      sql`insert into projects (org_id, name, slug) values (${orgId}, 'Support', ${`hk-p-${Math.random().toString(36).slice(2, 10)}`}) returning id`,
    );
    const hdUser = await one(
      tx,
      sql`insert into helpdesk_users (email, display_name, password_hash) values (${`c-${Math.random().toString(36).slice(2, 10)}@example.com`}, 'Customer', 'x') returning id`,
    );
    const ticket = await one(
      tx,
      sql`insert into tickets (helpdesk_user_id, subject, description, project_id)
          values (${hdUser}, 'Printer', 'It is on fire', ${project}) returning id`,
    );
    await tx.execute(sql`
      insert into ticket_activity_log (ticket_id, actor_type, action) values (${ticket}, 'system', 'ticket.created')`);
    return ticket;
  };

  // A plain Member of both orgs whose only key was issued for org A. They
  // are in neither ticket's project, so only the key can make them see it.
  const agent = await makeUser('agent');
  await joinAsMember(agent, orgA);
  await joinAsMember(agent, orgB);
  await addKey(agent, orgA);

  const ticketA = await makeTicket(orgA);
  const ticketB = await makeTicket(orgB);
  return { orgA, orgB, agent, ticketA, ticketB, makeUser, joinAsMember, addKey };
}

/** The single and the bulk answer for one asker; they must agree. */
async function visibility(asker: string, org: string, ticket: string) {
  const single = await preflightAccess(asker, 'helpdesk.ticket', ticket, { scopeOrgId: org });
  const view = await loadAskerVisibility(asker, org);
  const [bulk] = view ? await view.checkMany([{ entity_type: 'helpdesk.ticket', entity_id: ticket }]) : [undefined];
  expect(bulk).toEqual(single);
  return single;
}

async function activityCount(userId: string, org: string, ticket: string): Promise<number> {
  const page = await queryByEntity({
    caller: { user_id: userId, active_org_id: org },
    entity_type: 'helpdesk.ticket',
    entity_id: ticket,
  });
  return page.data.length;
}

/** Runs the proxy guard as a member of `org`; returns the refusal status, or null when it passes. */
async function guard(userId: string, org: string): Promise<number | null> {
  let status: number | null = null;
  const reply = {
    status(code: number) {
      status = code;
      return reply;
    },
    send() {
      return reply;
    },
  };
  const request = {
    id: 'req-test',
    user: { id: userId, org_id: org, role: 'member', is_superuser: false },
  } as unknown as FastifyRequest;
  await requireHelpdeskAgent(request, reply as unknown as FastifyReply);
  return status;
}

describe.skipIf(!reachable)('helpdesk agent key counts only in its org (api, real Postgres)', () => {
  it('the helpdesk proxy guard refuses the key holder in another org and admits them in the key org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await guard(s.agent, s.orgB)).toBe(403);
      expect(await guard(s.agent, s.orgA)).toBeNull();
    });
  });

  it('ticket visibility counts the key only for its org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await visibility(s.agent, s.orgB, s.ticketB)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.orgB,
      });
      expect(await visibility(s.agent, s.orgA, s.ticketA)).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.orgA,
      });
    });
  });

  it("an unscoped visibility check counts the key in the ticket's org, not the asker's home org", async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      // users.org_id (the home org) of the agent is org A, the key's org; the
      // ticket is in org B. With no scope the asker sees both orgs, and the
      // key is still checked against the ticket's org.
      expect(await preflightAccess(s.agent, 'helpdesk.ticket', s.ticketB)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.orgB,
      });
      expect(await preflightAccess(s.agent, 'helpdesk.ticket', s.ticketA)).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.orgA,
      });
    });
  });

  it('removing the holder from the org revokes the key there and nowhere else', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      // A second key of the same user, for org B, is not touched by the
      // removal from org A.
      await s.addKey(s.agent, s.orgB);
      await revokeOrgMembership(s.agent, s.orgA, tx as never);
      const rows = (await tx.execute(sql`
        select org_id, revoked_at is not null as revoked
          from helpdesk_agent_api_keys where bbb_user_id = ${s.agent} order by revoked`)) as unknown as Array<{
        org_id: string;
        revoked: boolean;
      }>;
      expect(rows).toEqual([
        { org_id: s.orgB, revoked: false },
        { org_id: s.orgA, revoked: true },
      ]);
      expect(await userHoldsActiveHelpdeskAgentKey(s.agent, s.orgB)).toBe(true);
    });
  });

  it('deleting the account revokes every helpdesk agent key it holds', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      await s.addKey(s.agent, s.orgB);
      const actor = await s.makeUser('actor');
      await softDeleteUser({ targetUserId: s.agent, actorUserId: actor, actorIsSuperuser: true });
      const rows = (await tx.execute(sql`
        select count(*)::int as live from helpdesk_agent_api_keys
         where bbb_user_id = ${s.agent} and revoked_at is null`)) as unknown as Array<{ live: number }>;
      expect(rows[0]?.live).toBe(0);
    });
  });

  it('unified activity counts the key only for its org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await activityCount(s.agent, s.orgB, s.ticketB)).toBe(0);
      expect(await activityCount(s.agent, s.orgA, s.ticketA)).toBe(1);
    });
  });

  it('a key for an org does not count again after its holder is removed from that org and added back', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await guard(s.agent, s.orgA)).toBeNull();

      // Removal goes through revokeOrgMembership, which already clears the
      // API keys pinned to the org so a re-added member starts from what the
      // admin chooses then.
      await revokeOrgMembership(s.agent, s.orgA, tx as never);
      await s.joinAsMember(s.agent, s.orgA);

      expect(await userHoldsActiveHelpdeskAgentKey(s.agent, s.orgA)).toBe(false);
      expect(await guard(s.agent, s.orgA)).toBe(403);
      expect(await visibility(s.agent, s.orgA, s.ticketA)).toMatchObject({ allowed: false });
      expect(await activityCount(s.agent, s.orgA, s.ticketA)).toBe(0);
    });
  });

  it('a key with no org counts in no org', async () => {
    await inTx(async (tx) => {
      // A database where the 0429 backfill left unbound keys keeps org_id
      // nullable. DDL is transactional, so this is rolled back too.
      await tx.execute(sql`alter table helpdesk_agent_api_keys alter column org_id drop not null`);
      const s = await seed(tx);
      const solo = await s.makeUser('solo');
      await s.joinAsMember(solo, s.orgA);
      await s.addKey(solo, null);

      expect(await guard(solo, s.orgA)).toBe(403);
      expect(await visibility(solo, s.orgA, s.ticketA)).toMatchObject({ allowed: false, reason: 'not_project_member' });
      expect(await activityCount(solo, s.orgA, s.ticketA)).toBe(0);
    });
  });
});
