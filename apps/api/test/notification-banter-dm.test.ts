import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// The banter_dm fan-out channel posts to banter-api's POST /v1/internal/dm.
// These tests capture the request the api sends and replay it into banter's
// real route (with banter's DM service stubbed), so the header and body are
// checked against the schema banter actually enforces.

const SECRET = 's'.repeat(32);
const ORG = '00000000-0000-4000-8000-000000000001';
const ACTOR = '00000000-0000-4000-8000-0000000000a1';
const ASSIGNEE = '00000000-0000-4000-8000-0000000000b2';

const { apiEnv, banterEnv, sendInternalDm } = vi.hoisted(() => ({
  apiEnv: {
    REDIS_URL: 'redis://localhost:6379',
    NODE_ENV: 'test',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32) as string | undefined,
  },
  banterEnv: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
  },
  sendInternalDm: vi.fn(async () => ({ channel_id: 'c1', message_id: 'm1' })),
}));

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(() => ({ add: vi.fn() })),
}));
vi.mock('ioredis', () => ({ default: vi.fn().mockImplementation(() => ({})) }));
vi.mock('../src/env.js', () => ({ env: apiEnv }));

// banter-api's route module and the services it calls.
vi.mock('../../banter-api/src/env.js', () => ({ env: banterEnv }));
vi.mock('../../banter-api/src/services/activity-feed.js', () => ({
  postActivityFeedMessage: vi.fn(),
}));
vi.mock('../../banter-api/src/services/transcription.js', () => ({
  writeTranscriptSegment: vi.fn(),
}));
vi.mock('../../banter-api/src/services/internal-dm.js', () => ({
  sendInternalDm,
  InternalDmError: class InternalDmError extends Error {},
}));

import { fanoutNotification } from '../src/services/notification-fanout.service.js';

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

let captured: Captured[] = [];

beforeEach(() => {
  captured = [];
  sendInternalDm.mockClear();
  apiEnv.INTERNAL_SERVICE_SECRET = SECRET;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      captured.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ data: {} }), { status: 201 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function buildBanter() {
  const app = Fastify({ logger: false });
  const { default: routes } = await import('../../banter-api/src/routes/internal.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

const payload = {
  recipient_user_id: ASSIGNEE,
  subject: 'Task assigned: Fix login bug',
  body: 'Alice assigned you to "Fix login bug" in project Acme.',
  url: '/b3/tasks/t1',
  org_id: ORG,
  actor_name: 'Alice',
  actor_user_id: ACTOR,
};

describe('banter_dm notification channel', () => {
  it('sends a request that banter /v1/internal/dm accepts', async () => {
    const results = await fanoutNotification(payload, ['banter_dm']);
    expect(results).toEqual([{ channel: 'banter_dm', status: 'sent' }]);
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(new URL(req.url).pathname).toBe('/v1/internal/dm');

    const banter = await buildBanter();
    const res = await banter.inject({
      method: 'POST',
      url: '/v1/internal/dm',
      headers: req.headers,
      payload: req.body as Record<string, unknown>,
    });
    expect(res.statusCode).toBe(201);
    expect(sendInternalDm).toHaveBeenCalledTimes(1);
    expect(sendInternalDm).toHaveBeenCalledWith(
      expect.objectContaining({
        org_id: ORG,
        from_user_id: ACTOR,
        to_user_id: ASSIGNEE,
        content: expect.stringContaining('Task assigned: Fix login bug'),
      }),
    );
    await banter.close();
  });

  it('asks banter not to add its own dm notification, since Bam writes the bell row', async () => {
    await fanoutNotification(payload, ['banter_dm']);
    const req = captured[0]!;
    expect(req.body).toMatchObject({ source: 'bam-notification', notify: false });

    const banter = await buildBanter();
    const res = await banter.inject({
      method: 'POST',
      url: '/v1/internal/dm',
      headers: req.headers,
      payload: req.body as Record<string, unknown>,
    });
    expect(res.statusCode).toBe(201);
    expect(sendInternalDm).toHaveBeenCalledWith(expect.objectContaining({ notify: false }));
    await banter.close();
  });

  it('skips the DM when there is no actor to send it as', async () => {
    const { actor_user_id: _omit, ...noActor } = payload;
    const results = await fanoutNotification(noActor, ['banter_dm']);
    expect(results[0]?.status).toBe('skipped');
    expect(captured).toHaveLength(0);
  });

  it('skips the DM when the internal service secret is not configured', async () => {
    apiEnv.INTERNAL_SERVICE_SECRET = undefined;
    const results = await fanoutNotification(payload, ['banter_dm']);
    expect(results[0]?.status).toBe('skipped');
    expect(captured).toHaveLength(0);
  });

  it('keeps the content within the banter limit', async () => {
    await fanoutNotification({ ...payload, body: 'x'.repeat(5000) }, ['banter_dm']);
    const body = captured[0]!.body as { content: string };
    expect(body.content.length).toBeLessThanOrEqual(4000);
  });
});
