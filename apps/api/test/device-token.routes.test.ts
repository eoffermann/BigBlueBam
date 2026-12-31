import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// The device-token routes in auth.routes.ts: POST/DELETE /auth/token,
// GET/DELETE /me/devices, and switch-org with a device token. Services are
// mocked; a test hook stands in for the auth plugin.

const USER_ID = '44444444-4444-4444-8444-444444444444';
const HOME_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '66666666-6666-4666-8666-666666666666';
const OTHER_DEVICE = '77777777-7777-4777-8777-777777777777';
const EXPIRES = new Date('2027-01-27T12:00:00.000Z');

const m = vi.hoisted(() => {
  class AuthError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number,
      public failureReason?: string,
    ) {
      super(message);
    }
  }
  return {
    AuthError,
    login: vi.fn(),
    createSession: vi.fn(),
    logout: vi.fn(),
    revokeDevice: vi.fn(),
    listDevices: vi.fn(),
    setDeviceActiveOrg: vi.fn(),
    recordFailure: vi.fn(),
    loginHistoryInsert: vi.fn(),
    resolveMembershipRole: vi.fn(async (): Promise<string | null> => 'member'),
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    COOKIE_SECURE: false,
    COOKIE_DOMAIN: undefined,
    NODE_ENV: 'test',
    PUBLIC_URL: 'http://localhost',
  },
}));

const orgRow: { role: string | null; group_id: string | null; [k: string]: unknown } = {
  org_id: '22222222-2222-4222-8222-222222222222',
  role: 'member',
  group_id: '33333333-3333-4333-8333-333333333333',
  is_default: false,
  joined_at: new Date(2026, 0, 2),
  org_name: 'Other',
  org_slug: 'other',
  org_logo_url: null,
};
function chain(result: unknown[]) {
  const p = Promise.resolve(result);
  const c = Object.assign(p, {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    limit: () => p,
    values: (v: unknown) => {
      m.loginHistoryInsert(v);
      return p;
    },
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: { select: () => chain([orgRow]), insert: () => chain([]) },
  connection: { end: vi.fn() },
}));

vi.mock('../src/services/auth.service.js', () => ({
  AuthError: m.AuthError,
  login: m.login,
  createSession: m.createSession,
  logout: m.logout,
  setSessionActiveOrgId: vi.fn(),
  getUserById: vi.fn(async () => ({
    id: USER_ID,
    email: 'u@example.com',
    display_name: 'U',
    avatar_url: null,
    // A SuperUser in the DB: the device payload must still report false.
    is_superuser: true,
    kind: 'human',
    timezone: 'UTC',
    notification_prefs: {},
    force_password_change: false,
    created_at: new Date('2026-01-01T00:00:00Z'),
  })),
}));

vi.mock('../src/services/device-session.service.js', () => ({
  revokeDevice: m.revokeDevice,
  listDevices: m.listDevices,
  setDeviceActiveOrg: m.setDeviceActiveOrg,
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user: unknown }, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
  buildAuthUser: vi.fn(async (row: { id: string; org_id: string }) => ({
    id: row.id,
    org_id: row.org_id,
    active_org_id: row.org_id,
    role: 'member',
    is_superuser: false,
    is_superuser_viewing: false,
  })),
}));

vi.mock('../src/plugins/csrf.js', () => ({ issueCsrfToken: vi.fn() }));
vi.mock('../src/lib/login-lockout.js', () => ({
  checkLockout: vi.fn(async () => false),
  recordFailure: m.recordFailure,
  clearLockout: vi.fn(),
  LOCKOUT_MESSAGE: 'locked',
}));
vi.mock('../src/services/permissions.service.js', () => ({
  computePermissionMatrix: vi.fn(async () => ({ 'bam.task.read': true })),
}));
vi.mock('../src/services/role-resolver.js', () => ({
  resolveUserOrgRole: vi.fn(async () => 'member'),
  resolveMembershipRole: m.resolveMembershipRole,
}));
vi.mock('../src/lib/email-queue.js', () => ({
  sendPasswordResetEmail: vi.fn(),
  sendEmailVerificationEmail: vi.fn(),
  sendEmailChangeNoticeEmail: vi.fn(),
  isSmtpConfigured: vi.fn(),
}));
vi.mock('../src/services/superuser-users.service.js', () => ({
  initiateEmailChange: vi.fn(),
  findUserByEmail: vi.fn(),
}));
vi.mock('../src/services/org.service.js', () => ({}));
vi.mock('../src/services/password-reset.service.js', () => ({}));
vi.mock('../src/services/platform-settings.service.js', () => ({ isPublicSignupDisabled: vi.fn() }));
vi.mock('../src/services/bootstrap-status.service.js', () => ({ invalidateBootstrapRequiredCache: vi.fn() }));
vi.mock('../src/services/superuser-audit.service.js', () => ({ logSuperuserAction: vi.fn() }));

const USER_ROW = {
  id: USER_ID,
  org_id: HOME_ORG,
  email: 'u@example.com',
  display_name: 'U',
  avatar_url: null,
  timezone: 'UTC',
  is_active: true,
  is_superuser: true,
  kind: 'human',
};

let app: FastifyInstance;

beforeAll(async () => {
  const { default: authRoutes } = await import('../src/routes/auth.routes.js');
  app = Fastify();
  await app.register(cookie);
  app.decorate('redis', {} as never);
  app.decorateRequest('user', null);
  app.decorateRequest('sessionId', null);
  app.decorateRequest('authMethod', null);
  app.decorateRequest('deviceSession', null);
  // Stand-in for the auth plugin: x-test-auth: device | web
  app.addHook('preHandler', async (request) => {
    const mode = request.headers['x-test-auth'];
    if (!mode) return;
    request.user = { id: USER_ID, org_id: HOME_ORG, active_org_id: HOME_ORG } as never;
    if (mode === 'device') {
      request.authMethod = 'device';
      request.sessionId = 'dev_secret';
      request.deviceSession = { id: 'dev_secret', device_id: DEVICE_ID, expires_at: EXPIRES };
    } else {
      request.authMethod = 'session';
      request.sessionId = 'web_sess';
    }
  });
  await app.register(authRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

const tokenBody = {
  email: 'u@example.com',
  password: 'correct horse',
  device_name: "Eddie's iPhone",
  platform: 'ios',
  app_id: 'com.bigblueceiling.bbam.banter',
};

describe('POST /auth/token', () => {
  it('returns a token, device, user, orgs and active org; sets no cookie', async () => {
    m.login.mockResolvedValue({
      user: USER_ROW,
      session: { id: 'dev_secret', device_id: DEVICE_ID, expires_at: EXPIRES },
      deviceToken: `bbs_${'Z'.repeat(43)}`,
    });
    const res = await app.inject({ method: 'POST', url: '/auth/token', payload: tokenBody });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.access_token).toBe(`bbs_${'Z'.repeat(43)}`);
    expect(data.token_type).toBe('Bearer');
    expect(data.expires_at).toBe(EXPIRES.toISOString());
    expect(data.device_id).toBe(DEVICE_ID);
    expect(data.user.id).toBe(USER_ID);
    expect(data.user.permissions).toEqual({ 'bam.task.read': true });
    // The effective flag of the device session, not the DB column.
    expect(data.user.is_superuser).toBe(false);
    expect(data.orgs[0]).toMatchObject({ org_id: OTHER_ORG, slug: 'other', role: 'member' });
    expect(data.active_org_id).toBe(HOME_ORG);
    expect(res.headers['set-cookie']).toBeUndefined();
    // The device info reached the login service.
    expect(m.login.mock.calls[0]?.[4]).toEqual({
      device_name: "Eddie's iPhone",
      platform: 'ios',
      app_id: 'com.bigblueceiling.bbam.banter',
    });
  });

  it('uses the same error envelope and lockout counting as web login', async () => {
    m.login.mockRejectedValue(
      new m.AuthError('INVALID_CREDENTIALS', 'Invalid email or password', 401, 'invalid_password'),
    );
    const res = await app.inject({ method: 'POST', url: '/auth/token', payload: tokenBody });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(m.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown platform', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/token',
      payload: { ...tokenBody, platform: 'windows' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(m.login).not.toHaveBeenCalled();
  });
});

describe('DELETE /auth/token', () => {
  it('signs out the current device', async () => {
    m.revokeDevice.mockResolvedValue(true);
    const res = await app.inject({ method: 'DELETE', url: '/auth/token', headers: { 'x-test-auth': 'device' } });
    expect(res.statusCode).toBe(204);
    expect(m.revokeDevice).toHaveBeenCalledWith(USER_ID, DEVICE_ID);
  });

  it('refuses a web session', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/auth/token', headers: { 'x-test-auth': 'web' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NOT_A_DEVICE_SESSION');
  });
});

describe('/me/devices', () => {
  it('lists device sessions, marks the current one, and never exposes the session id', async () => {
    m.listDevices.mockResolvedValue([
      {
        device_id: DEVICE_ID,
        device_name: "Eddie's iPhone",
        platform: 'ios',
        app_id: 'com.bigblueceiling.bbam.banter',
        created_at: new Date('2026-12-28T00:00:00Z'),
        last_used_at: null,
        expires_at: EXPIRES,
      },
      {
        device_id: OTHER_DEVICE,
        device_name: 'iPad',
        platform: 'ios',
        app_id: null,
        created_at: new Date('2026-12-20T00:00:00Z'),
        last_used_at: new Date('2026-12-21T00:00:00Z'),
        expires_at: EXPIRES,
      },
    ]);
    const res = await app.inject({ method: 'GET', url: '/me/devices', headers: { 'x-test-auth': 'device' } });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.map((d: { current: boolean }) => d.current)).toEqual([true, false]);
    expect(JSON.stringify(data)).not.toContain('dev_secret');
  });

  it('revokes a device by id, 404 when it is not the user\'s', async () => {
    m.revokeDevice.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const ok = await app.inject({
      method: 'DELETE',
      url: `/me/devices/${OTHER_DEVICE}`,
      headers: { 'x-test-auth': 'web' },
    });
    expect(ok.statusCode).toBe(204);
    expect(m.revokeDevice).toHaveBeenCalledWith(USER_ID, OTHER_DEVICE);
    const missing = await app.inject({
      method: 'DELETE',
      url: `/me/devices/${OTHER_DEVICE}`,
      headers: { 'x-test-auth': 'web' },
    });
    expect(missing.statusCode).toBe(404);
    const bad = await app.inject({ method: 'DELETE', url: '/me/devices/nope', headers: { 'x-test-auth': 'web' } });
    expect(bad.statusCode).toBe(404);
  });
});

describe('POST /auth/switch-org with a device token', () => {
  it('updates the device session in place: no new session, no cookie', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/switch-org',
      headers: { 'x-test-auth': 'device' },
      payload: { org_id: OTHER_ORG },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.active_org_id).toBe(OTHER_ORG);
    expect(m.setDeviceActiveOrg).toHaveBeenCalledWith('dev_secret', OTHER_ORG);
    expect(m.logout).not.toHaveBeenCalled();
    expect(m.createSession).not.toHaveBeenCalled();
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('still rotates a web session', async () => {
    m.createSession.mockResolvedValue({ id: 'new_web' });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/switch-org',
      headers: { 'x-test-auth': 'web' },
      payload: { org_id: OTHER_ORG },
    });
    expect(res.statusCode).toBe(200);
    expect(m.logout).toHaveBeenCalledWith('web_sess');
    expect(String(res.headers['set-cookie'])).toContain('session=new_web');
  });
});

// The roles these routes show are the roles access uses (membershipOrgRole):
// a membership with no org-scope group row is a guest, a custom group (a row
// whose group has no built-in role) is a member.
describe('displayed org roles match what access uses', () => {
  function withOrgRow(role: string | null, groupId: string | null) {
    const saved = { role: orgRow.role, group_id: orgRow.group_id };
    orgRow.role = role;
    orgRow.group_id = groupId;
    return () => {
      orgRow.role = saved.role;
      orgRow.group_id = saved.group_id;
    };
  }

  it('GET /auth/orgs shows guest for a membership with no group row and member for a custom group', async () => {
    let restore = withOrgRow(null, null);
    try {
      const res = await app.inject({ method: 'GET', url: '/auth/orgs', headers: { 'x-test-auth': 'web' } });
      expect(res.json().data.organizations[0].role).toBe('guest');
    } finally {
      restore();
    }
    restore = withOrgRow(null, '99999999-9999-4999-8999-999999999999');
    try {
      const res = await app.inject({ method: 'GET', url: '/auth/orgs', headers: { 'x-test-auth': 'web' } });
      expect(res.json().data.organizations[0].role).toBe('member');
    } finally {
      restore();
    }
  });

  it('POST /auth/switch-org shows guest for a membership with no group row (device and web)', async () => {
    const restore = withOrgRow(null, null);
    try {
      const device = await app.inject({
        method: 'POST',
        url: '/auth/switch-org',
        headers: { 'x-test-auth': 'device' },
        payload: { org_id: OTHER_ORG },
      });
      expect(device.json().data.role).toBe('guest');
      m.createSession.mockResolvedValue({ id: 'new_web' });
      const web = await app.inject({
        method: 'POST',
        url: '/auth/switch-org',
        headers: { 'x-test-auth': 'web' },
        payload: { org_id: OTHER_ORG },
      });
      expect(web.json().data.role).toBe('guest');
    } finally {
      restore();
    }
  });

  it('POST /auth/login shows guest when the home org has no group row', async () => {
    m.login.mockResolvedValue({ user: USER_ROW, session: { id: 'web_new' } });
    m.resolveMembershipRole.mockResolvedValueOnce(null);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'u@example.com', password: 'correct horse' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.user.role).toBe('guest');
    expect(m.resolveMembershipRole).toHaveBeenCalledWith(USER_ID, HOME_ORG);
  });
});
