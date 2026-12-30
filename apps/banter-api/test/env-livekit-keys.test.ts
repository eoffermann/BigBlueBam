import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';

// Anyone who has LiveKit's public development pair (devkey/secret) can mint
// a token for any room on a LiveKit server that accepts it. banter-api
// refuses to start with NODE_ENV=production while LIVEKIT_API_KEY or
// LIVEKIT_API_SECRET holds a development value, unless the operator sets
// LIVEKIT_ALLOW_DEV_KEYS=1 for a local stack. A generated pair, or no
// LiveKit at all, starts normally.

describe('banter-api LiveKit keys at boot', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      SESSION_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    };
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    delete process.env.LIVEKIT_ALLOW_DEV_KEYS;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  const load = () => import('../src/env.js');

  it('refuses the devkey/secret pair in production', async () => {
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secret';
    await expect(load()).rejects.toThrow('process.exit(1)');
    const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(' ');
    expect(logged).toMatch(/LIVEKIT_API_KEY/);
  });

  it('starts with the development pair when LIVEKIT_ALLOW_DEV_KEYS=1, with a warning', async () => {
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secret';
    process.env.LIVEKIT_ALLOW_DEV_KEYS = '1';
    const { env } = await load();
    expect(env.LIVEKIT_API_KEY).toBe('devkey');
    expect(console.warn).toHaveBeenCalled();
  });

  it('starts in production with a generated pair', async () => {
    process.env.LIVEKIT_API_KEY = `API${randomBytes(8).toString('hex')}`;
    process.env.LIVEKIT_API_SECRET = randomBytes(32).toString('hex');
    const { env } = await load();
    expect(env.LIVEKIT_API_SECRET).toHaveLength(64);
  });

  it('starts in production with LiveKit left unconfigured', async () => {
    const { env } = await load();
    expect(env.LIVEKIT_API_KEY).toBe('');
  });

  it('outside production the development pair only warns', async () => {
    process.env.NODE_ENV = 'development';
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secret';
    await expect(load()).resolves.toBeDefined();
    expect(console.warn).toHaveBeenCalled();
  });
});
