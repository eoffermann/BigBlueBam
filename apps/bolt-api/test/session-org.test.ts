import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Org resolution in bolt-api's real auth plugin. bolt-api already honoured
// sessions.active_org_id, but treated it like an X-Org-Id header: a session
// org the user had since been removed from gave 403 on every request. The
// order must match banter-api, apps/api and the other satellites (#518):
// X-Org-Id (member only, else 403), then sessions.active_org_id (a stale one
// falls through), then the default membership. Only the database is mocked.

const HOME_ORG = '11111111-1111-4111-8111-111111111111'; // default membership
const OTHER_ORG = '22222222-2222-4222-8222-222222222222'; // second membership
const STRANGER_ORG = '33333333-3333-4333-8333-333333333333'; // not a member
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN = `bbs_${'E'.repeat(43)}`;

const { state } = vi.hoisted(() => ({
  state: { sessionOrg: null as string | null, executeQueue: [] as unknown[][] },
}));

vi.mock('argon2', () => ({ default: { verify: vi.fn(), hash: vi.fn() } }));

const memberships = [
  { org_id: HOME_ORG, role: 'member', is_default: true, joined_at: new Date(2026, 0, 1) },
  { org_id: OTHER_ORG, role: 'admin', is_default: false, joined_at: new Date(2026, 0, 2) },
];

function cookieRow() {
  return {
    session: {
      id: 'web',
      expires_at: new Date(Date.now() + 3_600_000),
      active_org_id: state.sessionOrg,
    },
    user: {
      id: USER_ID,
      org_id: HOME_ORG,
      email: 'u@example.com',
      display_name: 'U',
      avatar_url: null,
      timezone: 'UTC',
      is_active: true,
      is_superuser: false,
    },
  };
}

// The session lookup selects { session, user } and ends in .limit(); the
// membership query is awaited straight off .where().
function chain(kind: 'session' | 'other') {
  const c = Object.assign(Promise.resolve(memberships), {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    set: () => c,
    limit: async () => (kind === 'session' ? [cookieRow()] : memberships),
  });
  return c;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: (cols?: Record<string, unknown>) =>
      chain(cols && 'session' in cols ? 'session' : 'other'),
    update: () => chain('other'),
    execute: () => Promise.resolve(state.executeQueue.shift() ?? []),
  },
}));

function deviceRow(activeOrgId: string | null) {
  return {
    id: 'dev_secret',
    device_id: '66666666-6666-4666-8666-666666666666',
    expires_at: new Date(Date.now() + 30 * 24 * 3600_000 - 60_000), // fresh: no slide
    last_used_at: new Date(),
    active_org_id: activeOrgId,
    user_id: USER_ID,
    org_id: HOME_ORG,
    email: 'u@example.com',
    display_name: 'U',
    avatar_url: null,
    timezone: 'UTC',
    is_active: true,
    is_superuser: false,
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
  state.sessionOrg = null;
  state.executeQueue.length = 0;
});

const web = { cookie: 'session=web' };

describe('bolt-api auth: org resolution order (#518)', () => {
  it("uses the cookie session's active org over the default membership", async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: web });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ org_id: OTHER_ORG, active_org_id: OTHER_ORG, role: 'admin' });
  });

  it('lets X-Org-Id override the session org', async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { ...web, 'x-org-id': HOME_ORG },
    });
    expect(res.json().user.org_id).toBe(HOME_ORG);
  });

  it('falls back to the default membership when the session org is not a membership', async () => {
    state.sessionOrg = STRANGER_ORG;
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: web });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.org_id).toBe(HOME_ORG);
  });

  it('returns 403 for an X-Org-Id the user is not a member of', async () => {
    state.sessionOrg = OTHER_ORG;
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { ...web, 'x-org-id': STRANGER_ORG },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it("uses the device session's active org for a Bearer device token", async () => {
    state.executeQueue.push([deviceRow(OTHER_ORG)]);
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.org_id).toBe(OTHER_ORG);
  });

  it("falls back to the default when a device session's org is not a membership", async () => {
    state.executeQueue.push([deviceRow(STRANGER_ORG)]);
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.org_id).toBe(HOME_ORG);
  });
});
