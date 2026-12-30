import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

// GET /me/calendar.ics?token= accepts an API key. The key hash is checked
// first, for every candidate, and only then are expiry, a deactivated
// account and a disabled agent considered, as in plugins/auth.ts. So a key
// that matches but belongs to a disabled agent is refused after the hash
// check, and the response does not depend on which of those applies.

const { verify } = vi.hoisted(() => ({ verify: vi.fn(async () => true) }));
vi.mock('argon2', () => ({ default: { verify, hash: vi.fn() } }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});

import { apiKeyLookupHash } from '@bigbluebam/shared';
import { resetMockDb, setRows } from './helpers/table-mock-db.js';

const USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOKEN = 'bbam_abcdefghijklmnopqrstuvwxyz0123456789';

// The key is found by its lookup hash (the shared key rules), so its hash is
// checked before expiry and account state are looked at.
async function seed(opts: { expired?: boolean; isActive?: boolean; agentDisabled?: boolean }) {
  setRows('api_keys', [
    {
      apiKey: {
        id: 'key-1',
        user_id: USER,
        key_hash: 'hash',
        key_prefix: TOKEN.slice(0, 8),
        key_lookup: await apiKeyLookupHash(TOKEN),
        expires_at: opts.expired ? new Date(Date.now() - 60_000) : null,
      },
      user: { id: USER, is_active: opts.isActive ?? true },
      agent_disabled: opts.agentDisabled ?? false,
    },
  ]);
  setRows('tasks', []);
}

async function call() {
  const { default: icalRoutes } = await import('../src/routes/ical.routes.js');
  const app = Fastify();
  app.decorateRequest('user', null);
  await app.register(icalRoutes);
  await app.ready();
  const res = await app.inject({ method: 'GET', url: `/me/calendar.ics?token=${TOKEN}` });
  await app.close();
  return res;
}

beforeEach(() => verify.mockClear());
afterEach(() => resetMockDb());

describe('iCal feed token checks the key hash before the account state', () => {
  for (const [label, opts] of [
    ['a disabled agent', { agentDisabled: true }],
    ['a deactivated account', { isActive: false }],
    ['an expired key', { expired: true }],
  ] as const) {
    it(`refuses the key of ${label} after checking its hash`, async () => {
      await seed(opts);
      const res = await call();
      expect(res.statusCode).toBe(401);
      expect(verify).toHaveBeenCalledTimes(1);
    });
  }

  it('serves the feed for a valid key of an active account', async () => {
    await seed({});
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/calendar');
  });
});
