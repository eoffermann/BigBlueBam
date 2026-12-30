import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /internal/llm/chat sends a provider's stored API key upstream. The
// key goes only to the endpoint stored with it:
//   - a stored endpoint the outbound URL guard rejects answers 400
//     ENDPOINT_NOT_ALLOWED and nothing is sent;
//   - an allowed endpoint is called with redirect: 'manual', so a redirect
//     cannot carry the key to another host.

const PROVIDER = 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3';
const INTERNAL_SECRET = 'internal-secret-for-tests-0123456789abcdef';
const STORED_KEY = 'sk-stored-key-for-internal-proxy';

const h = vi.hoisted(() => {
  const state = { row: null as Record<string, unknown> | null };
  function chain(): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) =>
            Promise.resolve(state.row ? [state.row] : []).then(res);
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
    state,
    db: {
      select: vi.fn(() => chain()),
      update: vi.fn(() => chain()),
      insert: vi.fn(() => chain()),
      delete: vi.fn(() => chain()),
    },
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 's'.repeat(48),
    INTERNAL_HELPDESK_SECRET: 'internal-secret-for-tests-0123456789abcdef',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: h.db, connection: { end: vi.fn() } }));

import internalLlmRoutes from '../src/routes/internal-llm.routes.js';
import { encryptApiKey } from '../src/services/llm-provider.service.js';

function providerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PROVIDER,
    scope: 'organization',
    organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    project_id: null,
    name: 'Org provider',
    provider_type: 'openai_compatible',
    model_id: 'model-x',
    api_endpoint: 'https://llm.example.com',
    api_key_encrypted: encryptApiKey(STORED_KEY),
    max_tokens: 4096,
    temperature: '0.7',
    is_default: true,
    enabled: true,
    ...overrides,
  };
}

const chatBody = {
  provider_id: PROVIDER,
  messages: [{ role: 'user', content: 'hello' }],
};

describe('internal LLM chat proxy sends the key only to the stored endpoint', () => {
  let app: FastifyInstance;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(internalLlmRoutes, { prefix: '/internal/llm' });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    h.state.row = providerRow();
    fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function post() {
    return app.inject({
      method: 'POST',
      url: '/internal/llm/chat',
      headers: { 'x-internal-secret': INTERNAL_SECRET },
      payload: chatBody,
    });
  }

  it('a stored endpoint the outbound guard rejects returns 400 and calls nothing', async () => {
    h.state.row = providerRow({ api_endpoint: 'http://169.254.169.254/latest' });
    const res = await post();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ENDPOINT_NOT_ALLOWED');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.body).not.toContain(STORED_KEY);
  });

  it('a private-network stored endpoint is refused the same way', async () => {
    h.state.row = providerRow({ provider_type: 'anthropic', api_endpoint: 'http://10.0.0.5' });
    const res = await post();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ENDPOINT_NOT_ALLOWED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an allowed endpoint is called once, at the stored URL, without following redirects', async () => {
    const res = await post();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.content).toBe('hi');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example.com/v1/chat/completions');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${STORED_KEY}`);
  });

  it('a stored base URL ending in /v1 is called without a second /v1', async () => {
    h.state.row = providerRow({ api_endpoint: 'https://llm.example.com/openai/v1' });
    const res = await post();
    expect(res.statusCode).toBe(200);
    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example.com/openai/v1/chat/completions');
  });

  it('an Anthropic provider is also called without following redirects', async () => {
    h.state.row = providerRow({ provider_type: 'anthropic', api_endpoint: null });
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const res = await post();
    expect(res.statusCode).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.redirect).toBe('manual');
  });

  it('a caller without the internal secret is refused before any lookup', async () => {
    const res = await app.inject({ method: 'POST', url: '/internal/llm/chat', payload: chatBody });
    expect(res.statusCode).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
