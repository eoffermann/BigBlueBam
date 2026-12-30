import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The Bam helpdesk proxy (/internal/helpdesk/queue, /tickets/:id,
// /tickets/:id/messages) forwards to helpdesk-api with the internal token
// and the caller as acting user. Only helpdesk agents of the active org may
// use it (packages/shared/src/helpdesk-agent.ts): owners, admins, members
// holding a live helpdesk agent key, and SuperUsers. Guests, viewers and
// members without a key get 403 before any upstream call, and a read-scope
// API key cannot post a reply.

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
    INTERNAL_HELPDESK_SECRET: 'test-internal-helpdesk-secret-1234567890',
    HELPDESK_API_INTERNAL_URL: 'http://helpdesk-api:4001',
  },
}));

const execute = vi.fn();
vi.mock('../src/db/index.js', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn(), execute },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn() }));

const ORG_ID = '28282828-2828-4282-8282-282828282828';
const USER_ID = '27272727-2727-4272-8272-272727272727';
const TICKET_ID = '29292929-2929-4292-8292-292929292929';

// The caller is described by test headers: x-test-role (org role),
// x-test-scope (API key scope; absent = session), x-test-superuser.
vi.mock('../src/plugins/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plugins/auth.js')>();
  return {
    ...actual,
    requireAuth: async (request: any) => {
      const h = request.headers;
      request.user = {
        id: USER_ID,
        org_id: ORG_ID,
        active_org_id: ORG_ID,
        role: h['x-test-role'] ?? 'member',
        is_superuser: h['x-test-superuser'] === '1',
        api_key_scope: h['x-test-scope'] ?? null,
      };
    },
  };
});

const { default: internalHelpdeskRoutes } = await import('../src/routes/internal-helpdesk.routes.js');

const fetchMock = vi.fn();

const routes = [
  { name: 'queue', method: 'GET' as const, url: '/internal/helpdesk/queue' },
  { name: 'ticket detail', method: 'GET' as const, url: `/internal/helpdesk/tickets/${TICKET_ID}` },
  {
    name: 'reply',
    method: 'POST' as const,
    url: `/internal/helpdesk/tickets/${TICKET_ID}/messages`,
    payload: { body: 'Thanks for writing in', is_internal: false },
  },
];

describe('Bam helpdesk proxy: helpdesk agent role required', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    fetchMock.mockReset();
    execute.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: TICKET_ID }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    app = Fastify({ logger: false });
    await app.register(internalHelpdeskRoutes, { prefix: '/internal/helpdesk' });
    await app.ready();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  for (const role of ['guest', 'viewer']) {
    for (const r of routes) {
      it(`a ${role} gets 403 on the ${r.name} route and nothing is forwarded`, async () => {
        execute.mockResolvedValue([{ has_agent_key: true }]);
        const res = await app.inject({
          method: r.method,
          url: r.url,
          payload: r.payload,
          headers: { 'x-test-role': role },
        });
        expect(res.statusCode).toBe(403);
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }
  }

  for (const r of routes) {
    it(`a member without a helpdesk agent key gets 403 on the ${r.name} route`, async () => {
      execute.mockResolvedValue([]);
      const res = await app.inject({
        method: r.method,
        url: r.url,
        payload: r.payload,
        headers: { 'x-test-role': 'member' },
      });
      expect(res.statusCode).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`a member holding a helpdesk agent key is forwarded on the ${r.name} route`, async () => {
      execute.mockResolvedValue([{ has_agent_key: true }]);
      const res = await app.inject({
        method: r.method,
        url: r.url,
        payload: r.payload,
        headers: { 'x-test-role': 'member' },
      });
      expect(res.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0]!;
      expect(init.headers['x-acting-user-id']).toBe(USER_ID);
      expect(init.headers['x-acting-org-id']).toBe(ORG_ID);
    });
  }

  for (const role of ['owner', 'admin']) {
    it(`an org ${role} is forwarded without a key lookup`, async () => {
      for (const r of routes) {
        const res = await app.inject({
          method: r.method,
          url: r.url,
          payload: r.payload,
          headers: { 'x-test-role': role },
        });
        expect(res.statusCode).toBe(200);
      }
      expect(fetchMock).toHaveBeenCalledTimes(routes.length);
      expect(execute).not.toHaveBeenCalled();
    });
  }

  it('a SuperUser is forwarded', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/helpdesk/queue',
      headers: { 'x-test-role': 'viewer', 'x-test-superuser': '1' },
    });
    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a read-scope API key cannot post a reply, even for an admin', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/internal/helpdesk/tickets/${TICKET_ID}/messages`,
      payload: { body: 'Your refund is approved', is_internal: false },
      headers: { 'x-test-role': 'admin', 'x-test-scope': 'read' },
    });
    expect(res.statusCode).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a read-scope API key of an admin can still read the queue', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/helpdesk/queue',
      headers: { 'x-test-role': 'admin', 'x-test-scope': 'read' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('a read_write API key of an admin can post a reply', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/internal/helpdesk/tickets/${TICKET_ID}/messages`,
      payload: { body: 'On it', is_internal: false },
      headers: { 'x-test-role': 'admin', 'x-test-scope': 'read_write' },
    });
    expect(res.statusCode).toBe(200);
  });
});
