import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { INTERNAL_ADDRESS_KEYS } from '@bigbluebam/shared/internal-addresses';
import { healthCheckPlugin } from '../src/index.js';

const BOOK_KEYS = INTERNAL_ADDRESS_KEYS['book-api'] ?? [];
const allSet = Object.fromEntries(
  BOOK_KEYS.map((k) => [k, `http://${k.toLowerCase()}.railway.internal:8080`]),
);

async function boot(env: Record<string, string | undefined>) {
  const lines: string[] = [];
  const app = Fastify({
    logger: { level: 'error', stream: { write: (l: string) => lines.push(l) } },
  });
  await app.register(healthCheckPlugin, { service: 'book-api', env });
  await app.ready();
  return { app, lines };
}

describe('health plugin internal address check', () => {
  it('on Railway with a key unset: logs an error, /health stays 200, readiness is 503', async () => {
    const { app, lines } = await boot({
      RAILWAY_ENVIRONMENT_ID: 'env-1',
      ...allSet,
      BOND_API_INTERNAL_URL: undefined,
    });
    expect(lines.join('')).toContain('INTERNAL ADDRESS MISSING: book-api');
    expect(lines.join('')).toContain('BOND_API_INTERNAL_URL (unset)');

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(503);
    const body = ready.json();
    expect(body.checks.internal_addresses).toBe('error');
    expect(body.internal_address_problems).toEqual([
      { key: 'BOND_API_INTERNAL_URL', problem: 'unset' },
    ]);
    await app.close();
  });

  it('on Railway with every key set: ready, no error logged', async () => {
    const { app, lines } = await boot({ RAILWAY_ENVIRONMENT_ID: 'env-1', ...allSet });
    expect(lines).toEqual([]);
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().checks.internal_addresses).toBe('ok');
    await app.close();
  });

  it('under Docker Compose: no check at all', async () => {
    const { app, lines } = await boot({});
    expect(lines).toEqual([]);
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().checks).toEqual({});
    await app.close();
  });
});
