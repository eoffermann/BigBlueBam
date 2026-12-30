import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

// POST /apps/:id/watches/test is a dry run that writes nothing, so 'read'
// API keys may call it; creating a watch stays closed to them.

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
vi.mock('../src/services/watch.service.js', () => ({}));

describe('blip watch routes and read-only API keys', () => {
  it('admit read keys on the watch dry run only', async () => {
    const { default: watchRoutes } = await import('../src/routes/watches.routes.js');
    const app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => undefined);
    const configs = new Map<string, Record<string, unknown> | undefined>();
    app.addHook('onRoute', (opts) => {
      const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
      for (const m of methods) configs.set(`${m} ${opts.url}`, opts.config as Record<string, unknown> | undefined);
    });
    await app.register(watchRoutes);
    await app.ready();
    await app.close();
    expect(configs.get('POST /apps/:id/watches/test')?.readScopeAllowed).toBe(true);
    const creates = [...configs.entries()].filter(([k]) => k.startsWith('POST ') && !k.endsWith('/test'));
    expect(creates.length).toBeGreaterThan(0);
    for (const [, cfg] of creates) expect(cfg?.readScopeAllowed).not.toBe(true);
    // The dynamic import above loads the real auth plugin graph, which can
    // take longer than the 5s default on a loaded machine.
  }, 60_000);
});
