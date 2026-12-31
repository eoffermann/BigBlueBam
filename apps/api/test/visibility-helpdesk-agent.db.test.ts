import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';

// helpdesk.ticket visibility against a real, migrated Postgres. Every case
// runs in a transaction that is rolled back. Skips only when no
// DATABASE_URL is set or the database is unreachable.
//
// Helpdesk agents (org owner, org admin, SuperUser, or a member holding a
// live helpdesk agent key; packages/shared helpdesk-agent.ts) see a ticket
// linked to any project of the org. Anyone else needs a membership in the
// ticket's project. The single check (preflightAccess) and the bulk one
// (loadAskerVisibility().checkMany) give the same answer.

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
  viewer: '44444444-4444-4444-8444-444444444444',
} as const;

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const org = await one(tx, sql`insert into organizations (name, slug) values (${`Hd ${tag}`}, ${`hd-${tag}`}) returning id`);
  const makeUser = async (name: string, role: keyof typeof GROUP) => {
    const id = await one(
      tx,
      sql`insert into users (org_id, email, display_name) values (${org}, ${`${name}-${tag}@example.com`}, ${name}) returning id`,
    );
    await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${org})`);
    await tx.execute(sql`
      insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
      values (${id}, ${GROUP[role]}, 'org', ${org}) on conflict do nothing`);
    return id;
  };
  const addKey = async (userId: string, revoked: boolean) => {
    await tx.execute(sql`
      insert into helpdesk_agent_api_keys (bbb_user_id, org_id, name, key_hash, key_prefix, revoked_at)
      values (${userId}, ${org}, 'agent key', ${`hash-${tag}-${userId}`}, 'hdag_', ${revoked ? sql`now() - interval '1 day'` : null})`);
  };
  const owner = await makeUser('owner', 'owner');
  const keyHolder = await makeUser('agent', 'member');
  await addKey(keyHolder, false);
  const revokedKeyHolder = await makeUser('former-agent', 'member');
  await addKey(revokedKeyHolder, true);
  const plainMember = await makeUser('member', 'member');
  const viewerWithKey = await makeUser('viewer', 'viewer');
  await addKey(viewerWithKey, false);
  // A key whose expires_at has passed (not revoked).
  const expiredKeyHolder = await makeUser('lapsed-agent', 'member');
  await tx.execute(sql`
    insert into helpdesk_agent_api_keys (bbb_user_id, org_id, name, key_hash, key_prefix, expires_at)
    values (${expiredKeyHolder}, ${org}, 'agent key', ${`hash-${tag}-${expiredKeyHolder}`}, 'hdag_', now() - interval '1 hour')`);
  // A Viewer who is a member of the ticket's project.
  const viewerProjectMember = await makeUser('viewer-pm', 'viewer');
  const projectMember = await makeUser('pm', 'member');

  const project = await one(
    tx,
    sql`insert into projects (org_id, name, slug) values (${org}, 'Support', ${`hd-p-${tag}`}) returning id`,
  );
  await tx.execute(sql`insert into project_memberships (project_id, user_id) values (${project}, ${projectMember})`);
  await tx.execute(sql`insert into project_memberships (project_id, user_id) values (${project}, ${viewerProjectMember})`);
  const hdUser = await one(
    tx,
    sql`insert into helpdesk_users (email, display_name, password_hash) values (${`c-${tag}@example.com`}, 'Customer', 'x') returning id`,
  );
  const ticket = await one(
    tx,
    sql`insert into tickets (helpdesk_user_id, subject, description, project_id)
        values (${hdUser}, 'Printer', 'It is on fire', ${project}) returning id`,
  );
  return {
    org, owner, keyHolder, revokedKeyHolder, expiredKeyHolder, plainMember, viewerWithKey,
    viewerProjectMember, projectMember, ticket,
  };
}

/** The single and the bulk answer for one asker; they must agree. */
async function both(asker: string, org: string, ticket: string) {
  const single = await preflightAccess(asker, 'helpdesk.ticket', ticket, { scopeOrgId: org });
  const view = await loadAskerVisibility(asker, org);
  const [bulk] = view ? await view.checkMany([{ entity_type: 'helpdesk.ticket', entity_id: ticket }]) : [undefined];
  expect(bulk).toEqual(single);
  return single;
}

describe.skipIf(!reachable)('helpdesk.ticket visibility for helpdesk agents (real Postgres)', () => {
  it('lets a member with a live helpdesk agent key see a ticket in a project they are not in', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.keyHolder, s.org, s.ticket)).toEqual({ allowed: true, reason: 'ok', entity_org_id: s.org });
    });
  });

  it('denies a plain member outside the project', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.plainMember, s.org, s.ticket)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.org,
      });
    });
  });

  it('lets an org owner see it', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.owner, s.org, s.ticket)).toMatchObject({ allowed: true, reason: 'ok' });
    });
  });

  it('still lets a project member see it', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.projectMember, s.org, s.ticket)).toMatchObject({ allowed: true, reason: 'ok' });
    });
  });

  it('does not count a revoked key, or a key held by a viewer', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const asker of [s.revokedKeyHolder, s.viewerWithKey]) {
        expect(await both(asker, s.org, s.ticket)).toMatchObject({ allowed: false, reason: 'not_project_member' });
      }
    });
  });

  it('does not count a key whose expires_at has passed', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.expiredKeyHolder, s.org, s.ticket)).toEqual({
        allowed: false,
        reason: 'not_project_member',
        entity_org_id: s.org,
      });
    });
  });

  it('still lets a Viewer who is a member of the project see a linked ticket', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      expect(await both(s.viewerProjectMember, s.org, s.ticket)).toEqual({
        allowed: true,
        reason: 'ok',
        entity_org_id: s.org,
      });
    });
  });
});
