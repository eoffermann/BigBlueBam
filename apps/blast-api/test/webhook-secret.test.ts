// The email provider's bounce and complaint webhooks
// (POST /webhooks/bounce, POST /webhooks/complaint) prove who is calling with
// the X-Webhook-Secret header. While BLAST_WEBHOOK_SECRET is not set nobody
// can prove that, so both refuse with 503 and record nothing, and blast-api
// says so once at startup. With the secret set, the header is compared in
// constant time: the right one is accepted, a wrong or missing one gets 401.
import { Writable } from 'node:stream';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

const SECRET = 'w'.repeat(32);

const { mockEnv, processBounce, processComplaint, timingSafeEqualSpy } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    BLAST_WEBHOOK_SECRET: undefined as string | undefined,
  },
  processBounce: vi.fn(async () => ({ processed: true })),
  processComplaint: vi.fn(async () => ({ processed: true })),
  timingSafeEqualSpy: { fn: null as null | ReturnType<typeof vi.fn> },
}));

vi.mock('node:crypto', async (orig) => {
  const actual = await orig<typeof import('node:crypto')>();
  const spy = vi.fn(actual.timingSafeEqual);
  timingSafeEqualSpy.fn = spy;
  return { ...actual, default: { ...actual, timingSafeEqual: spy }, timingSafeEqual: spy };
});
vi.mock('../src/env.js', () => ({ env: mockEnv }));
vi.mock('../src/services/webhook.service.js', () => ({ processBounce, processComplaint }));

const BOUNCE = { email: 'castaway@example.com', bounce_type: 'hard' as const };
const COMPLAINT = { email: 'castaway@example.com' };

async function buildApp(logLines?: string[]) {
  // Fresh module each time so the once-per-process startup warning is seen.
  vi.resetModules();
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logLines?.push(String(chunk));
      cb();
    },
  });
  const app = Fastify({ logger: { level: 'warn', stream } });
  const { default: webhookRoutes } = await import('../src/routes/webhooks.routes.js');
  await app.register(webhookRoutes, { prefix: '/v1' });
  await app.ready();
  return app;
}

type App = Awaited<ReturnType<typeof buildApp>>;
const post = (app: App, path: 'bounce' | 'complaint', headers: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url: `/v1/webhooks/${path}`,
    headers,
    payload: path === 'bounce' ? BOUNCE : COMPLAINT,
  });

beforeEach(() => {
  processBounce.mockClear();
  processComplaint.mockClear();
  timingSafeEqualSpy.fn?.mockClear();
});

describe('Blast provider webhooks and BLAST_WEBHOOK_SECRET', () => {
  it('unset: both webhooks answer 503 and record nothing; startup says so once', async () => {
    mockEnv.BLAST_WEBHOOK_SECRET = undefined;
    const lines: string[] = [];
    const app = await buildApp(lines);
    const atStartup = lines.filter((l) => l.includes('BLAST_WEBHOOK_SECRET'));
    expect(atStartup).toHaveLength(1);

    for (const path of ['bounce', 'complaint'] as const) {
      for (const headers of [{}, { 'x-webhook-secret': SECRET }]) {
        const res = await post(app, path, headers);
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({
          error: {
            code: 'BLAST_WEBHOOK_UNCONFIGURED',
            message: expect.any(String),
            details: [],
            request_id: expect.any(String),
          },
        });
      }
    }
    expect(processBounce).not.toHaveBeenCalled();
    expect(processComplaint).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes('BLAST_WEBHOOK_SECRET'))).toHaveLength(1);
    await app.close();
  });

  it('set: the right secret is accepted after a constant-time compare', async () => {
    mockEnv.BLAST_WEBHOOK_SECRET = SECRET;
    const app = await buildApp();
    const bounce = await post(app, 'bounce', { 'x-webhook-secret': SECRET });
    expect(bounce.statusCode).toBe(200);
    const complaint = await post(app, 'complaint', { 'x-webhook-secret': SECRET });
    expect(complaint.statusCode).toBe(200);
    expect(processBounce).toHaveBeenCalledTimes(1);
    expect(processComplaint).toHaveBeenCalledTimes(1);
    expect(timingSafeEqualSpy.fn).toHaveBeenCalled();
    await app.close();
  });

  it('set: a wrong, wrong-length or missing secret gets 401 and records nothing', async () => {
    mockEnv.BLAST_WEBHOOK_SECRET = SECRET;
    const app = await buildApp();
    for (const path of ['bounce', 'complaint'] as const) {
      for (const headers of [{ 'x-webhook-secret': 'x'.repeat(32) }, { 'x-webhook-secret': 'short' }, {}]) {
        const res = await post(app, path, headers);
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({
          error: {
            code: 'WEBHOOK_AUTH_FAILED',
            message: expect.any(String),
            details: [],
            request_id: expect.any(String),
          },
        });
      }
    }
    expect(processBounce).not.toHaveBeenCalled();
    expect(processComplaint).not.toHaveBeenCalled();
    expect(timingSafeEqualSpy.fn).toHaveBeenCalled();
    await app.close();
  });

  it('set: a secret with the same character count but a longer UTF-8 encoding gets 401', async () => {
    mockEnv.BLAST_WEBHOOK_SECRET = SECRET;
    const app = await buildApp();
    // Same number of characters as SECRET, one byte longer in UTF-8.
    const sameCharsMoreBytes = 'w'.repeat(SECRET.length - 1) + '\u00e9';
    expect(sameCharsMoreBytes.length).toBe(SECRET.length);
    for (const path of ['bounce', 'complaint'] as const) {
      const res = await post(app, path, { 'x-webhook-secret': sameCharsMoreBytes });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('WEBHOOK_AUTH_FAILED');
    }
    expect(processBounce).not.toHaveBeenCalled();
    expect(processComplaint).not.toHaveBeenCalled();
    await app.close();
  });
});
