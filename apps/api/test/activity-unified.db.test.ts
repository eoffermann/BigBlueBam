import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';

// The unified activity visibility gate against a real, migrated Postgres
// (CI's test job and the local suite apply every migration first). The
// service's queries run inside a transaction that is rolled back. Skips only
// when no DATABASE_URL is set or the database is unreachable.
//
// Org owner/admin is decided by the org-scope account_group_memberships row
// (organization_memberships.role was dropped in 0159), so an org admin with
// no project membership sees project activity, and a plain member does not.

const holder = vi.hoisted(() => ({
  tx: null as null | { execute: (q: SQL) => Promise<unknown> },
  user: null as null | Record<string, unknown>,
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = holder.user;
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', SESSION_SECRET: 'a'.repeat(32) },
}));
vi.mock('../src/db/index.js', () => ({
  db: {
    execute: (q: SQL) => {
      if (!holder.tx) throw new Error('no transaction');
      return holder.tx.execute(q);
    },
  },
  connection: { end: async () => undefined },
}));

import Fastify from 'fastify';
import { queryByActor, queryByEntity } from '../src/services/activity-unified.service.js';
import activityUnifiedRoutes from '../src/routes/activity-unified.routes.js';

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

const GROUP = {
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333',
} as const;

type Tx = { execute: (q: SQL) => Promise<unknown> };

async function inTx(fn: (tx: Tx) => Promise<void>) {
  if (!client) throw new Error('no database');
  const ddb = drizzle(client);
  try {
    await ddb.transaction(async (tx) => {
      holder.tx = tx;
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

async function seed(tx: Tx) {
  const tag = Math.random().toString(36).slice(2, 10);
  const org = await one(tx, sql`insert into organizations (name, slug) values (${`Act ${tag}`}, ${`act-${tag}`}) returning id`);
  const makeUser = async (name: string, role: keyof typeof GROUP) => {
    const id = await one(
      tx,
      sql`insert into users (org_id, email, display_name) values (${org}, ${`${name}-${tag}@example.com`}, ${name}) returning id`,
    );
    await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${id}, ${org})`);
    await tx.execute(sql`
      insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
      values (${id}, ${GROUP[role]}, 'org', ${org})
      on conflict do nothing`);
    return id;
  };
  const admin = await makeUser('admin', 'admin');
  const owner = await makeUser('owner', 'owner');
  const member = await makeUser('member', 'member');
  const projectMember = await makeUser('pm', 'member');
  const project = await one(
    tx,
    sql`insert into projects (org_id, name, slug) values (${org}, 'Act project', ${`act-p-${tag}`}) returning id`,
  );
  await tx.execute(sql`insert into project_memberships (project_id, user_id) values (${project}, ${projectMember})`);
  await tx.execute(sql`
    insert into activity_log (project_id, actor_id, action) values (${project}, ${projectMember}, 'project.updated')`);

  const hdUser = await one(
    tx,
    sql`insert into helpdesk_users (email, display_name, password_hash) values (${`c-${tag}@example.com`}, 'Customer', 'x') returning id`,
  );
  const ticket = await one(
    tx,
    sql`insert into tickets (helpdesk_user_id, subject, description, project_id)
        values (${hdUser}, 'Printer', 'It is on fire', ${project}) returning id`,
  );
  await tx.execute(sql`
    insert into ticket_activity_log (ticket_id, actor_type, action) values (${ticket}, 'system', 'ticket.created')`);

  // An admin of another org (B) who is only a plain member of this one.
  const orgB = await one(tx, sql`insert into organizations (name, slug) values (${`ActB ${tag}`}, ${`actb-${tag}`}) returning id`);
  const crossAdmin = await makeUser('cross-admin', 'member');
  await tx.execute(sql`insert into organization_memberships (user_id, org_id) values (${crossAdmin}, ${orgB})`);
  await tx.execute(sql`
    insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
    values (${crossAdmin}, ${GROUP.admin}, 'org', ${orgB})`);

  // A SuperUser with no membership in this org.
  const superuser = await one(
    tx,
    sql`insert into users (org_id, email, display_name, is_superuser)
        values (${orgB}, ${`su-${tag}@example.com`}, 'SU', true) returning id`,
  );
  return { org, orgB, admin, owner, member, projectMember, project, ticket, crossAdmin, superuser };
}

async function viaRoute(user: Record<string, unknown>, url: string) {
  holder.user = user;
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  await app.register(activityUnifiedRoutes);
  await app.ready();
  try {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    return res.json().data as Array<{ action: string }>;
  } finally {
    await app.close();
    holder.user = null;
  }
}

describe.skipIf(!reachable)('unified activity visibility gate (real Postgres)', () => {
  it('shows Bam project activity to an org admin and owner with no project membership', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      for (const caller of [s.admin, s.owner]) {
        const page = await queryByEntity({
          caller: { user_id: caller, active_org_id: s.org },
          entity_type: 'bam.project',
          entity_id: s.project,
        });
        expect(page.data.map((r) => r.action)).toEqual(['project.updated']);
      }
    });
  });

  it('shows Bam project activity to a project member and hides it from a plain member', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const seen = await queryByEntity({
        caller: { user_id: s.projectMember, active_org_id: s.org },
        entity_type: 'bam.project',
        entity_id: s.project,
      });
      expect(seen.data).toHaveLength(1);
      const hidden = await queryByEntity({
        caller: { user_id: s.member, active_org_id: s.org },
        entity_type: 'bam.project',
        entity_id: s.project,
      });
      expect(hidden.data).toHaveLength(0);
    });
  });

  it('applies the same org-admin rule to helpdesk tickets linked to a project', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const admin = await queryByEntity({
        caller: { user_id: s.admin, active_org_id: s.org },
        entity_type: 'helpdesk.ticket',
        entity_id: s.ticket,
      });
      expect(admin.data.map((r) => r.action)).toEqual(['ticket.created']);
      const member = await queryByEntity({
        caller: { user_id: s.member, active_org_id: s.org },
        entity_type: 'helpdesk.ticket',
        entity_id: s.ticket,
      });
      expect(member.data).toHaveLength(0);
    });
  });

  it('runs the by-actor query with the same gate', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const admin = await queryByActor({
        caller: { user_id: s.admin, active_org_id: s.org },
        actor_id: s.projectMember,
      });
      expect(admin.data.map((r) => r.action)).toEqual(['project.updated']);
      const member = await queryByActor({
        caller: { user_id: s.member, active_org_id: s.org },
        actor_id: s.projectMember,
      });
      expect(member.data).toHaveLength(0);
    });
  });

  it('does not treat an admin of another org as an admin here', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const bam = await queryByEntity({
        caller: { user_id: s.crossAdmin, active_org_id: s.org },
        entity_type: 'bam.project',
        entity_id: s.project,
      });
      expect(bam.data).toHaveLength(0);
      const ticket = await queryByEntity({
        caller: { user_id: s.crossAdmin, active_org_id: s.org },
        entity_type: 'helpdesk.ticket',
        entity_id: s.ticket,
      });
      expect(ticket.data).toHaveLength(0);
    });
  });

  it('treats a SuperUser viewing the org as its owner, through the route', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const su = { id: s.superuser, org_id: s.org, active_org_id: s.org, role: 'owner', is_superuser: true };
      const bam = await viaRoute(su, `/v1/activity/unified?entity_type=bam.project&entity_id=${s.project}`);
      expect(bam.map((r) => r.action)).toEqual(['project.updated']);
      const ticket = await viaRoute(su, `/v1/activity/unified?entity_type=helpdesk.ticket&entity_id=${s.ticket}`);
      expect(ticket.map((r) => r.action)).toEqual(['ticket.created']);
      // The same user without the SuperUser flag sees nothing.
      const plain = await viaRoute(
        { ...su, is_superuser: false },
        `/v1/activity/unified?entity_type=bam.project&entity_id=${s.project}`,
      );
      expect(plain).toHaveLength(0);
    });
  });
});
