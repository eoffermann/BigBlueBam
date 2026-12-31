// The pattern-match worker checks a subscriber's channel access through the
// api's internal visibility preflight, POST /internal/visibility/can-access
// on the api's internal URL with X-Internal-Service-Secret (as the Feed
// fan-in does), pinned to the subscription's org. It does not call the
// public /v1/visibility/can_access (which needs a user session) and has no
// local fallback check: anything but an explicit allow drops the match.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from 'pino';
import type { BanterPatternSpec } from '@bigbluebam/shared';
import * as job from '../src/jobs/banter-pattern-match.job.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const API = 'http://api:4000/';
const SECRET = 'x'.repeat(40);
const AGENT = '00000000-0000-4000-8000-0000000000a7';
const CHANNEL = '00000000-0000-4000-8000-0000000000a8';
const ORG = '00000000-0000-4000-8000-0000000000a9';

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

describe('pattern-match channel access uses the internal visibility route', () => {
  const realFetch = globalThis.fetch;
  let calls: Call[];

  function stubFetch(status: number, body: unknown) {
    globalThis.fetch = vi.fn(async (input: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({
        url: String(input),
        headers: { ...(init?.headers ?? {}) },
        body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
      });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    calls = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('posts to the api internal can-access route with the service secret and the org', async () => {
    stubFetch(200, { allowed: true, reason: 'ok' });
    const canAccess = job.buildPatternMatchCanAccess(logger, { apiInternalUrl: API, internalServiceSecret: SECRET });
    await expect(canAccess(AGENT, CHANNEL, ORG)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://api:4000/internal/visibility/can-access');
    expect(calls[0]!.headers['X-Internal-Service-Secret']).toBe(SECRET);
    expect(calls[0]!.body).toEqual({
      asker_user_id: AGENT,
      entity_type: 'banter.channel',
      entity_id: CHANNEL,
      org_id: ORG,
    });
  });

  it('drops on an explicit refusal', async () => {
    stubFetch(200, { allowed: false, reason: 'not_found' });
    const canAccess = job.buildPatternMatchCanAccess(logger, { apiInternalUrl: API, internalServiceSecret: SECRET });
    await expect(canAccess(AGENT, CHANNEL, ORG)).resolves.toBe(false);
  });

  it('drops when the preflight answers non-ok, with no other lookup', async () => {
    stubFetch(401, { error: { code: 'UNAUTHORIZED' } });
    const canAccess = job.buildPatternMatchCanAccess(logger, { apiInternalUrl: API, internalServiceSecret: SECRET });
    await expect(canAccess(AGENT, CHANNEL, ORG)).resolves.toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('passes the subscription org to the access check for each match', async () => {
    const canAccessChannel = vi.fn().mockResolvedValue(false);
    await job.handleIncomingMessage(
      {
        room: `banter:channel:${CHANNEL}`,
        event: {
          type: 'message.created',
          data: { message: { id: 'm1', channel_id: CHANNEL, author_id: 'someone', content_plain: 'Is the deploy done?' } },
          timestamp: '2026-12-30T00:00:00Z',
        },
      },
      {
        listActiveSubscriptions: vi.fn().mockResolvedValue([
          {
            id: 'sub-1',
            org_id: ORG,
            subscriber_user_id: AGENT,
            channel_id: CHANNEL,
            pattern_spec: { kind: 'interrogative' } as BanterPatternSpec,
            rate_limit_per_hour: 30,
          },
        ]),
        loadAgentPolicy: vi.fn().mockResolvedValue(null),
        canAccessChannel,
        checkRateLimitSub: vi.fn().mockResolvedValue(true),
        checkRateLimitSubscriber: vi.fn().mockResolvedValue(true),
        publishMatched: vi.fn(),
        markMatched: vi.fn(),
        logger,
      },
    );
    expect(canAccessChannel).toHaveBeenCalledWith(AGENT, CHANNEL, ORG);
  });
});
