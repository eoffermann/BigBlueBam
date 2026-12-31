import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createErrorHandler } from '@bigbluebam/logging';

// Agent routes scope tickets to an org. For an agent-key request that is
// the org the key was issued for (helpdesk_agent_api_keys.org_id, migration
// 0429): a Bam session cookie (its active org), the default membership and
// users.org_id never move it, X-Org-Id naming another org is refused with
// 403, and a key with no org works nowhere. The cookie still only refines
// the caller's identity when its user IS the key's user. Exercised through
// GET /tickets with the real route and agent-key check; only the database
// (and argon2) is mocked.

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

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const KEY_USER = '66666666-6666-4666-8666-666666666666'; // the agent key's user
const SOMEONE_ELSE = '44444444-4444-4444-8444-444444444444';

type Membership = { org_id: string; is_default: boolean };

const { state } = vi.hoisted(() => ({
  state: {
    cookieUser: '' as string,
    cookieUserActive: true,
    sessionOrg: null as string | null,
    memberships: {} as Record<string, Membership[]>,
    usersOrg: {} as Record<string, string>,
    // The org the agent key was issued for (helpdesk_agent_api_keys.org_id).
    keyOrg: null as string | null,
    ticketWhere: [] as unknown[],
  },
}));

const dialect = new PgDialect();
function textOf(q: unknown): string {
  return dialect.sqlToQuery(q as never).sql;
}
function paramsOf(q: unknown): unknown[] {
  return dialect.sqlToQuery(q as never).params;
}

// db.select: the agent-key candidates (end in .limit; the row carries the
// key's org, state.keyOrg) and the ticket list (ends in .orderBy, whose
// .where condition is recorded).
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
        bbb_user_id: KEY_USER,
        key_hash: 'hash',
        expires_at: null,
        revoked_at: null,
        user_is_active: true,
        org_id: state.keyOrg,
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
      const text = textOf(q);
      if (text.includes('has_agent_key')) {
        // lib/helpdesk-agent-access.ts loadHelpdeskAgentFacts(user, org):
        // the key user is a member (agent, holding the key) of each org in
        // their memberships, and of no other.
        const [userId, orgId] = [KEY_USER, paramsOf(q).find((p) => p !== KEY_USER) as string];
        const isMember = (state.memberships[userId] ?? []).some((m) => m.org_id === orgId);
        return [{ is_superuser: false, is_member: isMember, role: isMember ? 'member' : null, has_agent_key: true }];
      }
      if (text.includes('FROM sessions')) {
        if (!state.cookieUserActive && text.includes('is_active = true')) return [];
        return [
          {
            user_id: state.cookieUser,
            display_name: 'U',
            org_id: state.usersOrg[state.cookieUser],
            active_org_id: state.sessionOrg,
          },
        ];
      }
      if (text.includes('organization_memberships')) {
        const userId = paramsOf(q).find((p) => typeof p === 'string') as string;
        return state.memberships[userId] ?? [];
      }
      return [];
    },
  },
  connection: { end: vi.fn() },
}));

function scopedOrg(): unknown {
  const where = state.ticketWhere.at(-1);
  if (!where) return undefined;
  // The list is always filtered by projects.org_id = <org>; it is the
  // condition's only UUID parameter.
  return paramsOf(where).find((p) => typeof p === 'string' && /^[0-9a-f-]{36}$/.test(p));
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
  state.cookieUser = KEY_USER; // the human agent behind the key, signed in to Bam
  state.cookieUserActive = true;
  state.sessionOrg = null;
  state.ticketWhere.length = 0;
  state.memberships = {
    [KEY_USER]: [
      { org_id: HOME_ORG, is_default: true },
      { org_id: OTHER_ORG, is_default: false },
    ],
    [SOMEONE_ELSE]: [{ org_id: STRANGER_ORG, is_default: true }],
  };
  state.usersOrg = { [KEY_USER]: HOME_ORG, [SOMEONE_ELSE]: STRANGER_ORG };
  state.keyOrg = HOME_ORG;
});

const headers = { 'x-agent-key': 'hdag_abcdefghijkl', cookie: 'session=web' };

async function listTickets(extra: Record<string, string> = {}, base: Record<string, string> = headers) {
  return app.inject({ method: 'GET', url: '/helpdesk/agents/tickets', headers: { ...base, ...extra } });
}

describe('helpdesk agent routes: the org an agent-key request acts in', () => {
  // A helpdesk agent key is issued for one org (helpdesk_agent_api_keys
  // .org_id, migration 0429). The request acts in that org; neither the Bam
  // session cookie nor a default membership moves it, and X-Org-Id naming
  // any other org is refused (lib/helpdesk-agent-access.ts
  // authorizeAgentKeyOrg).
  it("acts in the key's org over the session's active org", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org with no session org", async () => {
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org when another membership is the default", async () => {
    state.memberships[KEY_USER] = [
      { org_id: HOME_ORG, is_default: false },
      { org_id: OTHER_ORG, is_default: true },
    ];
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("accepts X-Org-Id naming the key's org", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await listTickets({ 'x-org-id': HOME_ORG });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("refuses X-Org-Id naming another of the key user's orgs", async () => {
    state.sessionOrg = HOME_ORG;
    const res = await listTickets({ 'x-org-id': OTHER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(state.ticketWhere).toHaveLength(0);
  });

  it('returns 403 for an X-Org-Id the user is not a member of', async () => {
    const res = await listTickets({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(state.ticketWhere).toHaveLength(0);
  });

  it("ignores a cookie for someone other than the key's user, and its session org", async () => {
    state.cookieUser = SOMEONE_ELSE;
    state.sessionOrg = STRANGER_ORG;
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("cannot reach another user's org through X-Org-Id with their cookie", async () => {
    state.cookieUser = SOMEONE_ELSE;
    const res = await listTickets({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(state.ticketWhere).toHaveLength(0);
  });

  it('ignores the cookie of an inactive user', async () => {
    state.cookieUserActive = false;
    state.sessionOrg = OTHER_ORG;
    const res = await listTickets();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org over a stale users.org_id without a cookie", async () => {
    state.usersOrg[KEY_USER] = STRANGER_ORG; // stale users.org_id
    const res = await listTickets({}, { 'x-agent-key': 'hdag_abcdefghijkl' });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("refuses the key when its user is no longer a member of the key's org", async () => {
    state.memberships[KEY_USER] = [{ org_id: OTHER_ORG, is_default: true }];
    const res = await listTickets();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(state.ticketWhere).toHaveLength(0);
  });

  it('refuses a key that was not issued for an org', async () => {
    state.keyOrg = null;
    const res = await listTickets();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AGENT_KEY_NO_ORG');
    expect(state.ticketWhere).toHaveLength(0);
  });
});
