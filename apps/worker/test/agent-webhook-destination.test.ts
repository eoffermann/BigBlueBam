import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type Redis from 'ioredis';

// The agent webhook dispatcher POSTs to the runner's stored webhook_url
// under the shared outbound rule: it never lets fetch follow redirects
// (a 3xx is a failed attempt), and a stored URL that points at an internal
// destination is never requested.

vi.mock('../src/utils/db.js', () => ({
  getDb: vi.fn(),
}));

vi.mock('../src/utils/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(),
}));

import {
  processAgentWebhookDispatchJob,
  type AgentWebhookDispatchJobData,
} from '../src/jobs/agent-webhook-dispatch.job.js';
import { getDb } from '../src/utils/db.js';

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function setup(webhookUrl: string) {
  const delivery = {
    id: '00000000-0000-0000-0000-000000000001',
    org_id: '00000000-0000-0000-0000-0000000000aa',
    runner_id: '00000000-0000-0000-0000-0000000000bb',
    event_id: '00000000-0000-0000-0000-0000000000cc',
    event_source: 'bond',
    event_type: 'deal.rotting',
    payload: { a: 1 },
    status: 'pending',
    attempt_count: 0,
    last_attempt_at: null,
    last_error: null,
    response_status_code: null,
    created_at: new Date(),
    delivered_at: null,
    next_retry_at: null,
    // The URL recorded when the delivery was queued; the worker delivers
    // only to it (a NULL or changed target is a failed delivery).
    target_url: webhookUrl,
  };
  const runner = {
    id: '00000000-0000-0000-0000-0000000000bb',
    org_id: '00000000-0000-0000-0000-0000000000aa',
    user_id: '00000000-0000-0000-0000-0000000000dd',
    webhook_url: webhookUrl,
    webhook_enabled: true,
    webhook_consecutive_failures: 0,
    webhook_last_success_at: null,
    webhook_last_failure_at: null,
  };
  const sets: Array<Record<string, unknown>> = [];
  const mockDb = {
    select: vi.fn().mockReturnValue({
      from: () => ({ leftJoin: () => ({ where: () => ({ limit: () => [{ delivery, runner }] }) }) }),
    }),
    update: vi.fn().mockImplementation(() => ({
      set: (v: Record<string, unknown>) => {
        sets.push(v);
        const returning = vi.fn().mockResolvedValue([]);
        return { where: () => Object.assign(Promise.resolve([]), { returning }) };
      },
    })),
    insert: vi.fn(),
    execute: vi.fn().mockResolvedValue([]),
  };
  vi.mocked(getDb).mockReturnValue(mockDb as never);
  const redis = { get: vi.fn().mockResolvedValue('signing-secret') } as unknown as Redis;
  const job = {
    id: 'job-1',
    data: { delivery_id: delivery.id },
    name: 'dispatch',
    queue: { add: vi.fn() },
  } as unknown as Job<AgentWebhookDispatchJobData>;
  return { sets, redis, job };
}

describe('agent webhook dispatcher destination rule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes redirect manual and records a 3xx as a failure without following it', async () => {
    const { sets, redis, job } = setup('https://runner.example.com/hook');
    const mockFetch = vi.fn(async () =>
      new Response(null, { status: 307, headers: { location: 'http://voice-agent:4003/x' } }),
    );

    await processAgentWebhookDispatchJob(job, redis, mockLogger, { fetchImpl: mockFetch as never }).catch(() => {});

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const init = (mockFetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(['manual', 'error']).toContain(init.redirect);
    expect(sets.some((s) => s.response_status_code === 307 && s.status === 'pending')).toBe(true);
  });

  it('never requests a stored URL on an internal destination', async () => {
    const { sets, redis, job } = setup('http://api:4000/internal');
    const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));

    await processAgentWebhookDispatchJob(job, redis, mockLogger, { fetchImpl: mockFetch as never }).catch(() => {});

    expect(mockFetch).not.toHaveBeenCalled();
    expect(sets.some((s) => typeof s.last_error === 'string' && s.last_error.includes('destination refused'))).toBe(true);
  });

  it('delivers to a receiver the operator listed as a webhook host', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'mock-receiver';
    try {
      const { sets, redis, job } = setup('http://mock-receiver:4000/hook');
      const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));
      await processAgentWebhookDispatchJob(job, redis, mockLogger, { fetchImpl: mockFetch as never });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sets.some((s) => s.status === 'delivered')).toBe(true);
    } finally {
      delete process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS;
    }
  });

  it('does not deliver to a host listed only for LLM use', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    try {
      const { redis, job } = setup('http://ollama:11434/hook');
      const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));
      await processAgentWebhookDispatchJob(job, redis, mockLogger, { fetchImpl: mockFetch as never }).catch(() => {});
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      delete process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS;
    }
  });

  it('delivers to a public runner URL', async () => {
    const { sets, redis, job } = setup('https://runner.example.com/hook');
    const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));

    await processAgentWebhookDispatchJob(job, redis, mockLogger, { fetchImpl: mockFetch as never });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sets.some((s) => s.status === 'delivered')).toBe(true);
  });
});
