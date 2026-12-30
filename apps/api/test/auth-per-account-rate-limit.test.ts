import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';

// The signed-in account routes that send mail or change credentials
// (/auth/resend-verification, /auth/me/email, /auth/change-password,
// /auth/switch-org) are rate-limited per account. The auth plugin sets
// request.user in a preHandler, so the limiter has to run as a preHandler
// too; at onRequest it only ever saw the client IP.

const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({ userFor: new Map<string, string>() }));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: { ...m.testEnv, LOG_LEVEL: 'silent' } };
});
vi.mock('../src/lib/email-queue.js', () => ({
  sendPasswordResetEmail: vi.fn(async () => true),
  sendEmailVerificationEmail: vi.fn(async () => true),
  sendEmailChangeNoticeEmail: vi.fn(async () => true),
  sendSignupConfirmationEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => true),
}));
vi.mock('../src/services/auth.service.js', async (importOriginal) => {
  const orig: Record<string, unknown> = await importOriginal();
  return {
    ...orig,
    reissueEmailVerificationToken: vi.fn(async () => ({ status: 'already_verified' })),
  };
});

import authRoutes from '../src/routes/auth.routes.js';

async function build() {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.decorateRequest('user', null);
  app.decorate('redis', { get: vi.fn(), set: vi.fn(), del: vi.fn(), incr: vi.fn() } as never);
  // Same phase as the real auth plugin (plugins/auth.ts): preHandler.
  app.addHook('preHandler', async (request) => {
    const who = h.userFor.get(String(request.headers['x-test-user'] ?? ''));
    (request as unknown as { user: unknown }).user = who
      ? { id: who, email: `${who}@company.example`, display_name: 'P', org_id: 'o', role: 'member' }
      : null;
  });
  await app.register(authRoutes);
  await app.ready();
  return app;
}

let app: Awaited<ReturnType<typeof build>>;

beforeEach(async () => {
  if (app) await app.close();
  h.userFor.clear();
  h.userFor.set('a', USER_A);
  h.userFor.set('b', USER_B);
  app = await build();
});

afterAll(async () => {
  await app?.close();
});

function resend(user: string | null, ip: string) {
  return app.inject({
    method: 'POST',
    url: '/auth/resend-verification',
    remoteAddress: ip,
    headers: user ? { 'x-test-user': user } : {},
  });
}

describe('per-account rate limit on /auth/resend-verification (3 per 15 minutes)', () => {
  it('counts one account across different client addresses', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await resend('a', `198.51.100.${i + 1}`)).statusCode).toBe(200);
    }
    expect((await resend('a', '198.51.100.99')).statusCode).toBe(429);
  });

  it('allowed: another account on the same address has its own allowance', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await resend('a', '198.51.100.7')).statusCode).toBe(200);
    }
    expect((await resend('b', '198.51.100.7')).statusCode).toBe(200);
  });

  it('unauthenticated requests are refused before they are counted', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await resend(null, '198.51.100.8')).statusCode).toBe(401);
    }
    expect((await resend('a', '198.51.100.8')).statusCode).toBe(200);
  });
});
