import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';

// The internal service secret guards /tools/call. A value copied from the
// public .env.example (or any other example value) must not start a
// production mcp-server; a generated value must.

const OLD_EXAMPLE_VALUE = 'changeme-generate-a-32-char-random-string-for-production';

describe('mcp-server refuses example secrets in production', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.INTERNAL_SERVICE_SECRET;
    delete process.env.INTERNAL_HELPDESK_SECRET;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  async function load() {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { loadEnv } = await import('../src/env.js');
    return loadEnv;
  }

  it('refuses the old .env.example INTERNAL_SERVICE_SECRET with NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_SERVICE_SECRET = OLD_EXAMPLE_VALUE;
    const loadEnv = await load();
    expect(() => loadEnv()).toThrow(/INTERNAL_SERVICE_SECRET/);
  });

  it('refuses an example INTERNAL_HELPDESK_SECRET, which /tools/call falls back to', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_HELPDESK_SECRET = OLD_EXAMPLE_VALUE;
    const loadEnv = await load();
    expect(() => loadEnv()).toThrow(/INTERNAL_HELPDESK_SECRET/);
  });

  it('the error names the variable but not its value', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_SERVICE_SECRET = OLD_EXAMPLE_VALUE;
    const loadEnv = await load();
    try {
      loadEnv();
      throw new Error('expected loadEnv to throw');
    } catch (err) {
      expect(String(err)).not.toContain(OLD_EXAMPLE_VALUE);
    }
  });

  it('starts in production with a generated secret', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INTERNAL_SERVICE_SECRET = randomBytes(32).toString('hex');
    const loadEnv = await load();
    expect(() => loadEnv()).not.toThrow();
  });

  it('only warns outside production so local stacks keep working', async () => {
    process.env.NODE_ENV = 'development';
    process.env.INTERNAL_SERVICE_SECRET = OLD_EXAMPLE_VALUE;
    const loadEnv = await load();
    expect(() => loadEnv()).not.toThrow();
    expect(console.warn).toHaveBeenCalled();
  });
});
