import { describe, it, expect, vi, beforeEach } from 'vitest';

// A user who signed up (personal org P) and was later invited to Acme keeps
// P as users.org_id. preflightAccess checks membership in each entity's own
// org, so Alice sees the Acme project she belongs to, and a project in an
// org she does not belong to stays hidden.

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

import { reset } from './helpers/table-db-mock.js';
import { preflightAccess } from '../src/services/visibility.service.js';

const ORG_P = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1';
const ACME = 'acacacac-acac-4aca-8aca-acacacacacac';
const OTHER = 'abababab-abab-4bab-8bab-abababababab';
const ALICE = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const ACME_PROJECT = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

describe('visibility preflight for a member whose home org differs', () => {
  let projectOrg: string;

  beforeEach(() => {
    projectOrg = ACME;
    reset((call) => {
      if (call.op !== 'select') return [];
      if (call.table === 'users') return [{ id: ALICE, org_id: ORG_P, is_superuser: false }];
      if (call.table === 'organization_memberships') {
        return [
          { user_id: ALICE, org_id: ORG_P, is_default: true },
          { user_id: ALICE, org_id: ACME, is_default: false },
        ];
      }
      if (call.table === 'account_group_memberships') return [{ legacy_role: 'member', scope_id: ACME }];
      if (call.table === 'projects') return [{ id: ACME_PROJECT, org_id: projectOrg }];
      if (call.table === 'project_memberships') {
        return [{ id: 'pm1', project_id: ACME_PROJECT, user_id: ALICE, role: 'member' }];
      }
      return [];
    });
  });

  it('allows Alice (home org P, member of Acme and of the Acme project) to see the Acme project', async () => {
    const result = await preflightAccess(ALICE, 'bam.project', ACME_PROJECT);
    expect(result.reason).not.toBe('not_found');
    expect(result.allowed).toBe(true);
  });

  it('still hides a project in an org Alice does not belong to', async () => {
    projectOrg = OTHER;
    const result = await preflightAccess(ALICE, 'bam.project', ACME_PROJECT);
    expect(result).toEqual({ allowed: false, reason: 'not_found' });
  });
});
