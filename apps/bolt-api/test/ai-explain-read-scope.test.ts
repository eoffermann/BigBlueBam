import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

// POST /ai/explain writes nothing, so 'read' API keys may call it;
// POST /ai/generate stays closed to them.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    LOG_LEVEL: 'silent',
  },
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => undefined }));

describe('bolt AI routes and read-only API keys', () => {
  it('admit read keys on /ai/explain only', async () => {
    const { default: aiRoutes } = await import('../src/routes/ai-assist.routes.js');
    const app = Fastify({ logger: false });
    const configs = new Map<string, Record<string, unknown> | undefined>();
    app.addHook('onRoute', (opts) => {
      const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
      for (const m of methods) configs.set(`${m} ${opts.url}`, opts.config as Record<string, unknown> | undefined);
    });
    await app.register(aiRoutes);
    await app.ready();
    await app.close();
    expect(configs.get('POST /ai/explain')?.readScopeAllowed).toBe(true);
    expect(configs.get('POST /ai/generate')?.readScopeAllowed).not.toBe(true);
  });
});
