import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Banter org settings hold the LiveKit API secret and the STT/TTS/LLM
// provider keys. Expected behaviour:
//   - only org owners, org admins and SuperUsers reach the settings routes,
//     whatever mode requireCan runs in;
//   - GET and PATCH both answer with masked secrets;
//   - the settings.updated event sent to every org socket names the changed
//     fields and carries no values;
//   - a save that sends back a masked secret keeps the stored secret.

const ORG = '31313131-3131-4313-8313-313131313131';
const USER = '32323232-3232-4323-8323-323232323232';
const LIVEKIT_SECRET = 'livekit-secret-value-kept-private';
const STT_KEY = 'stt-api-key-value-kept-private';
const LLM_KEY = 'llm-api-key-value-kept-private';

const h = vi.hoisted(() => {
  const baseRow = () => ({
    id: 'settings-1',
    org_id: '31313131-3131-4313-8313-313131313131',
    allow_dm: true,
    livekit_host: 'wss://livekit.example',
    livekit_api_key: 'APIKEYVALUE',
    livekit_api_secret: 'livekit-secret-value-kept-private',
    stt_provider: 'deepgram',
    stt_provider_config: { api_key: 'stt-api-key-value-kept-private', model: 'nova-2' },
    tts_provider: null,
    tts_provider_config: {},
    ai_voice_agent_llm_provider: 'anthropic',
    ai_voice_agent_llm_config: { api_key: 'llm-api-key-value-kept-private', model: 'm-1' },
  });
  const state = {
    row: baseRow() as Record<string, unknown>,
    lastSet: null as Record<string, unknown> | null,
    user: null as Record<string, unknown> | null,
  };
  function chain(result: () => unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result()).then(res, rej);
        }
        if (prop === 'set' || prop === 'values') {
          return (values: Record<string, unknown>) => {
            state.lastSet = values;
            state.row = { ...state.row, ...values };
            return p;
          };
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  const mockDb: any = {
    select: vi.fn(() => chain(() => [state.row])),
    update: vi.fn(() => chain(() => [state.row])),
    insert: vi.fn(() => chain(() => [state.row])),
    delete: vi.fn(() => chain(() => [])),
    execute: vi.fn(async () => []),
  };
  return { state, baseRow, mockDb, broadcastToOrg: vi.fn() };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'warn',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => ({ db: h.mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/realtime.js', () => ({
  broadcastToOrg: h.broadcastToOrg,
  broadcastToChannel: vi.fn(),
  broadcastToUser: vi.fn(),
  setRedisPublisher: vi.fn(),
}));
vi.mock('../src/services/audit.js', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('../src/services/settings-cache.js', () => ({ invalidateBanterSettingsCache: vi.fn() }));

import adminRoutes from '../src/routes/admin.routes.js';

function userWithRole(role: string, isSuperuser = false) {
  return {
    id: USER,
    org_id: ORG,
    active_org_id: ORG,
    role,
    is_superuser: isSuperuser,
    api_key_scope: null,
  };
}

describe('Banter admin settings keep secrets private', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    // requireCan in 'warn' mode never blocks; model it as a pass-through so
    // the route's own role check is what the test exercises.
    app.decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = h.state.user;
    });
    await app.register(adminRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    h.state.row = h.baseRow();
    h.state.lastSet = null;
    h.broadcastToOrg.mockClear();
  });

  for (const role of ['guest', 'viewer', 'member']) {
    it(`PATCH /v1/admin/settings by a ${role} is refused and returns no secret`, async () => {
      h.state.user = userWithRole(role);
      const res = await app.inject({ method: 'PATCH', url: '/v1/admin/settings', payload: {} });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(LIVEKIT_SECRET);
      expect(h.state.lastSet).toBeNull();
      expect(h.broadcastToOrg).not.toHaveBeenCalled();
    });

    it(`GET /v1/admin/settings by a ${role} is refused`, async () => {
      h.state.user = userWithRole(role);
      const res = await app.inject({ method: 'GET', url: '/v1/admin/settings' });
      expect(res.statusCode).toBe(403);
    });

    it(`POST /v1/admin/settings/test-stt by a ${role} is refused`, async () => {
      h.state.user = userWithRole(role);
      const res = await app.inject({ method: 'POST', url: '/v1/admin/settings/test-stt' });
      expect(res.statusCode).toBe(403);
    });
  }

  it('an org admin saves a toggle: reply and broadcast carry no secret', async () => {
    h.state.user = userWithRole('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { allow_dm: false },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.allow_dm).toBe(false);
    for (const secret of [LIVEKIT_SECRET, STT_KEY, LLM_KEY]) {
      expect(res.body).not.toContain(secret);
    }
    // The last four characters stay visible so the admin can recognise the key.
    expect(res.json().data.livekit_api_secret).toMatch(/^\*+vate$/);

    expect(h.broadcastToOrg).toHaveBeenCalledTimes(1);
    const published = JSON.stringify(h.broadcastToOrg.mock.calls);
    for (const secret of [LIVEKIT_SECRET, STT_KEY, LLM_KEY, 'APIKEYVALUE', 'livekit.example']) {
      expect(published).not.toContain(secret);
    }
    expect(h.broadcastToOrg.mock.calls[0]![1]).toMatchObject({
      type: 'settings.updated',
      data: { changed_fields: ['allow_dm'] },
    });
  });

  it('an org owner reads settings with every secret masked', async () => {
    h.state.user = userWithRole('owner');
    const res = await app.inject({ method: 'GET', url: '/v1/admin/settings' });
    expect(res.statusCode).toBe(200);
    for (const secret of [LIVEKIT_SECRET, STT_KEY, LLM_KEY]) {
      expect(res.body).not.toContain(secret);
    }
    expect(res.json().data.stt_provider_config.model).toBe('nova-2');
  });

  it('a SuperUser outside the admin roles may still manage settings', async () => {
    h.state.user = userWithRole('member', true);
    const res = await app.inject({ method: 'GET', url: '/v1/admin/settings' });
    expect(res.statusCode).toBe(200);
  });

  it('saving the masked values it was shown keeps the stored secrets', async () => {
    h.state.user = userWithRole('admin');
    const shown = (await app.inject({ method: 'GET', url: '/v1/admin/settings' })).json().data;

    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: {
        livekit_api_secret: shown.livekit_api_secret,
        stt_provider_config: { ...shown.stt_provider_config, model: 'nova-3' },
        ai_voice_agent_llm_config: shown.ai_voice_agent_llm_config,
      },
    });
    expect(res.statusCode).toBe(200);

    expect(h.state.lastSet).not.toHaveProperty('livekit_api_secret');
    expect(h.state.row.livekit_api_secret).toBe(LIVEKIT_SECRET);
    expect(h.state.row.stt_provider_config).toEqual({ api_key: STT_KEY, model: 'nova-3' });
    expect(h.state.row.ai_voice_agent_llm_config).toEqual({ api_key: LLM_KEY, model: 'm-1' });
  });

  it('an admin can replace a secret with a new value', async () => {
    h.state.user = userWithRole('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { livekit_api_secret: 'a-brand-new-livekit-secret' },
    });
    expect(res.statusCode).toBe(200);
    expect(h.state.row.livekit_api_secret).toBe('a-brand-new-livekit-secret');
    expect(res.body).not.toContain('a-brand-new-livekit-secret');
  });

  it('changing a provider endpoint with the masked key drops the stored key', async () => {
    h.state.user = userWithRole('admin');
    const shown = (await app.inject({ method: 'GET', url: '/v1/admin/settings' })).json().data;

    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: {
        stt_provider_config: { ...shown.stt_provider_config, endpoint_url: 'https://stt.other.example' },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(h.state.row.stt_provider_config).toEqual({
      model: 'nova-2',
      endpoint_url: 'https://stt.other.example',
    });
    expect(JSON.stringify(h.state.lastSet)).not.toContain(STT_KEY);
  });

  it('keeps the stored key when the provider endpoint is unchanged', async () => {
    h.state.user = userWithRole('admin');
    h.state.row = {
      ...h.baseRow(),
      ai_voice_agent_llm_config: {
        api_key: LLM_KEY,
        model: 'm-1',
        endpoint_url: 'https://llm.example',
      },
    };
    const shown = (await app.inject({ method: 'GET', url: '/v1/admin/settings' })).json().data;

    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { ai_voice_agent_llm_config: { ...shown.ai_voice_agent_llm_config, model: 'm-2' } },
    });
    expect(res.statusCode).toBe(200);
    expect(h.state.row.ai_voice_agent_llm_config).toEqual({
      api_key: LLM_KEY,
      model: 'm-2',
      endpoint_url: 'https://llm.example',
    });
  });

  it('an admin may change the endpoint and enter a new key together', async () => {
    h.state.user = userWithRole('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: {
        stt_provider_config: {
          api_key: 'a-new-stt-key-for-the-new-endpoint',
          model: 'nova-2',
          endpoint_url: 'https://stt.other.example',
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(h.state.row.stt_provider_config).toEqual({
      api_key: 'a-new-stt-key-for-the-new-endpoint',
      model: 'nova-2',
      endpoint_url: 'https://stt.other.example',
    });
  });

  it('channel groups are org administration too: a member is refused', async () => {
    h.state.user = userWithRole('member');
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/channel-groups',
      payload: { name: 'Projects', position: 0 },
    });
    expect(res.statusCode).toBe(403);
  });

  // Provider endpoints are checked against the outbound URL rule when saved.
  it.each([
    ['stt_provider_config', 'endpoint_url', 'http://10.0.0.5/v1'],
    ['tts_provider_config', 'url', 'http://169.254.169.254/latest/'],
    ['ai_voice_agent_llm_config', 'base_url', 'http://minio:9000/'],
    ['stt_provider_config', 'host', 'qdrant.railway.internal'],
    ['tts_provider_config', 'url', 'https://tts.example:6379/'],
    ['stt_provider_config', 'api_base', 'ftp://stt.example/'],
  ])('refuses to save %s.%s = %s and stores nothing', async (field, key, value) => {
    h.state.user = userWithRole('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { [field]: { [key]: value } },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details[0].field).toBe(`${field}.${key}`);
    expect(h.state.lastSet).toBeNull();
  });

  it('saves a public https provider endpoint', async () => {
    h.state.user = userWithRole('admin');
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/settings',
      payload: { tts_provider_config: { url: 'https://tts.example/health', voice: 'v1' } },
    });
    expect(res.statusCode).toBe(200);
    expect(h.state.row.tts_provider_config).toMatchObject({ url: 'https://tts.example/health' });
  });

  it('saves an operator-exempt self-hosted endpoint on its own port', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    try {
      h.state.user = userWithRole('admin');
      const res = await app.inject({
        method: 'PATCH',
        url: '/v1/admin/settings',
        payload: { ai_voice_agent_llm_config: { base_url: 'http://ollama:11434', model: 'm-1' } },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      delete process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS;
    }
  });
});
