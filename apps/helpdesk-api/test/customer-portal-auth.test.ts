import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Customer accounts belong to one portal (lib/customer-portal.ts):
//   - registration needs a portal that exists (the org has Helpdesk
//     enabled, i.e. a helpdesk_settings row);
//   - the email verification requirement at login is read from the
//     customer's own portal settings, not from whichever org's settings
//     row happens to come first;
//   - signing out works from any portal, other account routes do not.

vi.hoisted(() => {
  process.env.REQUIRE_EMAIL_VERIFICATION = 'true';
});

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://test:test@localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./support/drizzle-chain-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => 'hashed'), verify: vi.fn(async () => true) },
}));
vi.mock('../src/lib/login-lockout.js', () => ({
  checkLockout: vi.fn(async () => false),
  recordFailure: vi.fn(async () => {}),
  clearLockout: vi.fn(async () => {}),
  LOCKOUT_MESSAGE: 'locked',
}));

import { reset, state, type DbCall } from './support/drizzle-chain-mock.js';
import resolveTenantPlugin from '../src/middleware/resolve-tenant.js';
import authRoutes from '../src/routes/auth.routes.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // Helpdesk never enabled
const ORGS = [
  { id: ORG_A, slug: 'org-a', name: 'Org A' },
  { id: ORG_B, slug: 'org-b', name: 'Org B' },
  { id: ORG_C, slug: 'org-c', name: 'Org C' },
];
// Org B (verification required) is deliberately the first settings row
// returned by an unordered read; org A's portal is the oldest.
const SETTINGS_ROWS = [
  {
    id: 'hs-b',
    org_id: ORG_B,
    require_email_verification: true,
    allowed_email_domains: [],
    created_at: new Date('2026-06-01T00:00:00Z'),
  },
  {
    id: 'hs-a',
    org_id: ORG_A,
    require_email_verification: false,
    allowed_email_domains: [],
    created_at: new Date('2026-01-01T00:00:00Z'),
  },
];

let loginUser: Record<string, unknown> | null;
let sessionUser: Record<string, unknown> | null;
let noPortals: boolean;

function resolver(call: DbCall): unknown {
  const text = call.whereText ?? '';
  if (call.op === 'execute') return [{ helpdesk_signup_disabled: false }];
  if (call.op === 'select' && call.table === 'organizations') {
    const org = ORGS.find((o) => text.includes(`"${o.slug}"`));
    return org ? [org] : [];
  }
  if (call.op === 'select' && call.table === 'helpdesk_settings') {
    if (noPortals) return [];
    if (!text) {
      // No org named: an unordered read returns org B's row first; ordered
      // by created_at, the oldest portal (org A) comes first.
      if (call.orderText?.includes('created_at')) {
        return [...SETTINGS_ROWS].sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
      }
      return [SETTINGS_ROWS[0]];
    }
    return SETTINGS_ROWS.filter((s) => text.includes(s.org_id));
  }
  if (call.op === 'select' && call.table === 'helpdesk_users') {
    // Existing-email check on register sees no account; login sees loginUser
    // when the lookup is scoped to loginUser's own org.
    if (!call.methods.includes('limit') || !loginUser || !text.includes('customer@')) return [];
    return text.includes(String(loginUser.org_id)) ? [loginUser] : [];
  }
  if (call.op === 'insert' && call.table === 'helpdesk_users') {
    return [{ id: 'new-user', email_verified: true, ...(call.values as object) }];
  }
  return [];
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(resolveTenantPlugin);
  app.decorateRequest('helpdeskUser', null);
  app.decorateRequest('helpdeskSessionId', null);
  app.addHook('preHandler', async (request) => {
    (request as any).helpdeskUser = sessionUser;
    (request as any).helpdeskSessionId = sessionUser ? 'session-1' : null;
  });
  await app.register(authRoutes);
  await app.ready();
  return app;
}

let app: FastifyInstance;

beforeEach(async () => {
  loginUser = null;
  sessionUser = null;
  noPortals = false;
  reset(resolver);
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
});

function register(slug: string | null) {
  return app.inject({
    method: 'POST',
    url: '/helpdesk/auth/register',
    headers: slug ? { 'x-org-slug': slug } : {},
    payload: { email: 'new@example.com', display_name: 'New', password: 'a-long-password-123' },
  });
}

function login(slug: string | null) {
  return app.inject({
    method: 'POST',
    url: '/helpdesk/auth/login',
    headers: slug ? { 'x-org-slug': slug } : {},
    payload: { email: 'customer@example.com', password: 'a-long-password-123' },
  });
}

describe('register and login without a portal header use the oldest portal', () => {
  // Direct API clients may leave out X-Org-Slug (the portal SPA always
  // sends it). They land on the same portal every time: the oldest one.
  it('registers the account on the oldest portal, not whichever settings row comes first', async () => {
    const res = await register(null);
    expect(res.statusCode).toBe(201);
    const insert = state.calls.find((c) => c.op === 'insert' && c.table === 'helpdesk_users');
    expect((insert?.values as { org_id: string }).org_id).toBe(ORG_A);
  });

  it('signs in a customer of the oldest portal', async () => {
    loginUser = {
      id: 'c0000000-0000-4000-8000-00000000000a',
      email: 'customer@example.com',
      display_name: 'Customer',
      password_hash: 'hashed',
      is_active: true,
      email_verified: true,
      org_id: ORG_A,
    };
    const res = await login(null);
    expect(res.statusCode).toBe(200);
  });

  it('refuses to register an account with no portal at all, writing nothing', async () => {
    noPortals = true;
    const res = await register(null);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('HELPDESK_NOT_CONFIGURED');
    expect(state.calls.some((c) => c.op === 'insert' && c.table === 'helpdesk_users')).toBe(false);
  });
});

describe('customer registration needs an enabled portal', () => {
  it('refuses to register an account on an org that never enabled Helpdesk', async () => {
    const res = await register('org-c');
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('HELPDESK_NOT_CONFIGURED');
    expect(state.calls.some((c) => c.op === 'insert' && c.table === 'helpdesk_users')).toBe(false);
  });

  it('registers an account on an enabled portal, tied to that org', async () => {
    const res = await register('org-a');
    expect(res.statusCode).toBe(201);
    const insert = state.calls.find((c) => c.op === 'insert' && c.table === 'helpdesk_users');
    expect((insert?.values as { org_id: string }).org_id).toBe(ORG_A);
  });
});

describe('login email verification follows the customer own portal', () => {
  const base = {
    id: 'c0000000-0000-4000-8000-00000000000a',
    email: 'customer@example.com',
    display_name: 'Customer',
    password_hash: 'hashed',
    is_active: true,
    email_verified: false,
  };

  it('lets an unverified customer of a portal without the requirement sign in', async () => {
    loginUser = { ...base, org_id: ORG_A };
    const res = await login('org-a');
    expect(res.statusCode).toBe(200);
  });

  it('stops an unverified customer of a portal that requires verification', async () => {
    loginUser = { ...base, org_id: ORG_B };
    const res = await login('org-b');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('account routes and the customer portal', () => {
  const customer = {
    id: 'c0000000-0000-4000-8000-00000000000a',
    email: 'customer@example.com',
    display_name: 'Customer',
    email_verified: true,
    is_active: true,
    org_id: ORG_A,
  };

  it('answers /auth/me on the customer own portal', async () => {
    sessionUser = customer;
    const res = await app.inject({ method: 'GET', url: '/helpdesk/auth/me', headers: { 'x-org-slug': 'org-a' } });
    expect(res.statusCode).toBe(200);
  });

  it('refuses /auth/me on another org portal', async () => {
    sessionUser = customer;
    const res = await app.inject({ method: 'GET', url: '/helpdesk/auth/me', headers: { 'x-org-slug': 'org-b' } });
    expect(res.statusCode).toBe(403);
  });

  it('signs out from any portal', async () => {
    sessionUser = customer;
    const res = await app.inject({ method: 'POST', url: '/helpdesk/auth/logout', headers: { 'x-org-slug': 'org-b' } });
    expect(res.statusCode).toBe(200);
  });
});
