import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Helpdesk administration (settings, the admin project picker, customer
// upsert and ticket analytics) belongs to the owners and admins of the org
// whose helpdesk it is. Admin routes act on one of the caller's own orgs:
// the one named by X-Org-Slug when sent, otherwise the caller's active Bam
// org.

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://test:test@localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
  },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./support/drizzle-chain-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

// Agent keys: the token text names the Bam user that owns it and the org
// the key was issued for (helpdesk_agent_api_keys.org_id).
vi.mock('../src/lib/agent-auth.js', () => ({
  verifyAgentApiKey: vi.fn(async (_req: unknown, token: string | undefined) => {
    const map: Record<string, { keyId: string; userId: string; orgId: string | null }> = {
      'hdag_owner_of_b_key': {
        keyId: 'key-owner-b',
        userId: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
        orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
      'hdag_member_of_a_key': {
        keyId: 'key-member-a',
        userId: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
        orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    };
    return token ? map[token] ?? null : null;
  }),
  requireAgentAuth: vi.fn(),
}));

vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => {}) }));

vi.mock('argon2', () => ({
  default: { hash: vi.fn(async () => '$argon2id$new'), verify: vi.fn(async () => false) },
  hash: vi.fn(async () => '$argon2id$new'),
  verify: vi.fn(async () => false),
}));

import { reset, state, type DbCall } from './support/drizzle-chain-mock.js';
import resolveTenantPlugin from '../src/middleware/resolve-tenant.js';
import settingsRoutes from '../src/routes/settings.routes.js';
import helpdeskUsersRoutes from '../src/routes/users.routes.js';
import analyticsRoutes from '../src/routes/analytics.routes.js';

// ── fixtures ────────────────────────────────────────────────────────────────

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORGS = [
  { id: ORG_A, slug: 'org-a', name: 'Org A' },
  { id: ORG_B, slug: 'org-b', name: 'Org B' },
];

const ADMIN_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'; // admin of A, member of B
const MEMBER_A = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2'; // member of A only
const OWNER_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'; // owner of B only
const SUPERUSER = '5e5e5e5e-0000-4000-8000-000000000001';
const INACTIVE_ADMIN_A = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';

const MEMBERSHIPS: Record<string, Array<{ org_id: string; role: string | null; is_default: boolean }>> = {
  [ADMIN_A]: [
    { org_id: ORG_A, role: 'admin', is_default: true },
    { org_id: ORG_B, role: 'member', is_default: false },
  ],
  [MEMBER_A]: [{ org_id: ORG_A, role: 'member', is_default: true }],
  [OWNER_B]: [{ org_id: ORG_B, role: 'owner', is_default: true }],
  [SUPERUSER]: [],
  [INACTIVE_ADMIN_A]: [{ org_id: ORG_A, role: 'admin', is_default: true }],
};

const SESSIONS: Record<
  string,
  { user_id: string; active_org_id: string | null; is_active: boolean; is_superuser: boolean }
> = {
  'sess-admin-a': { user_id: ADMIN_A, active_org_id: null, is_active: true, is_superuser: false },
  'sess-member-a': { user_id: MEMBER_A, active_org_id: null, is_active: true, is_superuser: false },
  'sess-owner-b': { user_id: OWNER_B, active_org_id: ORG_B, is_active: true, is_superuser: false },
  'sess-superuser': { user_id: SUPERUSER, active_org_id: null, is_active: true, is_superuser: true },
  'sess-inactive-admin-a': {
    user_id: INACTIVE_ADMIN_A,
    active_org_id: null,
    is_active: false,
    is_superuser: false,
  },
};

const PROJECT_A = 'ad000000-0000-4000-8000-00000000000a';
const PROJECT_B = 'bd000000-0000-4000-8000-00000000000b';
const PROJECTS = [
  { id: PROJECT_A, org_id: ORG_A, slug: 'support-a', name: 'Support A' },
  { id: PROJECT_B, org_id: ORG_B, slug: 'support-b', name: 'Support B' },
];
const PHASE_A = 'af000000-0000-4000-8000-00000000000a';
const PHASE_B = 'bf000000-0000-4000-8000-00000000000b';
const PHASES = [
  { id: PHASE_A, project_id: PROJECT_A, org_id: ORG_A },
  { id: PHASE_B, project_id: PROJECT_B, org_id: ORG_B },
];

const SETTINGS_A = {
  id: 'hs-a',
  org_id: ORG_A,
  require_email_verification: true,
  allowed_email_domains: ['org-a.example'],
  default_project_id: null,
  default_phase_id: null,
  categories: ['A-cat'],
  welcome_message: 'Welcome to A',
};
const SETTINGS_B = {
  id: 'hs-b',
  org_id: ORG_B,
  require_email_verification: true,
  allowed_email_domains: ['org-b.example'],
  default_project_id: null,
  default_phase_id: null,
  categories: ['B-cat'],
  welcome_message: 'Welcome to B',
};
let settingsRows: Array<Record<string, unknown>>;

const CUSTOMER_HASH = '$argon2id$v=19$m=65536,t=3,p=4$customer-hash-value';
const CUSTOMER_TOKEN = 'legacy-plaintext-verification-token';
const CUSTOMER_A = {
  id: 'c0000000-0000-4000-8000-00000000000a',
  org_id: ORG_A,
  email: 'customer@org-a.example',
  display_name: 'Customer',
  password_hash: CUSTOMER_HASH,
  email_verified: false,
  email_verification_token: CUSTOMER_TOKEN,
  email_verification_token_hash: null,
  email_verification_sent_at: null,
  is_active: true,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
};
const CUSTOMER_SUMMARY_KEYS = [
  'created_at',
  'display_name',
  'email',
  'email_verified',
  'id',
  'is_active',
  'org_id',
  'updated_at',
];

function knownIdIn(text: string, ids: string[]): string | undefined {
  return ids.find((id) => text.includes(id));
}

function resolver(call: DbCall): unknown {
  const text = call.sqlText ?? call.whereText ?? '';

  if (call.op === 'execute') {
    if (/FROM\s+sessions/i.test(text)) {
      const sid = Object.keys(SESSIONS).find((k) => text.includes(`"${k}"`));
      if (!sid) return [];
      const s = SESSIONS[sid]!;
      return [{ id: sid, ...s, org_id: MEMBERSHIPS[s.user_id]?.[0]?.org_id ?? null }];
    }
    if (/organization_memberships/i.test(text)) {
      const uid = knownIdIn(text, Object.keys(MEMBERSHIPS));
      return uid ? MEMBERSHIPS[uid]! : [];
    }
    if (/FROM\s+organizations/i.test(text)) {
      const oid = knownIdIn(text, ORGS.map((o) => o.id));
      return oid ? [{ id: oid }] : [];
    }
    return [];
  }

  if (call.op === 'select' && call.table === 'organizations') {
    const org = ORGS.find((o) => text.includes(`"${o.slug}"`));
    return org ? [org] : [];
  }
  if (call.op === 'select' && call.table === 'projects') {
    return PROJECTS.filter((p) => {
      if (!text.includes(p.org_id)) return false;
      const namesAProject = PROJECTS.some((q) => text.includes(q.id));
      return namesAProject ? text.includes(p.id) : true;
    });
  }
  if (call.op === 'select' && call.table === 'phases') {
    const namesProject = PROJECTS.some((p) => text.includes(p.id));
    return PHASES.filter(
      (ph) => text.includes(ph.id) && (!namesProject || text.includes(ph.project_id)),
    );
  }
  if (call.op === 'select' && call.table === 'helpdesk_settings') {
    const scoped = settingsRows.filter((r) => text.includes(String(r.org_id)));
    // An unscoped LIMIT 1 hands back whichever row the database returns first.
    return text.length === 0 ? settingsRows : scoped;
  }
  if (call.op === 'update' && call.table === 'helpdesk_settings') {
    const row = settingsRows.find((r) => text.includes(String(r.id)));
    return row ? [{ ...row, ...(call.set as object) }] : [];
  }
  if (call.op === 'insert' && call.table === 'helpdesk_settings') {
    return [{ id: 'hs-new', ...(call.values as object) }];
  }
  if (call.op === 'select' && call.table === 'helpdesk_users') {
    return text.includes(ORG_A) ? [CUSTOMER_A] : [];
  }
  if (call.op === 'update' && call.table === 'helpdesk_users') {
    return [{ ...CUSTOMER_A, ...(call.set as object) }];
  }
  if (call.op === 'insert' && call.table === 'helpdesk_users') {
    return [{ user: { ...CUSTOMER_A, ...(call.values as object) }, created: true }];
  }
  return [];
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(resolveTenantPlugin);
  await app.register(settingsRoutes);
  await app.register(helpdeskUsersRoutes);
  await app.register(analyticsRoutes);
  await app.ready();
  return app;
}

function settingsWrites(): DbCall[] {
  return state.calls.filter(
    (c) => (c.op === 'update' || c.op === 'insert') && c.table === 'helpdesk_settings',
  );
}

function customerWrites(): DbCall[] {
  return state.calls.filter(
    (c) => (c.op === 'update' || c.op === 'insert') && c.table === 'helpdesk_users',
  );
}

let app: FastifyInstance;

beforeEach(async () => {
  settingsRows = [SETTINGS_A, SETTINGS_B];
  reset(resolver);
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
});

// ── settings ────────────────────────────────────────────────────────────────

describe('helpdesk settings: only owners and admins of the org', () => {
  it('org B settings are changed only by owners and admins of org B', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-member-a' },
      headers: { 'x-org-slug': 'org-b' },
      payload: { allowed_email_domains: [], require_email_verification: false },
    });
    expect(res.statusCode).toBe(403);
    expect(settingsWrites()).toEqual([]);
  });

  it('a plain member cannot change the settings of their own org', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-member-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: { require_email_verification: false },
    });
    expect(res.statusCode).toBe(403);
    expect(settingsWrites()).toEqual([]);
  });

  it('a plain member with no header is refused too', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-member-a' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('org-a.example');
  });

  it('the admin role counts only in the org where it is held', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
      headers: { 'x-org-slug': 'org-b' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('org-b.example');
  });

  it('a deactivated account is not accepted', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-inactive-admin-a' },
      headers: { 'x-org-slug': 'org-a' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('no credentials at all gets 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      headers: { 'x-org-slug': 'org-a' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('with no header an admin gets their own org settings', async () => {
    settingsRows = [SETTINGS_B, SETTINGS_A];
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.org_id).toBe(ORG_A);
    expect(res.body).not.toContain('org-b.example');
    const reads = state.calls.filter((c) => c.op === 'select' && c.table === 'helpdesk_settings');
    for (const r of reads) expect(r.whereText ?? '').toContain(ORG_A);
  });

  it('an owner whose active Bam org is B gets B settings with no header', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-owner-b' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.org_id).toBe(ORG_B);
  });

  it('an admin updates their own org settings with an in-org default project and phase', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: {
        require_email_verification: false,
        default_project_id: PROJECT_A,
        default_phase_id: PHASE_A,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.org_id).toBe(ORG_A);
    const writes = settingsWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.whereText).toContain('hs-a');
    expect(writes[0]!.set).toMatchObject({ default_project_id: PROJECT_A, default_phase_id: PHASE_A });
  });

  it('the first settings save for an org creates that org row', async () => {
    settingsRows = [SETTINGS_A];
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-owner-b' },
      headers: { 'x-org-slug': 'org-b' },
      payload: { welcome_message: 'Hello from B' },
    });
    expect(res.statusCode).toBe(201);
    const writes = settingsWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.op).toBe('insert');
    expect(writes[0]!.values).toMatchObject({ org_id: ORG_B, welcome_message: 'Hello from B' });
  });

  it('a SuperUser can manage any org helpdesk', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-superuser' },
      headers: { 'x-org-slug': 'org-b' },
      payload: { welcome_message: 'Platform notice' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.org_id).toBe(ORG_B);
  });

  it('reading settings shows a stored default project and phase of the same org', async () => {
    settingsRows = [{ ...SETTINGS_A, default_project_id: PROJECT_A, default_phase_id: PHASE_A }];
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ default_project_id: PROJECT_A, default_phase_id: PHASE_A });
  });

  it('reading settings shows a stored default project of another org as unset', async () => {
    settingsRows = [{ ...SETTINGS_A, default_project_id: PROJECT_B, default_phase_id: PHASE_B }];
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ default_project_id: null, default_phase_id: null });
  });

  it('reading settings shows a stored default phase outside the default project as unset', async () => {
    settingsRows = [{ ...SETTINGS_A, default_project_id: PROJECT_A, default_phase_id: PHASE_B }];
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ default_project_id: PROJECT_A, default_phase_id: null });
  });

  it('default_project_id must be a project of the same org', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: { default_project_id: PROJECT_B },
    });
    expect(res.statusCode).toBe(400);
    expect(settingsWrites()).toEqual([]);
  });

  it('default_phase_id must be a phase of a project in the same org', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-admin-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: { default_phase_id: PHASE_B },
    });
    expect(res.statusCode).toBe(400);
    expect(settingsWrites()).toEqual([]);
  });

  it('default_phase_id must belong to the chosen default project', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/helpdesk/settings',
      cookies: { session: 'sess-owner-b' },
      headers: { 'x-org-slug': 'org-b' },
      payload: { default_project_id: PROJECT_B, default_phase_id: PHASE_A },
    });
    expect(res.statusCode).toBe(400);
    expect(settingsWrites()).toEqual([]);
  });
});

// ── admin project picker ───────────────────────────────────────────────────

describe('helpdesk admin project list', () => {
  it('an owner using an agent key lists the projects of their own org', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/admin/projects',
      headers: { 'x-agent-key': 'hdag_owner_of_b_key', 'x-org-slug': 'org-b' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((p: { id: string }) => p.id)).toEqual([PROJECT_B]);
  });

  it('an agent key of a plain member is refused', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/admin/projects',
      headers: { 'x-agent-key': 'hdag_member_of_a_key', 'x-org-slug': 'org-a' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('an agent key acts only in orgs its owner administers', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/admin/projects',
      headers: { 'x-agent-key': 'hdag_owner_of_b_key', 'x-org-slug': 'org-a' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(PROJECT_A);
  });
});

// ── public settings ────────────────────────────────────────────────────────

describe('helpdesk public settings', () => {
  it('returns the named org public fields', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/public-settings',
      headers: { 'x-org-slug': 'org-b' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.welcome_message).toBe('Welcome to B');
  });

  it('with no org named, returns the defaults', async () => {
    const res = await app.inject({ method: 'GET', url: '/helpdesk/public-settings' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.welcome_message).toBeNull();
    expect(state.calls.some((c) => c.table === 'helpdesk_settings')).toBe(false);
  });
});

// ── customer upsert ────────────────────────────────────────────────────────

describe('helpdesk customer upsert', () => {
  it('customers of org A are managed only by owners and admins of org A', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/helpdesk-users/upsert',
      cookies: { session: 'sess-owner-b' },
      headers: { 'x-org-slug': 'org-a' },
      payload: {
        email: 'new@org-a.example',
        display_name: 'New Customer',
        password: 'a-long-enough-password',
        email_verified: true,
      },
    });
    expect(res.statusCode).toBe(403);
    expect(customerWrites()).toEqual([]);
  });

  it('a plain member cannot upsert customers in their own org', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/helpdesk-users/upsert',
      cookies: { session: 'sess-member-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: { email: 'customer@org-a.example', display_name: 'x' },
    });
    expect(res.statusCode).toBe(403);
    expect(customerWrites()).toEqual([]);
  });

  it('an admin updates a customer in their org and gets the fixed customer summary', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/helpdesk-users/upsert',
      cookies: { session: 'sess-admin-a' },
      headers: { 'x-org-slug': 'org-a' },
      payload: { email: 'customer@org-a.example', display_name: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(CUSTOMER_HASH);
    expect(res.body).not.toContain(CUSTOMER_TOKEN);
    const json = res.json() as { data: Record<string, unknown> };
    expect(Object.keys(json.data).sort()).toEqual(CUSTOMER_SUMMARY_KEYS);
    expect(json.data).toMatchObject({ id: CUSTOMER_A.id, org_id: ORG_A, display_name: 'Renamed' });
  });

  it('an admin creating a customer gets the fixed customer summary', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/helpdesk-users/upsert',
      cookies: { session: 'sess-owner-b' },
      headers: { 'x-org-slug': 'org-b' },
      payload: { email: 'new@org-b.example', display_name: 'New', password: 'a-long-enough-password' },
    });
    expect(res.statusCode).toBe(201);
    const json = res.json() as { data: Record<string, unknown> };
    expect(Object.keys(json.data).sort()).toEqual(CUSTOMER_SUMMARY_KEYS);
    expect(json.data.org_id).toBe(ORG_B);
  });
});

// ── analytics ──────────────────────────────────────────────────────────────

describe('helpdesk ticket count-by-phrase', () => {
  const url =
    '/v1/tickets/analytics/count-by-phrase?phrase=refund&buckets=day&since=2026-01-01T00:00:00Z';

  it('a plain member is refused', async () => {
    const res = await app.inject({ method: 'GET', url, cookies: { session: 'sess-member-a' } });
    expect(res.statusCode).toBe(403);
    expect(state.calls.some((c) => (c.sqlText ?? '').includes('FROM tickets'))).toBe(false);
  });

  it('an admin only counts tickets of their own org', async () => {
    const res = await app.inject({ method: 'GET', url, cookies: { session: 'sess-admin-a' } });
    expect(res.statusCode).toBe(200);
    const countSql = state.calls
      .filter((c) => c.op === 'execute' && (c.sqlText ?? '').includes('FROM tickets'))
      .map((c) => c.sqlText ?? '');
    expect(countSql.length).toBe(1);
    expect(countSql[0]).toContain(ORG_A);
    expect(countSql[0]).not.toContain(ORG_B);
  });
});
