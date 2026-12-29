import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { createErrorHandler } from '@bigbluebam/logging';

// GET /helpdesk/agents/tickets/:id/similar scopes to the Bam session's org
// when a session cookie accompanies the agent key (#518). The org must
// follow the same order as apps/api and the other services: X-Org-Id
// (member only, else 403), then sessions.active_org_id (Bam's switch-org),
// then the default membership, then the first, then users.org_id. The
// agent-key check and the similarity search are stubbed; the org the search
// is asked to scope to is what is checked.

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

const HOME_ORG = '11111111-1111-4111-8111-111111111111'; // default membership
const OTHER_ORG = '22222222-2222-4222-8222-222222222222'; // second membership
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333'; // not a member
const KEY_ORG = '55555555-5555-4555-8555-555555555555'; // the agent key user's org
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TICKET_ID = '77777777-7777-4777-8777-777777777777';

const { state, findSimilar } = vi.hoisted(() => ({
  state: {
    sessionOrg: null as string | null,
    memberships: [] as { org_id: string; is_default: boolean }[],
  },
  findSimilar: vi.fn(async () => ({ candidates: [] })),
}));

vi.mock('../src/lib/agent-auth.js', () => ({
  requireAgentAuth: async () => {},
  verifyAgentApiKey: async () => '66666666-6666-4666-8666-666666666666',
}));
vi.mock('../src/services/similar-tickets.service.js', () => ({
  findSimilarTickets: findSimilar,
  SimilarTicketsError: class extends Error {},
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

function selectChain() {
  const c: Record<string, unknown> = {
    from: () => c,
    where: () => c,
    limit: async () => [{ org_id: KEY_ORG }],
  };
  return c;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => selectChain(),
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
  state.sessionOrg = null;
  findSimilar.mockClear();
  state.memberships = [
    { org_id: HOME_ORG, is_default: true },
    { org_id: OTHER_ORG, is_default: false },
  ];
});

async function similar(extra: Record<string, string> = {}) {
  return app.inject({
    method: 'GET',
    url: `/helpdesk/agents/tickets/${TICKET_ID}/similar`,
    headers: { 'x-agent-key': 'hdag_abcdefghijkl', cookie: 'session=web', ...extra },
  });
}

describe('helpdesk dedupe route: Bam session org order (#518)', () => {
  it("scopes to the session's active org over the default membership", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('scopes to the default membership with no session org', async () => {
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it('prefers the default membership over users.org_id', async () => {
    state.memberships = [
      { org_id: HOME_ORG, is_default: false },
      { org_id: OTHER_ORG, is_default: true },
    ];
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('falls back to the default membership when the session org is not a membership', async () => {
    state.sessionOrg = STRANGER_ORG;
    const res = await similar();
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(HOME_ORG);
  });

  it('lets X-Org-Id choose a member org over the session org', async () => {
    state.sessionOrg = HOME_ORG;
    const res = await similar({ 'x-org-id': OTHER_ORG });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(OTHER_ORG);
  });

  it('returns 403 for an X-Org-Id the user is not a member of', async () => {
    const res = await similar({ 'x-org-id': STRANGER_ORG });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(findSimilar).not.toHaveBeenCalled();
  });

  it('uses the agent key user\'s org without a session cookie', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/helpdesk/agents/tickets/${TICKET_ID}/similar`,
      headers: { 'x-agent-key': 'hdag_abcdefghijkl' },
    });
    expect(res.statusCode).toBe(200);
    expect(scopedOrg()).toBe(KEY_ORG);
  });
});
