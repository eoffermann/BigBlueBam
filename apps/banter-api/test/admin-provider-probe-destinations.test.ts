import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /v1/admin/settings/test-stt probes a custom STT provider's health
// URL. Admins may point it at a self-hosted model server only when the
// operator lists that host in BBB_OUTBOUND_ALLOWED_LLM_HOSTS; a host listed
// for another purpose stays refused.

const m = vi.hoisted(() => ({
  settings: [] as unknown[],
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => {
      const c = { from: () => c, where: () => c, limit: async () => m.settings };
      return c;
    },
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/services/realtime.js', () => ({ broadcastToOrg: vi.fn() }));
vi.mock('../src/services/audit.js', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/settings-cache.js', () => ({ invalidateBanterSettingsCache: vi.fn() }));

const VARS = [
  'BBB_OUTBOUND_ALLOWED_HOSTS',
  'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
  'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
  'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
];

let app: FastifyInstance;
const realFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  const { default: adminRoutes } = await import('../src/routes/admin.routes.js');
  app = Fastify();
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    request.user = { id: 'u1', org_id: 'o1', role: 'admin' } as never;
  });
  await app.register(adminRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  m.settings = [{ stt_provider: 'custom', stt_provider_config: { url: 'http://whisper:9000/health' } }];
  fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const v of VARS) delete process.env[v];
});

const probe = () => app.inject({ method: 'POST', url: '/v1/admin/settings/test-stt', payload: {} });

describe('STT provider probe destinations', () => {
  it('probes a provider host the operator listed for LLM use', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'whisper';
    const res = await probe();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses a provider host listed only for webhooks or in the former shared variable', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_HOSTS = 'whisper';
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'whisper';
    const res = await probe();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('SSRF_BLOCKED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an internal provider host with no exemption set', async () => {
    const res = await probe();
    expect(res.statusCode).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
