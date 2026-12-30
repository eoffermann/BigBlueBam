import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

// POST /availability/meeting-time-mixed only reads calendars (the MCP tool
// book_find_meeting_time_for_users calls it), so 'read' API keys may call
// it. Routes that change data stay closed to 'read' keys.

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

async function routeConfigs(): Promise<Map<string, Record<string, unknown> | undefined>> {
  const { default: availabilityRoutes } = await import('../src/routes/availability.routes.js');
  const app = Fastify({ logger: false });
  // The permissions plugin decorates requireCan in the real server.
  app.decorate('requireCan', () => async () => {});
  const configs = new Map<string, Record<string, unknown> | undefined>();
  app.addHook('onRoute', (opts) => {
    const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
    for (const m of methods) configs.set(`${m} ${opts.url}`, opts.config as Record<string, unknown> | undefined);
  });
  await app.register(availabilityRoutes);
  await app.ready();
  await app.close();
  return configs;
}

describe('availability routes and read-only API keys', () => {
  it('admit read keys on the read-only meeting-time POST', async () => {
    const configs = await routeConfigs();
    expect(configs.get('POST /availability/meeting-time-mixed')?.readScopeAllowed).toBe(true);
  });

  it('keep read keys off routes that change data', async () => {
    const configs = await routeConfigs();
    expect(configs.get('PUT /working-hours')?.readScopeAllowed).not.toBe(true);
  });
});
