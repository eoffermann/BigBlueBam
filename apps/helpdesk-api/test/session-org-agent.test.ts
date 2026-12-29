import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createErrorHandler } from '@bigbluebam/logging';

// Agent routes that accept a Bam session cookie next to an agent key scope
// tickets to the session's org (#518). The org must follow the same order as
// apps/api and the other services: X-Org-Id (member only, else 403), then
// sessions.active_org_id (Bam's switch-org), then the default membership,
// then the first, then users.org_id. Exercised through GET /tickets with the
// real route and agent-key check; only the database (and argon2) is mocked.

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://test:test@localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    HELPDESK_URL: 'http://localhost:8080',
    CORS_ORIGIN: 'http://localhost:8080',
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
  },
}));
vi.mock('argon2', () => ({ default: { verify: vi.fn(async () => true), hash: vi.fn() } }));
vi.mock('../src/services/realtime.js', () => ({
  broadcastTicketMessage: vi.fn(async () => {}),
  broadcastTicketStatusChanged: vi.fn(async () => {}),
  broadcastTicketUpdated: vi.fn(async () => {}),
}));

const HOME_ORG = '11111111-1111-4111-8111-111111111111'; // default membership
const OTHER_ORG = '22222222-2222-4222-8222-222222222222'; // second membership
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333'; // not a member
const KEY_ORG = '55555555-5555-4555-8555-555555555555'; // the agent key user's org
const USER_ID = '44444444-4444-4444-8444-444444444444';
const AGENT_USER_ID = '66666666-6666-4666-8666-666666666666';

const { state } = vi.hoisted(() => ({
  state: {
    sessionOrg: null as string | null,
    memberships: [] as { org_id: string; is_default: boolean }[],
    ticketWhere: [] as unknown[],
  },
}));

// Literal SQL text of a drizzle sql`` object.
function sqlText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map((c) => {
      const v = (c as { value?: unknown }).value;
      return Array.isArray(v) ? v.join('') : '';
    })
    .join('?');
}

// db.select: the agent-key candidates (ends in .limit), the agent user's
// org (.limit after .where on users) and the ticket list (ends in .orderBy,
// whose .where condition is recorded).
function selectChain() {
  let whereArg: unknown;
  const c: Record<string, unknown> = {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: (w: unknown) => {
      whereArg = w;
      return c;
    },
    limit: async () => [
      {
        id: 'key',
        bbb_user_id: AGENT_USER_ID,
        key_hash: 'hash',
        expires_at: null,
        revoked_at: null,
        user_is_active: true,
        org_id: KEY_ORG,
      },
    ],
    orderBy: async () => {
      state.ticketWhere.push(whereArg);
      return [];
    },
  };
  return c;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => selectChain(),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    execute: async (q: unknown) => {
      const text = sqlText(q);
      if (text.includes('FROM sessions')) {
        return [
          {
            user_id: USER_ID,
            display_name: 'U',
            org_id: HOME_ORG,
            active_org_id: state.sessionOrg,
          },
        ];
      }
      if (text.includes('organization_memberships')) return state.memberships;
      return [];
    },
  },
  connection: { end: vi.fn() },
}));

const dialect = new PgDialect();
function scopedOrg(): unknown {
  const where = state.ticketWhere.at(-1);
  if (!where) return undefined;
  // The list is always filtered by projects.org_id = <org>; it is the
  // condition's only UUID parameter.
  const { params } = dialect.sqlToQuery(where as never);
  return params.find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/.test(p));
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
  await app.close();
});

beforeEach(() => {
  state.sessionOrg = null;
  state.ticketWhere.length = 0;
  state.memberships = [
    { org_id: HOME_ORG, is_default: true },
    { org_id: OTHER_ORG, is_default: false },
  ];
});

const headers = { 'x-agent-key': 'hdag_abcdefghijkl', cookie: 'session=web' };

async function listTickets(extra: Record<string, string> = {}) {
  return app.inject({ method: 'GET', url: '/helpdesk/agents/tickets', headers: { ...headers, ...extra } });
}

describe('helpdesk agent routes: Bam session org order (#518)', () => {
  it("scopes to the session's active org over the default membership", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('scopes to the default membership with no session org', async () => {
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it('prefers the default membership over users.org_id', async () => {
    state.memberships = [
      { org_id: HOME_ORG, is_default: false },
      { org_id: OTHER_ORG, is_default: true },
    ];
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('falls back to the default membership when the session org is not a membership', async () => {
    state.sessionOrg = STRANGER_ORG;
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it('lets X-Org-Id choose a member org over the session org', async () => {
    state.sessionOrg = HOME_ORG;
    const res = await listTickets({ 'x-org-id': OTHER_ORG });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('returns 403 for an X-Org-Id the user is not a member of', async () => {
    const res = await listTickets({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(state.ticketWhere).toHaveLength(0);
  });

  it('uses users.org_id when the user has no memberships yet', async () => {
    state.memberships = [];
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });
});
