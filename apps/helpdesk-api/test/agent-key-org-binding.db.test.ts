import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import postgres from 'postgres';
import argon2 from 'argon2';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createErrorHandler } from '@bigbluebam/logging';

// A helpdesk agent key (hdag_) is issued for one org
// (helpdesk_agent_api_keys.org_id, migration 0429). Against a real,
// migrated Postgres, every way a key is used in helpdesk-api honours it:
//   - routes/agent.routes.ts requireAgentAuth (GET /tickets): a key for org
//     A is refused when the request names org B with X-Org-Id next to the
//     key user's own Bam session cookie, and works in A;
//   - with no cookie, a key acts in its own org, not the user's default;
//   - the Bam-proxied path (X-Internal-Token) counts a member's key only
//     for the org it was issued for;
//   - lib/agent-auth.ts requireAgentAuth (the dedupe route) the same;
//   - lib/helpdesk-admin-auth.ts: an admin's key administers its own org
//     only;
//   - a key with no org (a pre-0429 key the backfill could not bind) works
//     in no org.
// Every case runs in a transaction that is rolled back. Skips only when no
// DATABASE_URL is set or the database is unreachable.

const INTERNAL_SECRET = 'internal-secret-for-tests-0123456789';

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://unused',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    HELPDESK_URL: 'http://localhost:8080',
    CORS_ORIGIN: 'http://localhost:8080',
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
    INTERNAL_HELPDESK_SECRET: 'internal-secret-for-tests-0123456789',
  },
}));
vi.mock('../src/services/realtime.js', () => ({
  broadcastTicketMessage: vi.fn(async () => {}),
  broadcastTicketStatusChanged: vi.fn(async () => {}),
  broadcastTicketUpdated: vi.fn(async () => {}),
}));

const holder = vi.hoisted(() => ({ tx: null as null | Record<string, unknown> }));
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

import { requireAgentAuth as requireAgentAuthLib, verifiedAgentKeyOrgId } from '../src/lib/agent-auth.js';
import { requireHelpdeskAdmin } from '../src/lib/helpdesk-admin-auth.js';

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

let app: FastifyInstance;

beforeAll(async () => {
  const { default: agentRoutes } = await import('../src/routes/agent.routes.js');
  app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ serviceName: 'helpdesk-api' }));
  await app.register(cookie, { secret: 'a'.repeat(32) });
  await app.register(agentRoutes, { prefix: '/helpdesk/agents' });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await client?.end({ timeout: 5 });
});

class Rollback extends Error {}

type Tx = postgres.TransactionSql;

async function inTx(fn: (tx: Tx) => Promise<void>) {
  if (!client) throw new Error('no database');
  const ddb = drizzle(client);
  try {
    await ddb.transaction(async (dtx) => {
      holder.tx = dtx as unknown as Record<string, unknown>;
      // The raw client inside drizzle's transaction is the same connection
      // (max: 1), so plain tagged-template inserts land in the same tx.
      const raw = (dtx as unknown as { session: { client: Tx } }).session.client;
      await fn(raw);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    holder.tx = null;
  }
}

const GROUP = {
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333',
} as const;

function tag(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** The id of the single row an INSERT ... RETURNING id gave back. */
function idOf(rows: ReadonlyArray<Record<string, unknown>>): string {
  const id = rows[0]?.id;
  if (typeof id !== 'string') throw new Error('insert returned no row');
  return id;
}

async function makeOrg(tx: Tx, t: string, label: string): Promise<string> {
  return idOf(await tx`
    insert into organizations (name, slug) values (${`Org ${label} ${t}`}, ${`ako-${label}-${t}`}) returning id`);
}

async function makeUser(tx: Tx, homeOrg: string, name: string, t: string): Promise<string> {
  return idOf(await tx`
    insert into users (org_id, email, display_name)
    values (${homeOrg}, ${`${name}-${t}@example.com`}, ${name}) returning id`);
}

async function joinOrg(tx: Tx, userId: string, orgId: string, role: keyof typeof GROUP, isDefault: boolean) {
  await tx`
    insert into organization_memberships (user_id, org_id, is_default)
    values (${userId}, ${orgId}, ${isDefault})`;
  await tx`
    insert into account_group_memberships (user_id, group_id, scope_type, scope_id)
    values (${userId}, ${GROUP[role]}, 'org', ${orgId}) on conflict do nothing`;
}

async function makeKey(tx: Tx, userId: string, orgId: string | null): Promise<string> {
  const token = `hdag_${tag()}${tag()}${tag()}`;
  const hash = await argon2.hash(token);
  await tx`
    insert into helpdesk_agent_api_keys (bbb_user_id, org_id, name, key_hash, key_prefix)
    values (${userId}, ${orgId}, 'test key', ${hash}, ${token.slice(0, 8)})`;
  return token;
}

async function makeSession(tx: Tx, userId: string, t: string): Promise<string> {
  const id = `ako_${t}_${tag()}`;
  await tx`insert into sessions (id, user_id, expires_at) values (${id}, ${userId}, now() + interval '1 day')`;
  return id;
}

async function makeTicket(tx: Tx, orgId: string, t: string, subject: string): Promise<string> {
  const project = idOf(await tx`
    insert into projects (org_id, name, slug) values (${orgId}, 'Support', ${`ako-p-${tag()}`}) returning id`);
  const hdUser = idOf(await tx`
    insert into helpdesk_users (org_id, email, display_name, password_hash)
    values (${orgId}, ${`c-${tag()}-${t}@example.com`}, 'Customer', 'x') returning id`);
  return idOf(await tx`
    insert into tickets (helpdesk_user_id, subject, description, project_id)
    values (${hdUser}, ${subject}, 'Body', ${project}) returning id`);
}

/**
 * Org A and org B. `agent` is a plain Member of both, B is their default
 * membership, and their only key was issued for A. `admin` is an admin of
 * both with a key for A. One ticket per org.
 */
async function seed(tx: Tx) {
  const t = tag();
  const orgA = await makeOrg(tx, t, 'a');
  const orgB = await makeOrg(tx, t, 'b');
  const agent = await makeUser(tx, orgA, 'agent', t);
  await joinOrg(tx, agent, orgA, 'member', false);
  await joinOrg(tx, agent, orgB, 'member', true);
  const agentKey = await makeKey(tx, agent, orgA);
  const agentSession = await makeSession(tx, agent, t);
  const admin = await makeUser(tx, orgA, 'admin', t);
  await joinOrg(tx, admin, orgA, 'admin', true);
  await joinOrg(tx, admin, orgB, 'admin', false);
  const adminKey = await makeKey(tx, admin, orgA);
  const ticketA = await makeTicket(tx, orgA, t, 'Ticket in A');
  const ticketB = await makeTicket(tx, orgB, t, 'Ticket in B');
  return { orgA, orgB, agent, agentKey, agentSession, admin, adminKey, ticketA, ticketB, t };
}

async function listTickets(headers: Record<string, string>) {
  const res = await app.inject({ method: 'GET', url: '/helpdesk/agents/tickets', headers });
  const body = res.json() as { data?: Array<{ id: string }>; error?: { code: string } };
  return { status: res.statusCode, ids: (body.data ?? []).map((r) => r.id), code: body.error?.code };
}

interface FakeReply {
  statusCode: number | null;
  body: unknown;
  status(code: number): FakeReply;
  send(body: unknown): FakeReply;
}

function fakeReply(): FakeReply {
  return {
    statusCode: null,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

function fakeRequest(opts: {
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  tenantOrgId?: string | null;
}): FastifyRequest {
  return {
    id: 'req-test',
    headers: opts.headers ?? {},
    cookies: opts.cookies ?? {},
    tenantContext: opts.tenantOrgId ? { orgId: opts.tenantOrgId } : undefined,
    log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  } as unknown as FastifyRequest;
}

describe.skipIf(!reachable)('helpdesk agent key bound to its org (helpdesk-api)', () => {
  it('a key for org A is refused in org B with the key user cookie and X-Org-Id: B', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const res = await listTickets({
        'x-agent-key': s.agentKey,
        cookie: `session=${s.agentSession}`,
        'x-org-id': s.orgB,
      });
      expect(res.status).toBe(403);
      expect(res.ids).not.toContain(s.ticketB);
    });
  });

  it('the same key works in org A', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const res = await listTickets({
        'x-agent-key': s.agentKey,
        cookie: `session=${s.agentSession}`,
        'x-org-id': s.orgA,
      });
      expect(res.status).toBe(200);
      expect(res.ids).toEqual([s.ticketA]);
    });
  });

  it('with no cookie the key acts in its own org, not the user default org', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const res = await listTickets({ 'x-agent-key': s.agentKey });
      expect(res.status).toBe(200);
      expect(res.ids).toEqual([s.ticketA]);
    });
  });

  it('the Bam-proxied path counts a member key only for the org it was issued for', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const proxied = (orgId: string) =>
        listTickets({
          'x-internal-token': INTERNAL_SECRET,
          'x-acting-user-id': s.agent,
          'x-acting-org-id': orgId,
        });
      expect((await proxied(s.orgB)).status).toBe(403);
      const inA = await proxied(s.orgA);
      expect(inA.status).toBe(200);
      expect(inA.ids).toEqual([s.ticketA]);
    });
  });

  it('lib/agent-auth requireAgentAuth (dedupe route) refuses org B and passes org A', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const inB = fakeRequest({
        headers: { 'x-agent-key': s.agentKey, 'x-org-id': s.orgB },
        cookies: { session: s.agentSession },
      });
      const replyB = fakeReply();
      await requireAgentAuthLib(inB, replyB as unknown as FastifyReply);
      expect(replyB.statusCode).toBe(403);
      expect(verifiedAgentKeyOrgId(inB)).toBeNull();

      const inA = fakeRequest({
        headers: { 'x-agent-key': s.agentKey, 'x-org-id': s.orgA },
        cookies: { session: s.agentSession },
      });
      const replyA = fakeReply();
      await requireAgentAuthLib(inA, replyA as unknown as FastifyReply);
      expect(replyA.statusCode).toBeNull();
      expect(verifiedAgentKeyOrgId(inA)).toBe(s.orgA);
    });
  });

  it('an admin key administers its own org only', async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      const inB = fakeRequest({ headers: { 'x-agent-key': s.adminKey }, tenantOrgId: s.orgB });
      const replyB = fakeReply();
      await requireHelpdeskAdmin(inB, replyB as unknown as FastifyReply);
      expect(replyB.statusCode).toBe(403);

      const inA = fakeRequest({ headers: { 'x-agent-key': s.adminKey }, tenantOrgId: s.orgA });
      const replyA = fakeReply();
      await requireHelpdeskAdmin(inA, replyA as unknown as FastifyReply);
      expect(replyA.statusCode).toBeNull();
      expect(inA.helpdeskAdmin?.orgId).toBe(s.orgA);
    });
  });

  it("an admin key with no X-Org-Slug acts in the key's org, not the user's default org", async () => {
    await inTx(async (tx) => {
      const s = await seed(tx);
      // An admin of both orgs whose default membership is B; their key is for A.
      const admin2 = await makeUser(tx, s.orgB, 'admin2', s.t);
      await joinOrg(tx, admin2, s.orgA, 'admin', false);
      await joinOrg(tx, admin2, s.orgB, 'admin', true);
      const key = await makeKey(tx, admin2, s.orgA);

      const req = fakeRequest({ headers: { 'x-agent-key': key } });
      const reply = fakeReply();
      await requireHelpdeskAdmin(req, reply as unknown as FastifyReply);
      expect(reply.statusCode).toBeNull();
      expect(req.helpdeskAdmin?.orgId).toBe(s.orgA);
    });
  });

  it('an admin key with no org administers no org', async () => {
    await inTx(async (tx) => {
      await tx`alter table helpdesk_agent_api_keys alter column org_id drop not null`;
      const s = await seed(tx);
      const unboundAdmin = await makeUser(tx, s.orgA, 'unbound-admin', s.t);
      await joinOrg(tx, unboundAdmin, s.orgA, 'admin', true);
      const key = await makeKey(tx, unboundAdmin, null);

      for (const tenantOrgId of [null, s.orgA]) {
        const req = fakeRequest({ headers: { 'x-agent-key': key }, tenantOrgId });
        const reply = fakeReply();
        await requireHelpdeskAdmin(req, reply as unknown as FastifyReply);
        expect(reply.statusCode).toBe(403);
        expect((reply.body as { error: { code: string } }).error.code).toBe('AGENT_KEY_NO_ORG');
        expect(req.helpdeskAdmin).toBeUndefined();
      }
    });
  });

  it('a key with no org works in no org', async () => {
    await inTx(async (tx) => {
      // A database where the 0429 backfill left unbound keys keeps org_id
      // nullable. DDL is transactional, so this is rolled back too.
      await tx`alter table helpdesk_agent_api_keys alter column org_id drop not null`;
      const s = await seed(tx);
      const solo = await makeUser(tx, s.orgA, 'solo', s.t);
      await joinOrg(tx, solo, s.orgA, 'member', true);
      const unboundKey = await makeKey(tx, solo, null);
      const soloSession = await makeSession(tx, solo, s.t);

      expect((await listTickets({ 'x-agent-key': unboundKey })).status).toBe(403);
      expect(
        (await listTickets({ 'x-agent-key': unboundKey, cookie: `session=${soloSession}`, 'x-org-id': s.orgA }))
          .status,
      ).toBe(403);
      expect(
        (
          await listTickets({
            'x-internal-token': INTERNAL_SECRET,
            'x-acting-user-id': solo,
            'x-acting-org-id': s.orgA,
          })
        ).status,
      ).toBe(403);
    });
  });
});
