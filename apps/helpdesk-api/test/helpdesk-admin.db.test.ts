import { afterAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';

// Helpdesk admin rules against a real, migrated Postgres (CI's test job and
// the local suite apply every migration before tests). Each case runs in a
// transaction that is rolled back. Skips only when no DATABASE_URL is set or
// the database is unreachable.
//
//  - requireHelpdeskAdmin's raw SQL (sessions, organization_memberships,
//    account_group_memberships -> permission_groups.legacy_role) resolves
//    the owner/admin role on the real schema.
//  - Migration 0404 leaves every helpdesk_settings row with a default
//    project of its own org and a default phase of that project.

const url = process.env.DATABASE_URL;
let sql: ReturnType<typeof postgres> | null = null;
let reachable = false;
if (url) {
  sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`select 1`;
    reachable = true;
  } catch {
    reachable = false;
  }
}

afterAll(async () => {
  await sql?.end({ timeout: 5 });
});

// The guard runs its queries through db.execute(sql`...`). Route them to
// the open test transaction.
const { current } = vi.hoisted(() => ({
  current: { tx: null as postgres.TransactionSql | null },
}));

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://unused',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
  },
}));

vi.mock('../src/db/index.js', () => {
  const dialect = new PgDialect();
  return {
    db: {
      execute: async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
        if (!current.tx) throw new Error('no open test transaction');
        const query = dialect.sqlToQuery(q);
        return current.tx.unsafe(query.sql, query.params as never[]);
      },
    },
    connection: { end: vi.fn() },
  };
});

vi.mock('../src/lib/agent-auth.js', () => ({
  verifyAgentApiKey: vi.fn(async () => null),
  requireAgentAuth: vi.fn(),
}));

import { requireHelpdeskAdmin } from '../src/lib/helpdesk-admin-auth.js';

class Rollback extends Error {}

async function inTx(fn: (tx: postgres.TransactionSql) => Promise<void>) {
  if (!sql) throw new Error('no database');
  try {
    await sql.begin(async (tx) => {
      current.tx = tx;
      try {
        await fn(tx);
      } finally {
        current.tx = null;
      }
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

function tag(): string {
  return Math.random().toString(36).slice(2, 10);
}

async function makeOrg(tx: postgres.TransactionSql): Promise<string> {
  const t = tag();
  const [org] = await tx`
    insert into organizations (name, slug) values (${`Org ${t}`}, ${`org-${t}`}) returning id`;
  return org!.id as string;
}

async function makeUser(tx: postgres.TransactionSql, homeOrg: string): Promise<string> {
  const t = tag();
  const [user] = await tx`
    insert into users (org_id, email, display_name)
    values (${homeOrg}, ${`u-${t}@example.com`}, 'User') returning id`;
  return user!.id as string;
}

async function joinOrg(
  tx: postgres.TransactionSql,
  userId: string,
  orgId: string,
  role: 'owner' | 'admin' | 'member',
  isDefault: boolean,
) {
  await tx`
    insert into organization_memberships (user_id, org_id, is_default)
    values (${userId}, ${orgId}, ${isDefault})`;
  const [group] = await tx`
    select id from permission_groups
    where is_builtin = true and legacy_role = ${role} and deleted_at is null
    limit 1`;
  await tx`
    insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
    values (${userId}, ${group!.id}, 'org', ${orgId})`;
}

async function makeSession(tx: postgres.TransactionSql, userId: string): Promise<string> {
  const id = `hd_admin_test_${tag()}`;
  await tx`
    insert into sessions (id, user_id, expires_at)
    values (${id}, ${userId}, now() + interval '1 day')`;
  return id;
}

interface FakeReply {
  statusCode: number | null;
  body: unknown;
  status(code: number): FakeReply;
  send(body: unknown): FakeReply;
}

async function runGuard(sessionId: string, requestedOrgId: string | null) {
  const request = {
    id: 'req-test',
    cookies: { session: sessionId },
    headers: {},
    tenantContext: { orgId: requestedOrgId },
    log: { warn: vi.fn() },
  } as unknown as Parameters<typeof requireHelpdeskAdmin>[0] & {
    helpdeskAdmin?: { orgId: string; role: string };
  };
  const reply: FakeReply = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
  await requireHelpdeskAdmin(request, reply as unknown as Parameters<typeof requireHelpdeskAdmin>[1]);
  return { status: reply.statusCode, admin: request.helpdeskAdmin };
}

describe.skipIf(!reachable)('helpdesk admin guard on the real schema', () => {
  it('an org admin is accepted in that org and the role comes from the org group', async () => {
    await inTx(async (tx) => {
      const orgA = await makeOrg(tx);
      const userId = await makeUser(tx, orgA);
      await joinOrg(tx, userId, orgA, 'admin', true);
      const sessionId = await makeSession(tx, userId);

      const res = await runGuard(sessionId, orgA);
      expect(res.status).toBeNull();
      expect(res.admin).toMatchObject({ orgId: orgA, role: 'admin' });

      const noHeader = await runGuard(sessionId, null);
      expect(noHeader.admin).toMatchObject({ orgId: orgA, role: 'admin' });
    });
  });

  it('a member gets 403, and the admin role counts only in the org where it is held', async () => {
    await inTx(async (tx) => {
      const orgA = await makeOrg(tx);
      const orgB = await makeOrg(tx);
      const userId = await makeUser(tx, orgA);
      await joinOrg(tx, userId, orgA, 'admin', true);
      await joinOrg(tx, userId, orgB, 'member', false);
      const sessionId = await makeSession(tx, userId);

      const res = await runGuard(sessionId, orgB);
      expect(res.status).toBe(403);
      expect(res.admin).toBeUndefined();
    });
  });

  it('memberships in a deleted org do not count', async () => {
    await inTx(async (tx) => {
      const orgA = await makeOrg(tx);
      const userId = await makeUser(tx, orgA);
      await joinOrg(tx, userId, orgA, 'owner', true);
      await tx`update organizations set deleted_at = now() where id = ${orgA}`;
      const sessionId = await makeSession(tx, userId);

      const res = await runGuard(sessionId, orgA);
      expect(res.status).toBe(403);
    });
  });
});

const migrationPath = fileURLToPath(
  new URL(
    '../../../infra/postgres/migrations/0404_helpdesk_settings_defaults_same_org.sql',
    import.meta.url,
  ),
);

describe.skipIf(!reachable)('migration 0404 helpdesk settings defaults (real Postgres)', () => {
  it('keeps each row default project and phase inside its own org', async () => {
    await inTx(async (tx) => {
      const orgA = await makeOrg(tx);
      const orgB = await makeOrg(tx);
      const orgC = await makeOrg(tx);
      const [projectA] = await tx`
        insert into projects (org_id, name, slug) values (${orgA}, 'A', ${`a-${tag()}`}) returning id`;
      const [projectA2] = await tx`
        insert into projects (org_id, name, slug) values (${orgA}, 'A2', ${`a2-${tag()}`}) returning id`;
      const [projectC] = await tx`
        insert into projects (org_id, name, slug) values (${orgC}, 'C', ${`c-${tag()}`}) returning id`;
      const [phaseA] = await tx`
        insert into phases (project_id, name, position) values (${projectA!.id}, 'Todo', 1) returning id`;
      const [phaseA2] = await tx`
        insert into phases (project_id, name, position) values (${projectA2!.id}, 'Todo', 1) returning id`;
      const [phaseC] = await tx`
        insert into phases (project_id, name, position) values (${projectC!.id}, 'Todo', 1) returning id`;

      // Org B row points at org A's project: both defaults are cleared.
      await tx`
        insert into helpdesk_settings (org_id, default_project_id, default_phase_id)
        values (${orgB}, ${projectA!.id}, ${phaseA!.id})`;
      // Org A row: in-org project, phase of a different project: phase cleared.
      await tx`
        insert into helpdesk_settings (org_id, default_project_id, default_phase_id)
        values (${orgA}, ${projectA!.id}, ${phaseA2!.id})`;
      // Org C row: in-org project and phase: untouched.
      await tx`
        insert into helpdesk_settings (org_id, default_project_id, default_phase_id)
        values (${orgC}, ${projectC!.id}, ${phaseC!.id})`;

      const body = readFileSync(migrationPath, 'utf8');
      await tx.unsafe(body);
      // Re-running is a no-op.
      await tx.unsafe(body);

      const rows = await tx`
        select org_id, default_project_id, default_phase_id
        from helpdesk_settings where org_id in (${orgA}, ${orgB}, ${orgC})`;
      const byOrg = new Map(rows.map((r) => [r.org_id as string, r]));
      expect(byOrg.get(orgB)).toMatchObject({ default_project_id: null, default_phase_id: null });
      expect(byOrg.get(orgA)).toMatchObject({ default_project_id: projectA!.id, default_phase_id: null });
      expect(byOrg.get(orgC)).toMatchObject({
        default_project_id: projectC!.id,
        default_phase_id: phaseC!.id,
      });
    });
  });
});
