import { describe, it, expect, vi, beforeEach } from 'vitest';

// The can_access preflight answers "may this user read this entity" the way
// the entity's app does: after the entity's own visibility rule, the
// asker's role must hold the read id the app's read routes enforce
// (visibility-read-permission.ts). The built-in Guest group holds no Brief,
// Beacon, Board or Bond id, so a guest is refused an Organization-visible
// document, article or board, and every Bond record, while a viewer (which
// holds the read ids) is allowed. Feeds, agent posts and task-link titles
// that trust the preflight then show a guest nothing it cannot open.

const { mockDb, perm } = vi.hoisted(() => ({
  mockDb: { select: vi.fn() },
  perm: { granted: new Set<string>() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'on',
  },
}));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));

// The permission context the api builds for the asker: one org-scope
// membership in a group whose defaults hold exactly `perm.granted`.
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: vi.fn(async (userId: string, scope: { org_id: string }) => ({
    subject: { id: userId, is_superuser: false, kind: 'human', api_key_scope: null },
    memberships: [{ group_id: 'g', scope_type: 'org', scope_id: scope.org_id, detached_at: null }],
    account_overrides: [],
    group_defaults: new Map([...perm.granted].map((id) => [`g:${id}`, true] as [string, boolean])),
  })),
}));

import { preflightAccess } from '../src/services/visibility.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ASKER = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
const ENTITY = 'eeeeeeee-0000-4000-8000-000000000005';

function pushSelect(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue({ where, innerJoin: vi.fn().mockReturnValue({ where }) }),
  }));
}
function pushSelectAll(rows: unknown[]) {
  const where = vi.fn().mockResolvedValue(rows);
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue({ where, innerJoin: vi.fn().mockReturnValue({ where }) }),
  }));
}
function mockAsker(role: string) {
  pushSelect([{ id: ASKER, org_id: ORG, is_superuser: false }]);
  pushSelectAll([{ org_id: ORG }]);
  pushSelectAll([{ scope_id: ORG, legacy_role: role }]);
}

const CASES: Array<{ type: string; readId: string; row: Record<string, unknown> }> = [
  {
    type: 'brief.document',
    readId: 'brief.document.get',
    row: { id: ENTITY, org_id: ORG, project_id: null, created_by: OTHER, visibility: 'organization' },
  },
  {
    type: 'beacon.entry',
    readId: 'beacon.beacon.get',
    row: { id: ENTITY, organization_id: ORG, project_id: null, created_by: OTHER, owned_by: OTHER, visibility: 'Organization' },
  },
  {
    type: 'board.board',
    readId: 'board.board.get',
    row: { id: ENTITY, org_id: ORG, project_id: null, created_by: OTHER, visibility: 'organization' },
  },
  {
    type: 'bond.company',
    readId: 'bond.company.get',
    row: { id: ENTITY, organization_id: ORG, deleted_at: null },
  },
  {
    type: 'bond.deal',
    readId: 'bond.deal.get',
    row: { id: ENTITY, organization_id: ORG, owner_id: ASKER, deleted_at: null },
  },
];

describe('can_access applies the read permission of the entity app', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.select.mockReset();
    perm.granted = new Set();
  });

  for (const c of CASES) {
    it(`a guest is refused a ${c.type} its visibility rule would show`, async () => {
      mockAsker('guest');
      pushSelect([c.row]);
      const result = await preflightAccess(ASKER, c.type, ENTITY, { scopeOrgId: ORG });
      expect(result).toEqual({ allowed: false, reason: 'role_lacks_read_permission', entity_org_id: ORG });
    });

    it(`a viewer holding ${c.readId} is allowed the same ${c.type}`, async () => {
      perm.granted = new Set([c.readId]);
      mockAsker('viewer');
      pushSelect([c.row]);
      const result = await preflightAccess(ASKER, c.type, ENTITY, { scopeOrgId: ORG });
      expect(result).toMatchObject({ allowed: true, reason: 'ok' });
    });
  }

  it('Public-visibility Beacon entries still need the read permission', async () => {
    mockAsker('guest');
    pushSelect([{ ...CASES[1]!.row, visibility: 'Public' }]);
    const result = await preflightAccess(ASKER, 'beacon.entry', ENTITY, { scopeOrgId: ORG });
    expect(result.reason).toBe('role_lacks_read_permission');
  });
});
