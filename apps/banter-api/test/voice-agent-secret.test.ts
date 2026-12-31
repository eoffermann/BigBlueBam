import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The voice agent refuses every route but GET /health without the shared
// internal secret in X-Internal-Secret (apps/voice-agent/src/internal_auth.py).
// banter-api calls it in two places: the admin push of voice provider
// settings (POST /config) and the voice-agent client (spawn, despawn,
// list). Both must send the secret.

const SECRET = 'w'.repeat(64);
const ORG = '41414141-4141-4414-8414-414141414141';
const USER = '42424242-4242-4424-8424-424242424242';

const h = vi.hoisted(() => {
  const row = {
    id: 'settings-1',
    org_id: '41414141-4141-4414-8414-414141414141',
    stt_provider: 'deepgram',
    stt_provider_config: { api_key: 'stt-key', model: 'nova-2' },
    tts_provider: null,
    tts_provider_config: {},
    ai_voice_agent_llm_provider: null,
    ai_voice_agent_llm_config: {},
  };
  function chain(result: () => unknown): unknown {
    const p: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result()).then(res, rej);
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  return {
    row,
    user: null as Record<string, unknown> | null,
    mockDb: {
      select: vi.fn(() => chain(() => [row])),
      update: vi.fn(() => chain(() => [row])),
      insert: vi.fn(() => chain(() => [row])),
    },
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 'w'.repeat(64),
    VOICE_AGENT_URL: 'http://voice-agent:4003',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: h.mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/realtime.js', () => ({
  broadcastToOrg: vi.fn(),
  broadcastToChannel: vi.fn(),
  broadcastToUser: vi.fn(),
  setRedisPublisher: vi.fn(),
}));
vi.mock('../src/services/audit.js', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('../src/services/settings-cache.js', () => ({ invalidateBanterSettingsCache: vi.fn() }));

import adminRoutes from '../src/routes/admin.routes.js';
import { despawnAgent, listAgents, spawnAgent } from '../src/services/voice-agent-client.js';

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

describe('banter-api sends the internal secret to the voice agent', () => {
  let app: FastifyInstance;
  let fetchMock: ReturnType<typeof vi.fn>;
  const savedVoiceUrl = process.env.VOICE_AGENT_URL;
  const savedSecret = process.env.INTERNAL_SERVICE_SECRET;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = h.user;
    });
    await app.register(adminRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    process.env.VOICE_AGENT_URL = 'http://voice-agent:4003';
    process.env.INTERNAL_SERVICE_SECRET = SECRET;
    h.user = { id: USER, org_id: ORG, active_org_id: ORG, role: 'owner', is_superuser: false, api_key_scope: null };
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'ok', agents: {} }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    restoreEnv('VOICE_AGENT_URL', savedVoiceUrl);
    restoreEnv('INTERNAL_SERVICE_SECRET', savedSecret);
  });

  it('sends no secret header when none is configured (the voice agent then answers 503)', async () => {
    restoreEnv('INTERNAL_SERVICE_SECRET', undefined);
    await listAgents();
    const calls = voiceAgentCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1].has('x-internal-secret')).toBe(false);
  });

  function voiceAgentCalls() {
    return fetchMock.mock.calls
      .map(([url, init]) => [String(url), new Headers((init as RequestInit | undefined)?.headers)] as const)
      .filter(([url]) => url.startsWith('http://voice-agent:4003/'));
  }

  it('POST /v1/admin/settings/push-voice-config sends X-Internal-Secret to /config', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/admin/settings/push-voice-config' });
    expect(res.statusCode).toBe(200);
    const calls = voiceAgentCalls();
    expect(calls.map(([url]) => url)).toEqual(['http://voice-agent:4003/config']);
    expect(calls[0]?.[1].get('x-internal-secret')).toBe(SECRET);
  });

  it('PATCH /v1/admin/settings with a voice field pushes to /config with X-Internal-Secret', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { stt_provider: 'deepgram' },
    });
    expect(res.statusCode).toBe(200);
    const calls = voiceAgentCalls();
    expect(calls.map(([url]) => url)).toEqual(['http://voice-agent:4003/config']);
    expect(calls[0]?.[1].get('x-internal-secret')).toBe(SECRET);
    expect(calls[0]?.[1].get('content-type')).toBe('application/json');
  });

  it('PATCH /v1/admin/settings without a voice field does not call the voice agent', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/v1/admin/settings', payload: { allow_dm: true } });
    expect(res.statusCode).toBe(200);
    expect(voiceAgentCalls()).toEqual([]);
  });

  it('the voice-agent client sends X-Internal-Secret on spawn, despawn and list', async () => {
    await spawnAgent({ mode: 'text', room_name: 'huddle-banter-org-1' });
    await despawnAgent('agent_1');
    await listAgents();
    const calls = voiceAgentCalls();
    expect(calls.map(([url]) => url)).toEqual([
      'http://voice-agent:4003/agents/spawn',
      'http://voice-agent:4003/agents/agent_1/despawn',
      'http://voice-agent:4003/agents',
    ]);
    for (const [, headers] of calls) {
      expect(headers.get('x-internal-secret')).toBe(SECRET);
      expect(headers.get('content-type')).toBe('application/json');
    }
  });
});
