import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PermissionContext } from '@bigbluebam/permissions';

// can_access answers the same as the entity's REST route: a Bin asset or
// folder, Bearing goal or key result, Bolt automation, Blip tracked app or
// saved view is allowed only when the asker's role holds the read id that
// route enforces (bin.asset.get, bearing.goal.get, ...). The built-in Guest
// role holds none of these; Viewer holds them all. The real resolver runs
// over a permission context built the way the built-in defaults are.

const { mockDb, loadCtx, env } = vi.hoisted(() => ({
  mockDb: { select: vi.fn(), execute: vi.fn() },
  loadCtx: vi.fn(),
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'on' as 'off' | 'warn' | 'on',
  },
}));

vi.mock('../src/env.js', () => ({ env }));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: loadCtx,
}));

import { preflightAccess } from '../src/services/visibility.service.js';
import { ENTITY_READ_GATE } from '../src/services/visibility-read-permission.js';

const ORG_A = '11111111-1111-1111-1111-111111111111';
const USER_ASKER = 'aaaaaaaa-0000-0000-0000-000000000001';
const USER_OTHER = 'cccccccc-0000-0000-0000-000000000003';
const ENTITY_ID = 'eeeeeeee-0000-0000-0000-000000000005';

// SELECT chains, in the same shape as visibility.service.test.ts.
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
  pushSelect([{ id: USER_ASKER, org_id: ORG_A, is_superuser: false }]);
  pushSelectAll([{ org_id: ORG_A }]);
  pushSelectAll([{ scope_id: ORG_A, legacy_role: role }]);
}

// A permission context for a built-in role in ORG_A: every mapped read id
// is granted to every role but Guest. `overrides` are per-account grants.
function ctxFor(role: string, overrides: Array<{ permission_id: string; granted: boolean }> = []): PermissionContext {
  const group = `builtin-${role}`;
  const reads = Object.values(ENTITY_READ_GATE).map((g) => g.permission);
  return {
    subject: { id: USER_ASKER, is_superuser: false, kind: 'human', api_key_scope: null },
    memberships: [{ group_id: group, scope_type: 'org', scope_id: ORG_A, detached_at: null }],
    account_overrides: overrides.map((o) => ({
      scope_type: 'org' as const,
      scope_id: ORG_A,
      permission_id: o.permission_id,
      granted: o.granted,
      is_snapshot: false,
    })),
    group_defaults: new Map(reads.map((p) => [`${group}:${p}`, role !== 'guest'])),
  } as PermissionContext;
}

// Each entity type with an organization-visible row in ORG_A.
const entities: Array<{ type: string; permission: string; row: Record<string, unknown> }> = [
  {
    type: 'bin.asset',
    permission: 'bin.asset.get',
    row: { id: ENTITY_ID, org_id: ORG_A, project_id: null, created_by: USER_OTHER, visibility: 'organization' },
  },
  { type: 'bin.folder', permission: 'bin.folder.get', row: { id: ENTITY_ID, org_id: ORG_A, project_id: null } },
  { type: 'bearing.goal', permission: 'bearing.goal.get', row: { id: ENTITY_ID, organization_id: ORG_A } },
  { type: 'bearing.kr', permission: 'bearing.key_result.get', row: { id: ENTITY_ID, organization_id: ORG_A } },
  { type: 'bolt.rule', permission: 'bolt.automation.get', row: { id: ENTITY_ID, org_id: ORG_A } },
  { type: 'blip.tracked_app', permission: 'blip.app.read', row: { id: ENTITY_ID, org_id: ORG_A } },
  { type: 'blip.saved_view', permission: 'blip.view.read', row: { id: ENTITY_ID, org_id: ORG_A } },
];

describe('can_access applies the read permission the entity route enforces', () => {
  beforeEach(() => {
    mockDb.select.mockReset();
    loadCtx.mockReset();
    env.BBB_PERMISSIONS_ENFORCE = 'on';
  });
  afterEach(() => {
    env.BBB_PERMISSIONS_ENFORCE = 'on';
  });

  for (const e of entities) {
    it(`the guest role is denied an organization-visible ${e.type}`, async () => {
      mockAsker('guest');
      pushSelect([e.row]);
      loadCtx.mockResolvedValue(ctxFor('guest'));
      const result = await preflightAccess(USER_ASKER, e.type, ENTITY_ID, { scopeOrgId: ORG_A });
      expect(result).toEqual({ allowed: false, reason: 'role_lacks_read_permission', entity_org_id: ORG_A });
      expect(ENTITY_READ_GATE[e.type]).toEqual({ permission: e.permission, viewerFloor: false });
      expect(loadCtx).toHaveBeenCalledWith(USER_ASKER, { org_id: ORG_A, project_id: null });
    });

    it(`the viewer role is allowed an organization-visible ${e.type}`, async () => {
      mockAsker('viewer');
      pushSelect([e.row]);
      loadCtx.mockResolvedValue(ctxFor('viewer'));
      const result = await preflightAccess(USER_ASKER, e.type, ENTITY_ID, { scopeOrgId: ORG_A });
      expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    });
  }

  it('a guest granted the read id by an account override is allowed, as over REST', async () => {
    mockAsker('guest');
    pushSelect([entities[0]!.row]);
    loadCtx.mockResolvedValue(ctxFor('guest', [{ permission_id: 'bin.asset.get', granted: true }]));
    const result = await preflightAccess(USER_ASKER, 'bin.asset', ENTITY_ID, { scopeOrgId: ORG_A });
    expect(result.allowed).toBe(true);
  });

  it('a viewer whose read id is revoked by an account override is denied', async () => {
    mockAsker('viewer');
    pushSelect([{ id: ENTITY_ID, organization_id: ORG_A }]);
    loadCtx.mockResolvedValue(ctxFor('viewer', [{ permission_id: 'bearing.goal.get', granted: false }]));
    const result = await preflightAccess(USER_ASKER, 'bearing.goal', ENTITY_ID, { scopeOrgId: ORG_A });
    expect(result).toEqual({ allowed: false, reason: 'role_lacks_read_permission', entity_org_id: ORG_A });
  });

  it('the entity rule still decides first: a cross-org entity is not_found without a permission check', async () => {
    mockAsker('viewer');
    pushSelect([{ id: ENTITY_ID, org_id: '22222222-2222-2222-2222-222222222222' }]);
    const result = await preflightAccess(USER_ASKER, 'bolt.rule', ENTITY_ID, { scopeOrgId: ORG_A });
    expect(result).toEqual({ allowed: false, reason: 'not_found' });
    expect(loadCtx).not.toHaveBeenCalled();
  });

  it('with enforcement off the role is not consulted, matching the satellite routes', async () => {
    env.BBB_PERMISSIONS_ENFORCE = 'off';
    mockAsker('guest');
    pushSelect([{ id: ENTITY_ID, org_id: ORG_A }]);
    const result = await preflightAccess(USER_ASKER, 'blip.tracked_app', ENTITY_ID, { scopeOrgId: ORG_A });
    expect(result.allowed).toBe(true);
    expect(loadCtx).not.toHaveBeenCalled();
  });

  it('entity types with no mapped read id are unchanged', async () => {
    mockAsker('guest');
    // An inbound helpdesk ticket with no project that the guest posted on
    // as a participant: helpdesk.ticket has no entry in ENTITY_READ_GATE,
    // so its own rule (helpdesk-ticket-access.ts) is the whole answer.
    expect(ENTITY_READ_GATE['helpdesk.ticket']).toBeUndefined();
    mockDb.execute.mockResolvedValueOnce([
      { project_id: null, org_id: ORG_A, is_participant: true, is_project_member: false },
    ]);
    const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID, { scopeOrgId: ORG_A });
    expect(result.allowed).toBe(true);
    expect(loadCtx).not.toHaveBeenCalled();
  });
});
