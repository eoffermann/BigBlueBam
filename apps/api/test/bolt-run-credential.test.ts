/**
 * Bolt automation actions act as the automation owner, in the automation
 * org, with no more rights than the owner has there. These tests cover the
 * decision rules and the internal exchange route the worker calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const SECRET = 's'.repeat(40);

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 's'.repeat(40) as string | undefined,
  },
}));

vi.mock('../src/env.js', () => ({ env: mockEnv }));

vi.mock('../src/db/index.js', () => ({
  db: {},
  connection: { end: vi.fn() },
}));

const { loadFacts, mint, revoke } = vi.hoisted(() => ({
  loadFacts: vi.fn(),
  mint: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock('../src/services/bolt-run-credential.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/bolt-run-credential.service.js')>();
  return {
    ...real,
    loadRunIdentityFacts: loadFacts,
    mintRunCredential: mint,
    revokeRunCredential: revoke,
  };
});

const { decideRunIdentity, scopeForRole } = await import(
  '../src/services/bolt-run-credential.service.js'
);
type Facts = Parameters<typeof decideRunIdentity>[1];
const { default: routes } = await import('../src/routes/internal-bolt-run-credential.routes.js');

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const AUTOMATION = '33333333-3333-4333-8333-333333333333';
const KEY_ID = '44444444-4444-4444-8444-444444444444';

function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, updated_by: OWNER },
    owner: { id: OWNER, is_active: true, is_superuser: false },
    ownerIsMember: true,
    ownerRole: 'member',
    ...overrides,
  };
}

describe('decideRunIdentity', () => {
  it('acts as the owner in the automation org with a scope no wider than the owner role', () => {
    expect(decideRunIdentity(ORG_A, facts())).toEqual({
      ok: true,
      userId: OWNER,
      orgId: ORG_A,
      scope: 'read_write',
    });
  });

  it('gives an org admin owner admin scope, so admin-only actions in their own org still work', () => {
    const d = decideRunIdentity(ORG_A, facts({ ownerRole: 'admin' }));
    expect(d).toMatchObject({ ok: true, orgId: ORG_A, scope: 'admin' });
  });

  it('maps every role to the narrowest matching key scope', () => {
    expect(scopeForRole('owner')).toBe('admin');
    expect(scopeForRole('admin')).toBe('admin');
    expect(scopeForRole('member')).toBe('read_write');
    expect(scopeForRole('viewer')).toBe('read');
    expect(scopeForRole('guest')).toBe('read');
    expect(scopeForRole('something-new')).toBe('read');
  });

  it('refuses when the requested org is not the automation org', () => {
    expect(decideRunIdentity(ORG_B, facts())).toMatchObject({
      ok: false,
      status: 403,
      code: 'ORG_MISMATCH',
    });
  });

  it('refuses when the automation does not exist', () => {
    expect(decideRunIdentity(ORG_A, facts({ automation: null }))).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('refuses when the owner is gone, deactivated, or no longer a member of the org', () => {
    expect(decideRunIdentity(ORG_A, facts({ owner: null }))).toMatchObject({
      ok: false,
      code: 'OWNER_NOT_FOUND',
    });
    expect(
      decideRunIdentity(ORG_A, facts({ owner: { id: OWNER, is_active: false, is_superuser: false } })),
    ).toMatchObject({ ok: false, code: 'OWNER_INACTIVE' });
    expect(decideRunIdentity(ORG_A, facts({ ownerIsMember: false }))).toMatchObject({
      ok: false,
      code: 'OWNER_NOT_MEMBER',
    });
  });

  it('runs a SuperUser-owned automation that its owner changed last', () => {
    const d = decideRunIdentity(
      ORG_A,
      facts({ owner: { id: OWNER, is_active: true, is_superuser: true }, ownerRole: 'owner' }),
    );
    expect(d).toMatchObject({ ok: true, userId: OWNER, orgId: ORG_A });
  });

  it('does not run a SuperUser-owned automation that someone else changed last', () => {
    const d = decideRunIdentity(
      ORG_A,
      facts({
        automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, updated_by: ADMIN },
        owner: { id: OWNER, is_active: true, is_superuser: true },
        ownerRole: 'owner',
      }),
    );
    expect(d).toMatchObject({ ok: false, code: 'SUPERUSER_OWNER_CHANGED_BY_OTHER' });
  });

  it('still runs an ordinary owner automation that an org admin edited (no false deny)', () => {
    const d = decideRunIdentity(
      ORG_A,
      facts({ automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, updated_by: ADMIN } }),
    );
    expect(d).toMatchObject({ ok: true, userId: OWNER });
  });
});

describe('POST /internal/bolt/run-credential', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    loadFacts.mockReset();
    mint.mockReset();
    revoke.mockReset();
    app = Fastify({ logger: false });
    await app.register(routes);
    await app.ready();
  });

  it('refuses to serve when the internal secret is not configured', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/bolt/run-credential',
        headers: { 'x-internal-secret': SECRET },
        payload: { automation_id: AUTOMATION, org_id: ORG_A },
      });
      expect(res.statusCode).toBe(503);
      expect(mint).not.toHaveBeenCalled();
    } finally {
      mockEnv.INTERNAL_SERVICE_SECRET = SECRET;
    }
  });

  it('refuses without the internal secret', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      payload: { automation_id: AUTOMATION, org_id: ORG_A },
    });
    expect(res.statusCode).toBe(401);
    expect(loadFacts).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });

  it('mints a credential for the owner pinned to the automation org', async () => {
    loadFacts.mockResolvedValue(facts({ ownerRole: 'admin' }));
    const expiresAt = new Date(Date.now() + 900_000);
    mint.mockResolvedValue({ token: 'tok', keyId: KEY_ID, expiresAt });

    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-service-secret': SECRET },
      payload: { automation_id: AUTOMATION, org_id: ORG_A },
    });

    expect(res.statusCode).toBe(201);
    expect(loadFacts).toHaveBeenCalledWith(AUTOMATION);
    expect(mint).toHaveBeenCalledWith({ ok: true, userId: OWNER, orgId: ORG_A, scope: 'admin' });
    expect(JSON.parse(res.body).data).toEqual({
      token: 'tok',
      key_id: KEY_ID,
      expires_at: expiresAt.toISOString(),
      user_id: OWNER,
      org_id: ORG_A,
      scope: 'admin',
    });
  });

  it('refuses a request for an org other than the automation org and mints nothing', async () => {
    loadFacts.mockResolvedValue(facts());
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-secret': SECRET },
      payload: { automation_id: AUTOMATION, org_id: ORG_B },
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('ORG_MISMATCH');
    expect(mint).not.toHaveBeenCalled();
  });

  it('rejects a malformed body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-secret': SECRET },
      payload: { automation_id: 'nope' },
    });
    expect(res.statusCode).toBe(400);
    expect(loadFacts).not.toHaveBeenCalled();
  });

  it('revokes a run credential', async () => {
    revoke.mockResolvedValue(true);
    const res = await app.inject({
      method: 'DELETE',
      url: `/internal/bolt/run-credential/${KEY_ID}`,
      headers: { 'x-internal-secret': SECRET },
    });
    expect(res.statusCode).toBe(204);
    expect(revoke).toHaveBeenCalledWith(KEY_ID);
  });

  it('reports 404 when the key is not a run credential', async () => {
    revoke.mockResolvedValue(false);
    const res = await app.inject({
      method: 'DELETE',
      url: `/internal/bolt/run-credential/${KEY_ID}`,
      headers: { 'x-internal-secret': SECRET },
    });
    expect(res.statusCode).toBe(404);
  });
});
