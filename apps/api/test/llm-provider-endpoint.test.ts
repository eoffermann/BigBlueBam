import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A provider's stored API key goes only to the endpoint it was entered for:
//   - updateProvider refuses an endpoint or type change that moves requests
//     to another base URL unless the key is entered again;
//   - testProvider uses the stored endpoint, re-checks it against the
//     outbound URL guard before decrypting the key, and never follows a
//     redirect;
//   - project-scope lookups and default clearing stay inside the org.

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROVIDER = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';

const h = vi.hoisted(() => {
  const state = {
    row: null as Record<string, unknown> | null,
    sets: [] as Record<string, unknown>[],
    wheres: [] as unknown[],
  };
  function chain(): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) =>
            Promise.resolve(state.row ? [state.row] : []).then(res);
        }
        if (prop === 'set') {
          return (values: Record<string, unknown>) => {
            state.sets.push(values);
            return p;
          };
        }
        if (prop === 'where') {
          return (cond: unknown) => {
            state.wheres.push(cond);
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
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: h.db, connection: { end: vi.fn() } }));

import {
  encryptApiKey,
  updateProvider,
  testProvider,
  resolveProvider,
  effectiveEndpoint,
  providerRequestUrl,
  ApiKeyRequiredError,
} from '../src/services/llm-provider.service.js';

const STORED_KEY = 'sk-stored-key-value-1234';

/** Values bound as parameters anywhere inside a drizzle SQL condition. */
function boundValues(cond: unknown, out: unknown[] = []): unknown[] {
  const chunks = (cond as { queryChunks?: unknown[] } | undefined)?.queryChunks;
  if (!Array.isArray(chunks)) return out;
  for (const c of chunks) {
    if (c && typeof c === 'object' && 'queryChunks' in c) boundValues(c, out);
    else if (c && typeof c === 'object' && 'encoder' in c && 'value' in c) out.push((c as { value: unknown }).value);
  }
  return out;
}

function providerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PROVIDER,
    scope: 'organization',
    organization_id: ORG,
    project_id: null,
    name: 'Org provider',
    provider_type: 'openai_compatible',
    model_id: 'model-x',
    api_endpoint: 'https://llm.example.com/v1',
    api_key_encrypted: encryptApiKey(STORED_KEY),
    max_tokens: 4096,
    temperature: '0.7',
    is_default: false,
    enabled: true,
    max_requests_per_hour: 100,
    max_tokens_per_hour: 500000,
    created_by: 'u1',
    updated_by: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

describe('LLM provider endpoint rules', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    h.state.row = providerRow();
    h.state.sets = [];
    h.state.wheres = [];
    fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('effectiveEndpoint falls back to the vendor default and drops trailing slashes', () => {
    expect(effectiveEndpoint('anthropic', null)).toBe('https://api.anthropic.com');
    expect(effectiveEndpoint('openai', '')).toBe('https://api.openai.com');
    expect(effectiveEndpoint('openai_compatible', 'https://x.example.com/v1/')).toBe('https://x.example.com/v1');
  });

  it('providerRequestUrl adds /v1 once, whether or not the base already ends in it', () => {
    expect(providerRequestUrl('https://api.openai.com', '/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(providerRequestUrl('https://host.example.com/openai/v1', '/v1/chat/completions')).toBe(
      'https://host.example.com/openai/v1/chat/completions',
    );
    expect(providerRequestUrl('https://host.example.com/v1/', '/v1/messages')).toBe(
      'https://host.example.com/v1/messages',
    );
    expect(providerRequestUrl('https://api.anthropic.com', '/v1/messages')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
  });

  it('changing the endpoint without the key is refused and nothing is written', async () => {
    await expect(
      updateProvider(PROVIDER, { api_endpoint: 'https://elsewhere.example.com' }, 'u1', ORG, false),
    ).rejects.toBeInstanceOf(ApiKeyRequiredError);
    expect(h.state.sets).toEqual([]);
  });

  it('changing the provider type to one with a different default host needs the key', async () => {
    h.state.row = providerRow({ provider_type: 'anthropic', api_endpoint: null });
    await expect(
      updateProvider(PROVIDER, { provider_type: 'openai' }, 'u1', ORG, false),
    ).rejects.toBeInstanceOf(ApiKeyRequiredError);
  });

  it('changing the endpoint together with a new key is saved', async () => {
    const out = await updateProvider(
      PROVIDER,
      { api_endpoint: 'https://elsewhere.example.com', api_key: 'sk-new-key-for-new-host' },
      'u1',
      ORG,
      false,
    );
    expect(out).not.toBeNull();
    expect(h.state.sets[0]).toMatchObject({ api_endpoint: 'https://elsewhere.example.com' });
    expect(h.state.sets[0]).toHaveProperty('api_key_encrypted');
  });

  it('saving the same endpoint (or other fields) keeps the stored key', async () => {
    const out = await updateProvider(
      PROVIDER,
      { api_endpoint: 'https://llm.example.com/v1/', model_id: 'model-y' },
      'u1',
      ORG,
      false,
    );
    expect(out).not.toBeNull();
    expect(h.state.sets[0]).not.toHaveProperty('api_key_encrypted');
  });

  it('the test sends the key only to the stored endpoint and does not follow redirects', async () => {
    const result = await testProvider(PROVIDER, ORG, false);
    expect(result.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example.com/v1/chat/completions');
    expect(init.redirect).toBe('manual');
  });

  it('the test refuses a stored endpoint that the outbound guard rejects, without sending the key', async () => {
    h.state.row = providerRow({ api_endpoint: 'http://169.254.169.254/latest' });
    const result = await testProvider(PROVIDER, ORG, false);
    expect(result.success).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the test refuses another org's provider", async () => {
    h.state.row = providerRow({ organization_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    const result = await testProvider(PROVIDER, ORG, false);
    expect(result).toEqual({ success: false, message: 'Forbidden' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolving a project default filters on the caller org as well as the project', async () => {
    h.state.row = null;
    await resolveProvider(ORG, 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
    // The first where() is the project-scope lookup; it must bind the org.
    const bound = boundValues(h.state.wheres[0]);
    expect(bound).toContain(ORG);
    expect(bound).toContain('a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
  });
});
