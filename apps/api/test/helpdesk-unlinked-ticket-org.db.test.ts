import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';

// A helpdesk ticket with no project belongs to the org of the customer who
// opened it (helpdesk_users.org_id). Against a real, migrated Postgres, every
// case in a rolled-back transaction: a member of another org gets not_found
// from the visibility service and no rows from the unified activity view,
// by entity or by actor. Skips only when no DATABASE_URL is set or the
// database is unreachable.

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

import { preflightAccess } from '../src/services/visibility.service.js';
import { queryByActor, queryByEntity } from '../src/services/activity-unified.service.js';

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

const GROUP = {
  owner: '11111111-1111-4111-8111-111111111111',
  member: '33333333-3333-4333-8333-333333333333',
  guest: '55555555-5555-4555-8555-555555555555',
} as const;

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const orgA = await one(tx, sql`insert into organizations (name, slug) values (${`A ${tag}`}, ${`ua-${tag}`}) returning id`);
  const orgB = await one(tx, sql`insert into organizations (name, slug) values (${`B ${tag}`}, ${`ub-${tag}`}) returning id`);
  const makeUser = async (
    name: string,
    memberships: [[string, keyof typeof GROUP], ...Array<[string, keyof typeof GROUP]>],
  ) => {
    const homeOrg = memberships[0][0];
    const id = await one(
      tx,
      sql`insert into users (org_id, email, display_name) values (${homeOrg}, ${`${name}-${tag}@example.com`}, ${name}) returning id`,
    );
    for (const [org, role] of memberships) {
      await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${org})`);
      await tx.execute(sql`
        insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
        values (${id}, ${GROUP[role]}, 'org', ${org}) on conflict do nothing`);
    }
    return id;
  };
  const memberA = await makeUser('member-a', [[orgA, 'member']]);
  const guestA = await makeUser('guest-a', [[orgA, 'guest']]);
  // Works in both orgs; a member of A can name them as the actor.
  const agentBoth = await makeUser('agent-both', [[orgB, 'owner'], [orgA, 'member']]);

  const customerB = await one(
    tx,
    sql`insert into helpdesk_users (org_id, email, display_name, password_hash)
        values (${orgB}, ${`cb-${tag}@example.com`}, 'Customer B', 'x') returning id`,
  );
  const ticketB = await one(
    tx,
    sql`insert into tickets (helpdesk_user_id, subject, description)
        values (${customerB}, 'Billing question', 'Org B customer') returning id`,
  );
  await tx.execute(sql`
    insert into ticket_activity_log (ticket_id, actor_type, actor_id, action, details)
    values (${ticketB}, 'agent', ${agentBoth}, 'ticket.replied', '{"note":"reply in org B"}'::jsonb)`);
  return { orgA, orgB, memberA, guestA, agentBoth, ticketB };
}

describe.skipIf(!reachable)('helpdesk ticket with no project, seen from another org (real Postgres)', () => {
  it('is not_found for a member or guest of another org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const asker of [s.memberA, s.guestA]) {
        expect(await preflightAccess(asker, 'helpdesk.ticket', s.ticketB, { scopeOrgId: s.orgA })).toEqual({
          allowed: false,
          reason: 'not_found',
        });
      }
    });
  });

  it('is visible in its own org, labelled with that org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await preflightAccess(s.agentBoth, 'helpdesk.ticket', s.ticketB, { scopeOrgId: s.orgB })).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.orgB,
      });
    });
  });

  it('shows none of its activity to another org, by entity or by actor', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const byEntity = await queryByEntity({
        caller: { user_id: s.memberA, active_org_id: s.orgA },
        entity_type: 'helpdesk.ticket',
        entity_id: s.ticketB,
      });
      expect(byEntity.data).toEqual([]);
      const byActor = await queryByActor({
        caller: { user_id: s.guestA, active_org_id: s.orgA },
        actor_id: s.agentBoth,
      });
      expect(byActor.data.filter((r) => r.entity_id === s.ticketB)).toEqual([]);
    });
  });
});
