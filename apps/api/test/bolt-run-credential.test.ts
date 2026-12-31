/**
 * Bolt automation actions act as the person who last wrote them, in the
 * automation org, with no more rights than that person has there, and only
 * for an execution of that automation that is running now. These tests
 * cover the decision rules and the internal exchange route the worker calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const {
  decideRunIdentity,
  scopeForRole,
  isRunCredentialKeyName,
  RUN_CREDENTIAL_KEY_NAME,
  RUN_CREDENTIAL_MAX_EXECUTION_AGE_MS,
} = await import('../src/services/bolt-run-credential.service.js');
type Facts = Parameters<typeof decideRunIdentity>[1];
const { default: routes } = await import('../src/routes/internal-bolt-run-credential.routes.js');

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const AUTOMATION = '33333333-3333-4333-8333-333333333333';
const KEY_ID = '44444444-4444-4444-8444-444444444444';
const EXECUTION = '55555555-5555-4555-8555-555555555555';
const OTHER_AUTOMATION = '66666666-6666-4666-8666-666666666666';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const REQ = { orgId: ORG_A, executionId: EXECUTION };

function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, actions_updated_by: OWNER },
    execution: { automation_id: AUTOMATION, status: 'running', started_at: new Date(NOW - 5_000) },
    runAs: { id: OWNER, is_active: true, is_superuser: false },
    runAsIsMember: true,
    runAsRole: 'member',
    ...overrides,
  };
}

describe('decideRunIdentity', () => {
  it('acts as the author in the automation org with a scope no wider than their role', () => {
    expect(decideRunIdentity(REQ, facts(), NOW)).toEqual({
      ok: true,
      userId: OWNER,
      orgId: ORG_A,
      scope: 'read_write',
      ownerId: OWNER,
    });
  });

  it('gives an org admin author admin scope, so admin-only actions in their own org still work', () => {
    const d = decideRunIdentity(REQ, facts({ runAsRole: 'admin' }), NOW);
    expect(d).toMatchObject({ ok: true, orgId: ORG_A, scope: 'admin' });
  });

  it('runs an author whose membership has no org-scope group row as a guest (read scope)', () => {
    const d = decideRunIdentity(REQ, facts({ runAsRole: null }), NOW);
    expect(d).toMatchObject({ ok: true, orgId: ORG_A, scope: 'read' });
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
    expect(decideRunIdentity({ ...REQ, orgId: ORG_B }, facts(), NOW)).toMatchObject({
      ok: false,
      status: 403,
      code: 'ORG_MISMATCH',
    });
  });

  it('refuses when the automation does not exist', () => {
    expect(decideRunIdentity(REQ, facts({ automation: null }), NOW)).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('refuses when the person the actions act as is gone, deactivated, or no longer a member', () => {
    expect(decideRunIdentity(REQ, facts({ runAs: null }), NOW)).toMatchObject({
      ok: false,
      code: 'RUN_AS_USER_NOT_FOUND',
    });
    expect(
      decideRunIdentity(
        REQ,
        facts({ runAs: { id: OWNER, is_active: false, is_superuser: false } }),
        NOW,
      ),
    ).toMatchObject({ ok: false, code: 'RUN_AS_USER_INACTIVE' });
    expect(decideRunIdentity(REQ, facts({ runAsIsMember: false }), NOW)).toMatchObject({
      ok: false,
      code: 'RUN_AS_USER_NOT_MEMBER',
    });
  });

  it('runs a SuperUser-owned automation as the SuperUser when they wrote its actions', () => {
    const d = decideRunIdentity(
      REQ,
      facts({ runAs: { id: OWNER, is_active: true, is_superuser: true }, runAsRole: 'owner' }),
      NOW,
    );
    expect(d).toMatchObject({ ok: true, userId: OWNER, orgId: ORG_A });
  });

  it('runs a SuperUser-owned automation as the org admin who last wrote its actions', () => {
    const d = decideRunIdentity(
      REQ,
      facts({
        automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, actions_updated_by: ADMIN },
        runAs: { id: ADMIN, is_active: true, is_superuser: false },
        runAsRole: 'admin',
      }),
      NOW,
    );
    expect(d).toMatchObject({ ok: true, userId: ADMIN, ownerId: OWNER, scope: 'admin' });
  });

  it('runs a member-owned automation as the org admin who last wrote its actions, not as the member', () => {
    const d = decideRunIdentity(
      REQ,
      facts({
        automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, actions_updated_by: ADMIN },
        runAs: { id: ADMIN, is_active: true, is_superuser: false },
        runAsRole: 'admin',
      }),
      NOW,
    );
    expect(d).toMatchObject({ ok: true, userId: ADMIN });
    expect(d).not.toMatchObject({ userId: OWNER });
  });

  it('never acts as the owner when the loaded user is not the last author of the actions', () => {
    const d = decideRunIdentity(
      REQ,
      facts({
        automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, actions_updated_by: ADMIN },
        runAs: { id: OWNER, is_active: true, is_superuser: true },
      }),
      NOW,
    );
    expect(d).toMatchObject({ ok: false, code: 'RUN_AS_USER_NOT_FOUND' });
  });

  it('acts as the creator for an automation saved before authors were recorded', () => {
    const d = decideRunIdentity(
      REQ,
      facts({
        automation: { id: AUTOMATION, org_id: ORG_A, created_by: OWNER, actions_updated_by: null },
      }),
      NOW,
    );
    expect(d).toMatchObject({ ok: true, userId: OWNER });
  });

  it('issues a credential only for a running execution of this automation that started recently', () => {
    expect(decideRunIdentity(REQ, facts({ execution: null }), NOW)).toMatchObject({
      ok: false,
      code: 'EXECUTION_NOT_FOUND',
    });
    expect(
      decideRunIdentity(
        REQ,
        facts({
          execution: {
            automation_id: OTHER_AUTOMATION,
            status: 'running',
            started_at: new Date(NOW - 5_000),
          },
        }),
        NOW,
      ),
    ).toMatchObject({ ok: false, code: 'EXECUTION_NOT_FOUND' });
    for (const status of ['success', 'failed', 'partial', 'skipped']) {
      expect(
        decideRunIdentity(
          REQ,
          facts({
            execution: { automation_id: AUTOMATION, status, started_at: new Date(NOW - 5_000) },
          }),
          NOW,
        ),
      ).toMatchObject({ ok: false, code: 'EXECUTION_NOT_RUNNING' });
    }
    expect(
      decideRunIdentity(
        REQ,
        facts({
          execution: {
            automation_id: AUTOMATION,
            status: 'running',
            started_at: new Date(NOW - RUN_CREDENTIAL_MAX_EXECUTION_AGE_MS - 1_000),
          },
        }),
        NOW,
      ),
    ).toMatchObject({ ok: false, code: 'EXECUTION_NOT_RUNNING' });
  });
});

describe('public nginx confs', () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const confs = [
    'infra/nginx/nginx.conf',
    'infra/nginx/nginx-with-site.conf',
    'infra/nginx/nginx.railway.conf',
  ];

  it.each(confs)('%s answers 404 for the Bolt run credential exchange', (conf) => {
    const text = readFileSync(join(repo, conf), 'utf8').replace(/\r\n/g, '\n');
    const block = text.match(/location \^~ \/b3\/api\/internal\/bolt\/ \{([^}]*)\}/);
    expect(block, `${conf} has no /b3/api/internal/bolt/ block`).not.toBeNull();
    expect(block![1]).toMatch(/return 404;/);
    expect(block![1]).not.toMatch(/proxy_pass/);
  });
});

describe('isRunCredentialKeyName', () => {
  it('matches the reserved name however it is cased or padded', () => {
    expect(isRunCredentialKeyName(RUN_CREDENTIAL_KEY_NAME)).toBe(true);
    expect(isRunCredentialKeyName(`  ${RUN_CREDENTIAL_KEY_NAME.toUpperCase()} `)).toBe(true);
    expect(isRunCredentialKeyName('My CI key')).toBe(false);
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

  const body = { automation_id: AUTOMATION, org_id: ORG_A, execution_id: EXECUTION };

  function liveFacts(overrides: Partial<Facts> = {}): Facts {
    return facts({
      execution: { automation_id: AUTOMATION, status: 'running', started_at: new Date() },
      ...overrides,
    });
  }

  it('refuses to serve when the internal secret is not configured', async () => {
    mockEnv.INTERNAL_SERVICE_SECRET = undefined;
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/bolt/run-credential',
        headers: { 'x-internal-secret': SECRET },
        payload: body,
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
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(loadFacts).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });

  it('mints a credential for the author pinned to the automation org', async () => {
    loadFacts.mockResolvedValue(liveFacts({ runAsRole: 'admin' }));
    const expiresAt = new Date(Date.now() + 900_000);
    mint.mockResolvedValue({ token: 'tok', keyId: KEY_ID, expiresAt });

    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-service-secret': SECRET },
      payload: body,
    });

    expect(res.statusCode).toBe(201);
    expect(loadFacts).toHaveBeenCalledWith(AUTOMATION, EXECUTION);
    expect(mint).toHaveBeenCalledWith({
      ok: true,
      userId: OWNER,
      orgId: ORG_A,
      scope: 'admin',
      ownerId: OWNER,
    });
    expect(JSON.parse(res.body).data).toEqual({
      token: 'tok',
      key_id: KEY_ID,
      expires_at: expiresAt.toISOString(),
      user_id: OWNER,
      org_id: ORG_A,
      scope: 'admin',
    });
  });

  it('requires the execution id', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-secret': SECRET },
      payload: { automation_id: AUTOMATION, org_id: ORG_A },
    });
    expect(res.statusCode).toBe(400);
    expect(loadFacts).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });

  it('mints nothing when the execution is not running', async () => {
    loadFacts.mockResolvedValue(
      liveFacts({
        execution: { automation_id: AUTOMATION, status: 'success', started_at: new Date() },
      }),
    );
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-secret': SECRET },
      payload: body,
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('EXECUTION_NOT_RUNNING');
    expect(mint).not.toHaveBeenCalled();
  });

  it('refuses a request for an org other than the automation org and mints nothing', async () => {
    loadFacts.mockResolvedValue(liveFacts());
    const res = await app.inject({
      method: 'POST',
      url: '/internal/bolt/run-credential',
      headers: { 'x-internal-secret': SECRET },
      payload: { ...body, org_id: ORG_B },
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
