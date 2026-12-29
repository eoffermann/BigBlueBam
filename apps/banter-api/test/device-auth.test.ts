import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Device (bbs_) Bearer tokens through Banter's real auth plugin and its copy
// of lib/device-auth.ts. Only the database is mocked: db.execute answers the
// device lookups in order, db.select answers the membership query.

const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '66666666-6666-4666-8666-666666666666';
const TOKEN = `bbs_${'B'.repeat(43)}`;

const { executeQueue, executed, argonVerify } = vi.hoisted(() => ({
  executeQueue: [] as unknown[][],
  executed: [] as string[],
  argonVerify: vi.fn(),
}));

vi.mock('argon2', () => ({ default: { verify: argonVerify, hash: vi.fn() } }));

function chain(result: unknown[]) {
  const p = Promise.resolve(result);
  const c = Object.assign(p, {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: () => p,
  });
  return c;
}

// Pull the literal SQL text out of a drizzle sql`` object for assertions.
function sqlText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map((c) => {
      const v = (c as { value?: unknown }).value;
      return Array.isArray(v) ? v.join('') : '';
    })
    .join('?');
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: () =>
      chain([
        { org_id: '11111111-1111-4111-8111-111111111111', role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
        { org_id: '22222222-2222-4222-8222-222222222222', role: 'member', is_default: false, joined_at: new Date(2026, 0, 2) },
      ]),
    update: () => chain([]),
    execute: (q: unknown) => {
      executed.push(sqlText(q));
      return Promise.resolve(executeQueue.shift() ?? []);
    },
  },
  connection: { end: vi.fn() },
}));

function sessionRow(over: Record<string, unknown> = {}) {
  return {
    id: 'dev_secret',
    device_id: DEVICE_ID,
    expires_at: new Date(Date.now() + 29 * 24 * 3600_000), // > 1h behind: slides
    last_used_at: null,
    active_org_id: null,
    user_id: USER_ID,
    org_id: HOME_ORG,
    email: 'u@example.com',
    display_name: 'U',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
    ...over,
  };
}

let app: FastifyInstance;

beforeAll(async () => {
  const { default: authPlugin, requireAuth } = await import('../src/plugins/auth.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(authPlugin);
  app.get('/whoami', { preHandler: [requireAuth] }, async (request) => ({ user: request.user }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  executeQueue.length = 0;
  executed.length = 0;
});

const bearer = { authorization: `Bearer ${TOKEN}` };

describe('device token auth (Banter)', () => {
  it('authenticates by token hash, slides the expiry and sets the header', async () => {
    executeQueue.push([sessionRow()]);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(USER_ID);
    expect(executed[0]).toContain("s.kind = 'device'");
    expect(executed[0]).not.toContain(TOKEN); // the raw token is never in the query
    expect(executed[1]).toContain('UPDATE sessions SET expires_at');
    const header = new Date(String(res.headers['x-session-expires-at'])).getTime();
    expect(header).toBeGreaterThan(Date.now() + 29.9 * 24 * 3600_000);
  });

  it("uses the device session's active org", async () => {
    executeQueue.push([sessionRow({ active_org_id: OTHER_ORG })]);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().user.active_org_id).toBe(OTHER_ORG);
  });

  it('strips platform SuperUser powers', async () => {
    executeQueue.push([sessionRow({ is_superuser: true })]);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().user.is_superuser).toBe(false);
  });

  it('reports SESSION_REVOKED from a tombstone and never tries API keys', async () => {
    argonVerify.mockClear();
    executeQueue.push([], [{ expires_at: new Date(Date.now() + 3600_000) }]);
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('SESSION_REVOKED');
    expect(executed[1]).toContain('device_session_revocations');
    expect(argonVerify).not.toHaveBeenCalled();
  });

  it('reports SESSION_EXPIRED and INVALID_TOKEN', async () => {
    executeQueue.push([sessionRow({ expires_at: new Date(Date.now() - 1000) })]);
    let res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().error.code).toBe('SESSION_EXPIRED');
    executeQueue.push([], []);
    res = await app.inject({ method: 'GET', url: '/whoami', headers: bearer });
    expect(res.json().error.code).toBe('INVALID_TOKEN');
  });
});
