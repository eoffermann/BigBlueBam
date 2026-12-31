import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createErrorHandler } from '@bigbluebam/logging';
import { HELPDESK_AGENT_REQUIRED_MESSAGE } from '@bigbluebam/shared';

// A direct X-Agent-Key call to the helpdesk agent routes follows the same
// helpdesk agent rule as the Bam proxy (packages/shared/src/helpdesk-agent.ts):
// the key proves who the caller is, and the caller must be a helpdesk agent
// of the org the request acts in. Owners, admins and members holding a key
// are; viewers and guests are not, key or not, and neither is someone with
// no membership in that org. Both agent preHandlers are covered:
// routes/agent.routes.ts (GET /tickets, GET /agents/queue) and
// lib/agent-auth.ts (dedupe GET /tickets/:id/similar). Only the database,
// argon2 and the similarity search are mocked.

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
const KEY_USER = '66666666-6666-4666-8666-666666666666';
const TICKET_ID = '77777777-7777-4777-8777-777777777777';

type Membership = { org_id: string; is_default: boolean };

const { state, findSimilar } = vi.hoisted(() => ({
  state: {
    memberships: [] as Membership[],
    roles: {} as Record<string, string>,
    sessionOrg: null as string | null,
    ticketReads: 0,
  },
  findSimilar: vi.fn(async () => ({ candidates: [] })),
}));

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

// db.select: the agent-key candidates and the key user's users.org_id (both
// end in .limit) and the ticket list / queue (end in .orderBy).
function selectChain() {
  const c: Record<string, unknown> = {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    limit: async () => [
      {
        id: 'key',
        bbb_user_id: KEY_USER,
        key_hash: 'hash',
        expires_at: null,
        revoked_at: null,
        user_is_active: true,
        org_id: HOME_ORG,
      },
    ],
    // The list awaits .orderBy(); the queue goes on to .limit().offset().
    orderBy: () => {
      state.ticketReads += 1;
      return Object.assign(Promise.resolve([] as unknown[]), {
        limit: () => ({ offset: async () => [] }),
      });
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
        // lib/helpdesk-agent-access.ts loadHelpdeskAgentFacts(user, org).
        const orgId = paramsOf(q).find(
          (p) => typeof p === 'string' && p !== KEY_USER && /^[0-9a-f-]{36}$/.test(p),
        ) as string;
        const isMember = state.memberships.some((m) => m.org_id === orgId);
        return [
          {
            is_superuser: false,
            is_member: isMember,
            role: isMember ? (state.roles[orgId] ?? null) : null,
            has_agent_key: true,
          },
        ];
      }
      if (text.includes('FROM sessions')) {
        return [{ user_id: KEY_USER, display_name: 'Agent', org_id: HOME_ORG, active_org_id: state.sessionOrg }];
      }
      if (text.includes('organization_memberships')) return state.memberships;
      return [];
    },
  },
  connection: { end: vi.fn() },
}));

let app: FastifyInstance;

beforeAll(async () => {
  const { default: agentRoutes } = await import('../src/routes/agent.routes.js');
  const { default: dedupeRoutes } = await import('../src/routes/dedupe.routes.js');
  app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ serviceName: 'helpdesk-api' }));
  await app.register(cookie, { secret: 'a'.repeat(32) });
  await app.register(agentRoutes, { prefix: '/helpdesk/agents' });
  await app.register(dedupeRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  state.memberships = [{ org_id: HOME_ORG, is_default: true }];
  state.roles = { [HOME_ORG]: 'member' };
  state.sessionOrg = null;
  state.ticketReads = 0;
  findSimilar.mockClear();
});

const keyOnly = { 'x-agent-key': 'hdag_abcdefghijkl' };

const routes = [
  { name: 'GET /tickets', url: '/helpdesk/agents/tickets' },
  { name: 'GET /agents/queue', url: '/helpdesk/agents/agents/queue' },
  { name: 'GET /tickets/:id/similar', url: `/helpdesk/agents/tickets/${TICKET_ID}/similar` },
];

function nothingRead() {
  return state.ticketReads === 0 && findSimilar.mock.calls.length === 0;
}

describe('X-Agent-Key calls follow the helpdesk agent rule of the acting org', () => {
  for (const r of routes) {
    for (const role of ['viewer', 'guest']) {
      it(`a ${role} of the org holding a valid key gets 403 on ${r.name}, nothing read`, async () => {
        state.roles[HOME_ORG] = role;
        const res = await app.inject({ method: 'GET', url: r.url, headers: keyOnly });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('FORBIDDEN');
        expect(res.json().error.message).toBe(HELPDESK_AGENT_REQUIRED_MESSAGE);
        expect(nothingRead()).toBe(true);
      });
    }

    it(`a member holding a valid key gets 200 on ${r.name}`, async () => {
      const res = await app.inject({ method: 'GET', url: r.url, headers: keyOnly });
      expect(res.statusCode).toBe(200);
    });

    it(`an admin holding a valid key gets 200 on ${r.name}`, async () => {
      state.roles[HOME_ORG] = 'admin';
      const res = await app.inject({ method: 'GET', url: r.url, headers: keyOnly });
      expect(res.statusCode).toBe(200);
    });

    it(`a key user with no membership in the org (users.org_id only) gets 403 on ${r.name}`, async () => {
      state.memberships = [];
      const res = await app.inject({ method: 'GET', url: r.url, headers: keyOnly });
      expect(res.statusCode).toBe(403);
      // The request acts in the key's org (HOME_ORG); users.org_id is not a
      // membership, so the key user is no helpdesk agent there.
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(nothingRead()).toBe(true);
    });

    it(`checks the role in the org X-Org-Id picks, not the default org, on ${r.name}`, async () => {
      // A member (agent) of HOME_ORG who is only a viewer of OTHER_ORG.
      state.memberships = [
        { org_id: HOME_ORG, is_default: true },
        { org_id: OTHER_ORG, is_default: false },
      ];
      state.roles = { [HOME_ORG]: 'member', [OTHER_ORG]: 'viewer' };
      const headers = { ...keyOnly, cookie: 'session=web' };

      const refused = await app.inject({ method: 'GET', url: r.url, headers: { ...headers, 'x-org-id': OTHER_ORG } });
      expect(refused.statusCode).toBe(403);
      expect(nothingRead()).toBe(true);

      const allowed = await app.inject({ method: 'GET', url: r.url, headers: { ...headers, 'x-org-id': HOME_ORG } });
      expect(allowed.statusCode).toBe(200);
    });
  }
});
