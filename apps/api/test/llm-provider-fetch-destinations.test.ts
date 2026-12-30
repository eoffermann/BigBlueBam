// LLM provider requests honor BBB_OUTBOUND_ALLOWED_LLM_HOSTS (an operator's
// self-hosted model server) and nothing else: a host listed only for
// webhooks, or in the former shared variable, is still refused.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({ env: { SESSION_SECRET: 'a'.repeat(32) } }));

import { OutboundUrlError } from '@bigbluebam/shared/outbound-url';
import { llmProviderFetch } from '../src/services/llm-provider.service.js';

const VARS = [
  'BBB_OUTBOUND_ALLOWED_HOSTS',
  'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
  'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
  'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
];

describe('llmProviderFetch destinations', () => {
  const realFetch = globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const v of VARS) delete process.env[v];
  });

  it('reaches a host the operator listed for LLM use', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    const res = await llmProviderFetch('http://ollama:11434/v1/chat/completions', { method: 'POST' }, 5000);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses a host listed only for webhooks or in the former shared variable', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_HOSTS = 'ollama';
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'ollama';
    await expect(
      llmProviderFetch('http://ollama:11434/v1/chat/completions', { method: 'POST' }, 5000),
    ).rejects.toBeInstanceOf(OutboundUrlError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reaches a public provider with no exemption set', async () => {
    await llmProviderFetch('https://93.184.216.34/v1/messages', { method: 'POST' }, 5000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
