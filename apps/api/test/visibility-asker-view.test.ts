// loadAskerVisibility: one asker's can_access view of one org, for checking
// many entities at once.
//  - checkMany answers exactly what preflightAccess answers for each item;
//  - Beacon, Brief and Bond items are looked up in bulk, so the number of
//    queries does not grow with the number of items;
//  - the read-gate cache tells two gates apart for the same role.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PermissionContext } from '@bigbluebam/permissions';

const { env, loadCtx } = vi.hoisted(() => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'off' as 'off' | 'warn' | 'on',
  },
  loadCtx: vi.fn(),
}));

vi.mock('../src/env.js', () => ({ env }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: loadCtx,
}));

import { calls, resetMockDb, setRows, type Call } from './helpers/table-mock-db.js';
import { loadAskerVisibility, preflightAccess } from '../src/services/visibility.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ASKER = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'cccccccc-0000-4000-8000-000000000003';
const PROJECT_IN = 'dddddddd-0000-4000-8000-000000000001'; // the asker is a member
const PROJECT_OUT = 'dddddddd-0000-4000-8000-000000000002'; // the asker is not

type Row = Record<string, unknown>;

/** Rows of a table whose `fields` all appear among the query's bound values. */
function matching(rows: Row[], ...fields: string[]) {
  return (call: Call) => rows.filter((r) => fields.every((f) => call.params.includes(r[f])));
}

function seedAsker(role: string, isSuperuser = false, member = true) {
  setRows('users', matching([{ id: ASKER, org_id: ORG, is_superuser: isSuperuser, kind: 'human', created_by: null }], 'id'));
  setRows(
    'organization_memberships',
    matching(member ? [{ org_id: ORG, user_id: ASKER }] : [], 'user_id'),
  );
  setRows(
    'account_group_memberships',
    matching(member ? [{ scope_id: ORG, legacy_role: role, user_id: ASKER }] : [], 'user_id'),
  );
  setRows('project_memberships', matching([{ id: 'pm-1', project_id: PROJECT_IN, user_id: ASKER }], 'project_id', 'user_id'));
}

/** n rows of each bulk type, covering every branch of each type's rule. */
function seedEntities(n: number) {
  const deals: Row[] = [];
  const contacts: Row[] = [];
  const docs: Row[] = [];
  const entries: Row[] = [];
  const collaborators: Row[] = [];
  const briefVis = ['organization', 'private', 'project'];
  const beaconVis = ['Organization', 'Private', 'Project', 'Public'];
  for (let i = 0; i < n; i++) {
    const owner = i % 2 === 0 ? ASKER : OTHER;
    const project = i % 3 === 0 ? PROJECT_IN : i % 3 === 1 ? PROJECT_OUT : null;
    deals.push({ id: `deal-${i}`, organization_id: ORG, owner_id: owner, deleted_at: i % 7 === 0 ? new Date() : null });
    contacts.push({ id: `contact-${i}`, organization_id: ORG, owner_id: owner, deleted_at: null });
    docs.push({
      id: `doc-${i}`,
      org_id: ORG,
      project_id: project,
      created_by: i % 5 === 0 ? ASKER : OTHER,
      visibility: briefVis[i % briefVis.length],
    });
    if (i % 4 === 0) collaborators.push({ id: `collab-${i}`, document_id: `doc-${i}`, user_id: ASKER });
    entries.push({
      id: `entry-${i}`,
      organization_id: ORG,
      project_id: project,
      created_by: OTHER,
      owned_by: owner,
      visibility: beaconVis[i % beaconVis.length],
    });
  }
  setRows('bond_deals', matching(deals, 'id'));
  setRows('bond_contacts', matching(contacts, 'id'));
  setRows('brief_documents', matching(docs, 'id'));
  setRows('brief_collaborators', matching(collaborators, 'document_id', 'user_id'));
  setRows('beacon_entries', matching(entries, 'id'));
  const items = [
    ...deals.map((r) => ({ entity_type: 'bond.deal', entity_id: String(r.id) })),
    ...contacts.map((r) => ({ entity_type: 'bond.contact', entity_id: String(r.id) })),
    ...docs.map((r) => ({ entity_type: 'brief.document', entity_id: String(r.id) })),
    ...entries.map((r) => ({ entity_type: 'beacon.entry', entity_id: String(r.id) })),
    { entity_type: 'bond.deal', entity_id: 'deal-missing' },
  ];
  return items;
}

/** A permission context for `role` in ORG granting only `granted`. */
function ctxGranting(role: string, granted: string[]): PermissionContext {
  const group = `builtin-${role}`;
  return {
    subject: { id: ASKER, is_superuser: false, kind: 'human', api_key_scope: null },
    memberships: [{ group_id: group, scope_type: 'org', scope_id: ORG, detached_at: null }],
    account_overrides: [],
    group_defaults: new Map(
      ['brief.document.get', 'bond.deal.get'].map((p) => [`${group}:${p}`, granted.includes(p)]),
    ),
  } as PermissionContext;
}

describe('loadAskerVisibility', () => {
  beforeEach(() => {
    resetMockDb();
    loadCtx.mockReset();
    env.BBB_PERMISSIONS_ENFORCE = 'off';
  });

  it('is null for an asker with no membership in the org', async () => {
    seedAsker('member', false, false);
    expect(await loadAskerVisibility(ASKER, ORG)).toBeNull();
  });

  it('reports a SuperUser asker', async () => {
    seedAsker('member', true);
    const view = await loadAskerVisibility(ASKER, ORG);
    expect(view?.is_superuser).toBe(true);
  });

  for (const role of ['member', 'viewer', 'admin']) {
    it(`answers each item exactly as preflightAccess does (role ${role})`, async () => {
      seedAsker(role);
      const items = seedEntities(36);
      const view = await loadAskerVisibility(ASKER, ORG);
      const many = await view!.checkMany(items);
      const single = [];
      for (const it of items) {
        single.push(await preflightAccess(ASKER, it.entity_type, it.entity_id, { scopeOrgId: ORG }));
      }
      expect(many).toEqual(single);
      // The fixture exercises both answers.
      expect(many.some((r) => r.allowed)).toBe(true);
      expect(many.some((r) => !r.allowed)).toBe(true);
    });
  }

  it('keeps the query count fixed for 800 Beacon, Brief and Bond items', async () => {
    seedAsker('member');
    const items = seedEntities(200);
    const view = await loadAskerVisibility(ASKER, ORG);
    const before = calls.length;
    const results = await view!.checkMany(items);
    const queries = calls.length - before;
    expect(results).toHaveLength(801);
    // bond.deal 1, bond.contact 1, brief.document 3 (rows, collaborators,
    // memberships), beacon.entry 2 (rows, memberships).
    expect(queries).toBe(7);
  });

  it('treats a failed lookup as a denial', async () => {
    seedAsker('admin');
    const view = await loadAskerVisibility(ASKER, ORG);
    setRows('bond_deals', () => {
      throw new Error('connection reset');
    });
    const [result] = await view!.checkMany([{ entity_type: 'bond.deal', entity_id: 'deal-0' }]);
    expect(result).toEqual({ allowed: false, reason: 'not_found' });
  });

  it('tells two read gates apart for the same role when permissions are enforced', async () => {
    env.BBB_PERMISSIONS_ENFORCE = 'on';
    seedAsker('admin');
    setRows('brief_documents', matching([{ id: 'doc-org', org_id: ORG, project_id: null, created_by: OTHER, visibility: 'organization' }], 'id'));
    setRows('brief_collaborators', []);
    setRows('bond_deals', matching([{ id: 'deal-any', organization_id: ORG, owner_id: OTHER, deleted_at: null }], 'id'));
    loadCtx.mockResolvedValue(ctxGranting('admin', ['brief.document.get']));

    const doc = { entity_type: 'brief.document', entity_id: 'doc-org' };
    const deal = { entity_type: 'bond.deal', entity_id: 'deal-any' };
    const view = await loadAskerVisibility(ASKER, ORG);
    const forward = await view!.checkMany([doc, deal]);
    expect(forward.map((r) => r.allowed)).toEqual([true, false]);
    expect(forward[1]!.reason).toBe('role_lacks_read_permission');

    const fresh = await loadAskerVisibility(ASKER, ORG);
    const reversed = await fresh!.checkMany([deal, doc]);
    expect(reversed.map((r) => r.allowed)).toEqual([false, true]);
  });
});
