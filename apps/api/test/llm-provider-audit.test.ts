import { describe, it, expect, vi } from 'vitest';
import {
  classifyLlmProvider,
  findMisplacedLlmProviders,
  disableLlmProviders,
  type LlmProviderAuditRow,
  type AuditDb,
} from '../src/services/llm-provider-audit.service.js';

// Provider rows written before the create route took the owning org from
// the caller may sit in an org their creator does not belong to, or carry
// a project from another org. The audit lists those rows and can turn them
// off (enabled = false, is_default = false) without deleting them. Rows
// that meet the rules, and every system-scope row, are left alone.

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function row(overrides: Partial<LlmProviderAuditRow> = {}): LlmProviderAuditRow {
  return {
    id: 'p-1',
    name: 'Provider',
    scope: 'organization',
    organization_id: ORG_A,
    project_id: null,
    project_org_id: null,
    is_default: true,
    enabled: true,
    created_by: 'u-1',
    creator_email: 'admin@a.example',
    creator_is_superuser: false,
    creator_in_org: true,
    ...overrides,
  };
}

describe('classifyLlmProvider', () => {
  it('an org provider created by a member of that org is fine', () => {
    expect(classifyLlmProvider(row())).toEqual([]);
  });

  it('an org provider whose creator does not belong to the org is flagged', () => {
    expect(classifyLlmProvider(row({ organization_id: ORG_B, creator_in_org: false }))).toEqual([
      'creator_not_in_org',
    ]);
  });

  it('a SuperUser may have created a provider in any org', () => {
    expect(
      classifyLlmProvider(row({ organization_id: ORG_B, creator_in_org: false, creator_is_superuser: true })),
    ).toEqual([]);
  });

  it('a project provider whose project belongs to another org is flagged', () => {
    expect(
      classifyLlmProvider(
        row({ scope: 'project', project_id: 'pr-1', project_org_id: ORG_B, organization_id: ORG_A }),
      ),
    ).toEqual(['project_in_other_org']);
  });

  it('a project provider in its project org is fine', () => {
    expect(
      classifyLlmProvider(row({ scope: 'project', project_id: 'pr-1', project_org_id: ORG_A })),
    ).toEqual([]);
  });

  it('system providers are never flagged', () => {
    expect(
      classifyLlmProvider(row({ scope: 'system', organization_id: null, creator_in_org: false })),
    ).toEqual([]);
  });

  it('a non-system provider without an org is flagged', () => {
    expect(classifyLlmProvider(row({ organization_id: null, creator_in_org: false }))).toEqual([
      'org_missing',
    ]);
  });
});

describe('findMisplacedLlmProviders and disableLlmProviders', () => {
  function fakeDb(rows: Record<string, unknown>[]) {
    const sets: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn(async () => rows),
      update: vi.fn(() => ({
        set: (values: Record<string, unknown>) => {
          sets.push(values);
          return {
            where: () => ({
              returning: async () => [{ id: 'p-cross' }],
            }),
          };
        },
      })),
    };
    return { db: db as unknown as AuditDb, sets, raw: db };
  }

  it('returns only the rows that break the rules, with their reasons', async () => {
    const { db } = fakeDb([
      { ...row({ id: 'p-ok' }) },
      { ...row({ id: 'p-cross', organization_id: ORG_B, creator_in_org: false }) },
      {
        ...row({
          id: 'p-proj',
          scope: 'project',
          project_id: 'pr-1',
          project_org_id: ORG_B,
          is_default: false,
        }),
      },
    ]);
    const found = await findMisplacedLlmProviders(db);
    expect(found.map((f) => [f.id, f.reasons])).toEqual([
      ['p-cross', ['creator_not_in_org']],
      ['p-proj', ['project_in_other_org']],
    ]);
  });

  it('disabling turns providers off and clears the default flag, without deleting', async () => {
    const { db, sets, raw } = fakeDb([]);
    const ids = await disableLlmProviders(db, ['p-cross']);
    expect(ids).toEqual(['p-cross']);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ enabled: false, is_default: false });
    expect(raw.update).toHaveBeenCalledTimes(1);
  });

  it('disabling nothing touches nothing', async () => {
    const { db, raw } = fakeDb([]);
    expect(await disableLlmProviders(db, [])).toEqual([]);
    expect(raw.update).not.toHaveBeenCalled();
  });
});
