import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createErrorHandler } from '@bigbluebam/logging';

// GET /helpdesk/agents/tickets/:id/similar scopes to an org: for an
// agent-key request, the org the key was issued for
// (helpdesk_agent_api_keys.org_id, migration 0429). A Bam session cookie,
// the default membership and users.org_id never move it, X-Org-Id naming
// another org is refused with 403, and a key with no org works nowhere. The
// org is resolved by the route's agent-key preHandler (lib/agent-auth.ts
// requireAgentAuth); argon2, the database and the similarity search are
// stubbed, and the org the search is asked to scope to is what is checked.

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

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333';
const KEY_USER = '66666666-6666-4666-8666-666666666666'; // the agent key's user
const SOMEONE_ELSE = '44444444-4444-4444-8444-444444444444';
const TICKET_ID = '77777777-7777-4777-8777-777777777777';

type Membership = { org_id: string; is_default: boolean };

const { state, findSimilar } = vi.hoisted(() => ({
  state: {
    cookieUser: '' as string,
    cookieUserActive: true,
    sessionOrg: null as string | null,
    memberships: {} as Record<string, Membership[]>,
    usersOrg: {} as Record<string, string>,
    // The org the agent key was issued for (helpdesk_agent_api_keys.org_id).
    keyOrg: null as string | null,
  },
  findSimilar: vi.fn(async () => ({ candidates: [] })),
}));

vi.mock('argon2', () => ({ default: { verify: vi.fn(async () => true), hash: vi.fn() } }));
vi.mock('../src/services/similar-tickets.service.js', () => ({
  findSimilarTickets: findSimilar,
  SimilarTicketsError: class extends Error {},
}));

const dialect = new PgDialect();
function textOf(q: unknown): string {
  return dialect.sqlToQuery(q as never).sql;
}
function paramsOf(q: unknown): unknown[] {
  return dialect.sqlToQuery(q as never).params;
}

// db.select: the agent-key candidates; the row carries the key's org
// (state.keyOrg).
function selectChain() {
  const c: Record<string, unknown> = {
    from: () => c,
    innerJoin: () => c,
    where: () => c,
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
        const orgId = paramsOf(q).find((p) => p !== KEY_USER) as string;
        const isMember = (state.memberships[KEY_USER] ?? []).some((m) => m.org_id === orgId);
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
  const call = findSimilar.mock.calls.at(-1) as unknown as [{ org_id: string }] | undefined;
  return call?.[0].org_id;
}

let app: FastifyInstance;

beforeAll(async () => {
  const { default: dedupeRoutes } = await import('../src/routes/dedupe.routes.js');
  app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ serviceName: 'helpdesk-api' }));
  await app.register(cookie, { secret: 'a'.repeat(32) });
  await app.register(dedupeRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  state.cookieUser = KEY_USER; // the human agent behind the key, signed in to Bam
  state.cookieUserActive = true;
  state.sessionOrg = null;
  findSimilar.mockClear();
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

const withCookie = { 'x-agent-key': 'hdag_abcdefghijkl', cookie: 'session=web' };

async function similar(extra: Record<string, string> = {}, base: Record<string, string> = withCookie) {
  return app.inject({
    method: 'GET',
    url: `/helpdesk/agents/tickets/${TICKET_ID}/similar`,
    headers: { ...base, ...extra },
  });
}

describe('helpdesk dedupe route: the org an agent-key request acts in', () => {
  // A helpdesk agent key is issued for one org (helpdesk_agent_api_keys
  // .org_id, migration 0429). The request acts in that org; neither the Bam
  // session cookie nor a default membership moves it, and X-Org-Id naming
  // any other org is refused (lib/helpdesk-agent-access.ts
  // authorizeAgentKeyOrg).
  it("acts in the key's org over the session's active org", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org with no session org", async () => {
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org when another membership is the default", async () => {
    state.memberships[KEY_USER] = [
      { org_id: HOME_ORG, is_default: false },
      { org_id: OTHER_ORG, is_default: true },
    ];
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("accepts X-Org-Id naming the key's org", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await similar({ 'x-org-id': HOME_ORG });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("refuses X-Org-Id naming another of the key user's orgs", async () => {
    state.sessionOrg = HOME_ORG;
    const res = await similar({ 'x-org-id': OTHER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(findSimilar).not.toHaveBeenCalled();
  });

  it('returns 403 for an X-Org-Id the user is not a member of', async () => {
    const res = await similar({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(findSimilar).not.toHaveBeenCalled();
  });

  it("ignores a cookie for someone other than the key's user, and its session org", async () => {
    state.cookieUser = SOMEONE_ELSE;
    state.sessionOrg = STRANGER_ORG;
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("cannot reach another user's org through X-Org-Id with their cookie", async () => {
    state.cookieUser = SOMEONE_ELSE;
    const res = await similar({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(findSimilar).not.toHaveBeenCalled();
  });

  it('ignores the cookie of an inactive user', async () => {
    state.cookieUserActive = false;
    state.sessionOrg = OTHER_ORG;
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("acts in the key's org over a stale users.org_id without a cookie", async () => {
    state.usersOrg[KEY_USER] = STRANGER_ORG; // stale users.org_id
    const res = await similar({}, { 'x-agent-key': 'hdag_abcdefghijkl' });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it("refuses the key when its user is no longer a member of the key's org", async () => {
    state.memberships[KEY_USER] = [{ org_id: OTHER_ORG, is_default: true }];
    const res = await similar();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(findSimilar).not.toHaveBeenCalled();
  });

  it('refuses a key that was not issued for an org', async () => {
    state.keyOrg = null;
    const res = await similar();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AGENT_KEY_NO_ORG');
    expect(findSimilar).not.toHaveBeenCalled();
  });
});
