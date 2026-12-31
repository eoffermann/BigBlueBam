import { afterAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';

// POST /v1/visibility/can_access with the real visibility service against a
// real, migrated Postgres. Every case runs in a transaction that is rolled
// back. Skips only when no DATABASE_URL is set or the database is
// unreachable.
//
// Naming another user as asker only narrows: the answer is allowed only if
// the caller and the asker can both see the entity, and an entity the
// caller cannot see is not_found.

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
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn() }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));

import visibilityRoutes from '../src/routes/visibility.routes.js';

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
} as const;

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const org = await one(tx, sql`insert into organizations (name, slug) values (${`Vis ${tag}`}, ${`vis-${tag}`}) returning id`);
  const makeUser = async (name: string, role: keyof typeof GROUP, kind = 'human', createdBy: string | null = null) => {
    const id = await one(
      tx,
      sql`insert into users (org_id, email, display_name, kind, created_by)
          values (${org}, ${`${name}-${tag}@example.com`}, ${name}, ${kind}::actor_type, ${createdBy}) returning id`,
    );
    await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${org})`);
    await tx.execute(sql`
      insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
      values (${id}, ${GROUP[role]}, 'org', ${org}) on conflict do nothing`);
    return id;
  };
  const owner = await makeUser('owner', 'owner');
  const member = await makeUser('member', 'member');
  const agent = await makeUser('agent', 'member', 'agent', owner);
  const project = async (name: string, members: string[]) => {
    const id = await one(
      tx,
      sql`insert into projects (org_id, name, slug) values (${org}, ${name}, ${`${name}-${tag}`}) returning id`,
    );
    for (const m of members) {
      await tx.execute(sql`insert into project_memberships (project_id, user_id) values (${id}, ${m})`);
    }
    return id;
  };
  return {
    org,
    owner,
    member,
    agent,
    ownerOnly: await project('owner-only', []),
    agentOnly: await project('agent-only', [agent]),
    memberOnly: await project('member-only', [member]),
    shared: await project('shared', [agent, member]),
  };
}

async function ask(org: string, caller: string, asker: string, entityId: string) {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = { id: caller, active_org_id: org };
  });
  await app.register(visibilityRoutes);
  await app.ready();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/visibility/can_access',
      payload: { asker_user_id: asker, entity_type: 'bam.project', entity_id: entityId },
    });
    expect(res.statusCode).toBe(200);
    return res.json().data as Record<string, unknown>;
  } finally {
    await app.close();
  }
}

describe.skipIf(!reachable)('can_access with another user as asker (real Postgres)', () => {
  it('denies a member asking about an owner-only project with asker=owner, as not_found', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await ask(s.org, s.member, s.owner, s.ownerOnly)).toEqual({ allowed: false, reason: 'not_found' });
    });
  });

  it('answers the asker own call as before', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await ask(s.org, s.owner, s.owner, s.ownerOnly)).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.org,
      });
      expect(await ask(s.org, s.member, s.member, s.ownerOnly)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.org,
      });
    });
  });

  it('gives an agent acting for a member the intersection of both views', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await ask(s.org, s.agent, s.member, s.shared)).toMatchObject({ allowed: true, reason: 'ok' });
      expect(await ask(s.org, s.agent, s.member, s.agentOnly)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.org,
      });
      expect(await ask(s.org, s.agent, s.member, s.memberOnly)).toEqual({ allowed: false, reason: 'not_found' });
    });
  });
});
