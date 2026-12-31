import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Banter's /v1/internal/* routes are service-to-service. When
// INTERNAL_SERVICE_SECRET is not configured no caller can authenticate, so
// every internal route refuses with 503 and does nothing. With the secret
// configured they behave as before: the right X-Internal-Secret gets
// through, a wrong or missing one gets 401.

const SECRET = 's'.repeat(32);

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: undefined as string | undefined,
  },
}));
vi.mock('../src/env.js', () => ({ env: mockEnv }));

const { postActivityFeedMessage, writeTranscriptSegment, sendInternalDm } = vi.hoisted(() => ({
  postActivityFeedMessage: vi.fn(async () => undefined),
  writeTranscriptSegment: vi.fn(async () => undefined),
  sendInternalDm: vi.fn(async () => ({})),
}));
vi.mock('../src/services/activity-feed.js', () => ({ postActivityFeedMessage }));
vi.mock('../src/services/transcription.js', () => ({ writeTranscriptSegment }));
vi.mock('../src/services/internal-dm.js', () => ({
  sendInternalDm,
  InternalDmError: class InternalDmError extends Error {},
}));

const ORG = '00000000-0000-4000-8000-000000000001';

async function buildApp() {
  const app = Fastify({ logger: false });
  const { default: routes } = await import('../src/routes/internal.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

function postFeed(app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/v1/internal/feed',
    headers,
    payload: { org_id: ORG, channel_slug: 'general', event_type: 'task.created', message: 'hello' },
  });
}

beforeEach(() => {
  postActivityFeedMessage.mockClear();
});

describe('Banter internal routes and the internal service secret', () => {
  it('refuses with 503 and does nothing when the secret is not configured', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    const app = await buildApp();
    for (const headers of [{}, { 'x-internal-secret': SECRET }]) {
      const res = await postFeed(app, headers);
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('INTERNAL_AUTH_UNCONFIGURED');
    }
    expect(postActivityFeedMessage).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts the configured secret and refuses a wrong or missing one', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();

    const ok = await postFeed(app, { 'x-internal-secret': SECRET });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ data: { success: true } });
    expect(postActivityFeedMessage).toHaveBeenCalledTimes(1);

    const wrong = await postFeed(app, { 'x-internal-secret': 't'.repeat(32) });
    expect(wrong.statusCode).toBe(401);
    const missing = await postFeed(app, {});
    expect(missing.statusCode).toBe(401);
    expect(postActivityFeedMessage).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('answers 401, not 500, for a header with the right character count but a different byte count', async () => {
    // Node decodes header bytes 0x80-0xFF as latin1, so one such byte is
    // one character in the string but two bytes once re-encoded as UTF-8.
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    const app = await buildApp();
    const res = await postFeed(app, { 'x-internal-secret': 's'.repeat(31) + '\u00e9' });
    expect(res.statusCode).toBe(401);
    expect(postActivityFeedMessage).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('POST /v1/internal/dm notify flag', () => {
  const FROM = '00000000-0000-4000-8000-0000000000a1';
  const TO = '00000000-0000-4000-8000-0000000000b2';

  async function postDm(extra: Record<string, unknown>) {
    mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    sendInternalDm.mockClear();
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/internal/dm',
      headers: { 'x-internal-secret': SECRET },
      payload: { org_id: ORG, from_user_id: FROM, to_user_id: TO, content: 'hello', ...extra },
    });
    await app.close();
    return res;
  }

  it('passes notify: false through to the DM service', async () => {
    const res = await postDm({ notify: false, source: 'bam-notification' });
    expect(res.statusCode).toBe(201);
    expect(sendInternalDm).toHaveBeenCalledWith(expect.objectContaining({ notify: false }));
  });

  it('leaves notify unset for a caller that does not send it (Bureau leave-a-note)', async () => {
    const res = await postDm({ source: 'bureau-knock-note' });
    expect(res.statusCode).toBe(201);
    const args = (sendInternalDm.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(args.notify).toBeUndefined();
  });

  it('rejects a notify value that is not a boolean', async () => {
    const res = await postDm({ notify: 'no' });
    expect(res.statusCode).not.toBe(201);
    expect(sendInternalDm).not.toHaveBeenCalled();
  });
});
