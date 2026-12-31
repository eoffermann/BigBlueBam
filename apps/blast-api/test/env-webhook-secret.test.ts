import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';

// docker-compose passes BLAST_WEBHOOK_SECRET=${BLAST_WEBHOOK_SECRET:-}, so an
// operator who has not set it yet hands blast-api an empty string. That must
// boot as "not configured" (the webhooks then answer 503), not stop the
// service. A real value of 16+ characters is kept; a shorter one still
// stops the boot.

describe('blast-api BLAST_WEBHOOK_SECRET at boot', () => {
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
    delete process.env.BLAST_WEBHOOK_SECRET;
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

  it('boots with an empty value and treats it as not configured', async () => {
    process.env.BLAST_WEBHOOK_SECRET = '';
    const { env } = await load();
    expect(env.BLAST_WEBHOOK_SECRET).toBeUndefined();
  });

  it('keeps a real value', async () => {
    const secret = randomBytes(32).toString('hex');
    process.env.BLAST_WEBHOOK_SECRET = secret;
    const { env } = await load();
    expect(env.BLAST_WEBHOOK_SECRET === secret).toBe(true);
  });

  it('refuses a value shorter than 16 characters', async () => {
    process.env.BLAST_WEBHOOK_SECRET = 'short';
    await expect(load()).rejects.toThrow('process.exit(1)');
  });
});
