import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------- hoisted mocks ----------
const { mockDb } = vi.hoisted(() => {
  return {
    mockDb: {
      select: vi.fn(),
      // The helpdesk agent key lookup (require-helpdesk-agent.ts): none.
      execute: vi.fn(async () => [{ has_agent_key: false }]),
    },
  };
});

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    PORT: 4000,
    HOST: '0.0.0.0',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    UPLOAD_MAX_FILE_SIZE: 10485760,
    UPLOAD_ALLOWED_TYPES: 'image/*',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/db/index.js', () => ({
  db: mockDb,
  connection: { end: vi.fn() },
}));

// Import AFTER mocks
import {
  askerCanActInOrg,
  askerIsOrgAdmin,
  preflightAccess,
} from '../src/services/visibility.service.js';

// ---------- constants ----------
const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const USER_ASKER = 'aaaaaaaa-0000-0000-0000-000000000001';
const USER_OWNER = 'bbbbbbbb-0000-0000-0000-000000000002';
const USER_OTHER = 'cccccccc-0000-0000-0000-000000000003';
const PROJECT_ID = 'dddddddd-0000-0000-0000-000000000004';
const ENTITY_ID = 'eeeeeeee-0000-0000-0000-000000000005';

// ---------- chain helpers ----------
//
// preflightAccess always starts with:
//   loadAsker -> select from users where id -> row
// Then dispatches to the per-type helper which runs its own SELECTs.
// Each SELECT chain looks like: select({...}).from(table).where(...).limit(1).

function pushSelect(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const innerJoin = vi.fn().mockReturnThis();
  // Provide both innerJoin (chainable) and direct .where on from()
  const fromWithJoin = {
    where,
    innerJoin: vi.fn().mockReturnValue({ where }),
  };
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue(fromWithJoin),
  }));
  // Suppress unused-variable lints
  void from;
  void innerJoin;
}

// A SELECT chain awaited straight after .where() (no .limit()).
function pushSelectAll(rows: unknown[]) {
  const where = vi.fn().mockResolvedValue(rows);
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue({
      where,
      innerJoin: vi.fn().mockReturnValue({ where }),
    }),
  }));
}

// Helper for an asker lookup. loadAsker runs three SELECTs: the user row
// (users.org_id is only the home org), the asker's org memberships, and the
// org-scope roles from account_group_memberships → permission_groups. The
// user row also carries is_superuser (used by the Banter branches).
// `org_id` is the org the asker is a member of, with `role` there.
function mockAsker(org_id: string, role: string, is_superuser = false, homeOrgId = org_id) {
  pushSelect([{ id: USER_ASKER, org_id: homeOrgId, is_superuser }]);
  pushSelectAll([{ org_id }]);
  pushSelectAll([{ scope_id: org_id, legacy_role: role }]);
}

function mockAskerMissing() {
  pushSelect([]);
}

// ---------- tests ----------

describe('visibility.service preflightAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('asker resolution', () => {
    it('returns not_found when asker does not exist', async () => {
      mockAskerMissing();
      const result = await preflightAccess(USER_ASKER, 'bam.task', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });

    it('returns unsupported_entity_type for unknown entity types', async () => {
      mockAsker(ORG_A, 'member');
      const result = await preflightAccess(USER_ASKER, 'nope.nope', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('unsupported_entity_type');
    });

    it('decides in the given org for a user who belongs to it but lives in another', async () => {
      // Home org B; member of org A with role admin there.
      mockAsker(ORG_A, 'admin', false, ORG_B);
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]); // project in org A
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID, {
        scopeOrgId: ORG_A,
      });
      expect(result).toMatchObject({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    });

    it('treats the asker as unknown in an org they do not belong to', async () => {
      pushSelect([{ id: USER_ASKER, org_id: ORG_B, is_superuser: false }]);
      pushSelectAll([]); // no membership in org A
      pushSelectAll([]); // and no role there
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]);
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID, {
        scopeOrgId: ORG_A,
      });
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });
  });

  describe('bam.project', () => {
    it('allows when asker is project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]); // project exists, same org
      pushSelect([{ id: 'pm-1' }]); // membership found
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
      expect(result.entity_org_id).toBe(ORG_A);
    });

    it('allows when asker is org admin even without project membership', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]);
      // no membership query required for admin
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
    });

    it('denies not_project_member for member with no membership', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]);
      pushSelect([]); // no membership
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });

    it('returns not_found when project is in a different org', async () => {
      mockAsker(ORG_A, 'owner');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('returns not_found when project does not exist', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([]); // project missing
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('allows a member of the project org whose home org is a different org', async () => {
      // Home org ORG_B (e.g. a personal signup org); member of ORG_A.
      mockAsker(ORG_A, 'member', false, ORG_B);
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]);
      pushSelect([{ id: 'pm-1' }]);
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(true);
      expect(result.entity_org_id).toBe(ORG_A);
    });

    it('uses the role held in the project org, not the home org', async () => {
      mockAsker(ORG_A, 'admin', false, ORG_B);
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A }]);
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found when the project is in the home org but the asker is no longer a member there', async () => {
      // Removed from ORG_B (still their users.org_id); member only of ORG_A.
      mockAsker(ORG_A, 'owner', false, ORG_B);
      pushSelect([{ id: PROJECT_ID, org_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bam.project', PROJECT_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('bam.task', () => {
    it('allows project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, project_id: PROJECT_ID, org_id: ORG_A }]);
      pushSelect([{ id: 'pm-1' }]);
      const result = await preflightAccess(USER_ASKER, 'bam.task', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies not_project_member when asker is not in project', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, project_id: PROJECT_ID, org_id: ORG_A }]);
      pushSelect([]);
      const result = await preflightAccess(USER_ASKER, 'bam.task', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });
  });

  describe('bam.sprint', () => {
    it('allows project member on the sprint project', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, project_id: PROJECT_ID, org_id: ORG_A }]);
      pushSelect([{ id: 'pm-1' }]);
      const result = await preflightAccess(USER_ASKER, 'bam.sprint', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });
  });

  describe('helpdesk.ticket', () => {
    // The ticket lookup is one raw query (helpdesk-ticket-access.ts): the
    // ticket's project, its org (project's org, else the requester's), and
    // whether the asker is a participant or a member of its project. The
    // agent-key lookup, when the rule needs it, is a second execute.
    function pushTicket(row: {
      project_id: string | null;
      org_id: string | null;
      is_participant?: boolean;
      is_project_member?: boolean;
    }) {
      mockDb.execute.mockResolvedValueOnce([
        { is_participant: false, is_project_member: false, ...row },
      ]);
    }
    const keyLookups = () => mockDb.execute.mock.calls.length - 1;

    it('denies a plain member an unlinked ticket of their org, as not_found', async () => {
      mockAsker(ORG_A, 'member');
      pushTicket({ project_id: null, org_id: ORG_A });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });

    it('denies an unlinked ticket of another org even to an owner, as not_found', async () => {
      mockAsker(ORG_A, 'owner');
      pushTicket({ project_id: null, org_id: ORG_B });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });

    it('denies a ticket whose org cannot be told, as not_found', async () => {
      mockAsker(ORG_A, 'owner');
      pushTicket({ project_id: null, org_id: null });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });

    it('allows a participant of an unlinked ticket, labelled with the ticket org', async () => {
      mockAsker(ORG_A, 'member');
      pushTicket({ project_id: null, org_id: ORG_A, is_participant: true });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    });

    it('denies not_project_member when ticket has a project and asker is not a member', async () => {
      mockAsker(ORG_A, 'member');
      pushTicket({ project_id: PROJECT_ID, org_id: ORG_A });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_project_member', entity_org_id: ORG_A });
    });

    it('allows a project member of a linked ticket', async () => {
      mockAsker(ORG_A, 'viewer');
      pushTicket({ project_id: PROJECT_ID, org_id: ORG_A, is_project_member: true });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    });

    it('allows a member holding a live helpdesk agent key outside the project', async () => {
      mockAsker(ORG_A, 'member');
      pushTicket({ project_id: PROJECT_ID, org_id: ORG_A });
      mockDb.execute.mockResolvedValueOnce([{ has_agent_key: true }]);
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
    });

    it('allows an org owner outside the project without a key lookup', async () => {
      mockAsker(ORG_A, 'owner');
      pushTicket({ project_id: PROJECT_ID, org_id: ORG_A });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG_A });
      expect(keyLookups()).toBe(0);
    });

    it('does not look up a key for a viewer outside the project', async () => {
      mockAsker(ORG_A, 'viewer');
      pushTicket({ project_id: PROJECT_ID, org_id: ORG_A });
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result.reason).toBe('not_project_member');
      expect(keyLookups()).toBe(0);
    });

    it('returns not_found when ticket does not exist', async () => {
      mockAsker(ORG_A, 'member');
      mockDb.execute.mockResolvedValueOnce([]);
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });

    it('returns not_found for an id that is not a uuid, without a query', async () => {
      mockAsker(ORG_A, 'owner');
      const result = await preflightAccess(USER_ASKER, 'helpdesk.ticket', 'not-a-uuid');
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
      expect(mockDb.execute).not.toHaveBeenCalled();
    });
  });

  describe('bond.deal', () => {
    it('allows when member is the owner', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          owner_id: USER_ASKER,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.deal', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies bond_restricted_role_not_owner when member is not the owner', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          owner_id: USER_OTHER,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.deal', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('bond_restricted_role_not_owner');
    });

    it('allows admin to see any deal in the org even without ownership', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          owner_id: USER_OWNER,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.deal', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for cross-org deal', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_B,
          owner_id: USER_OWNER,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.deal', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('treats soft-deleted deals as not_found', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          owner_id: USER_ASKER,
          deleted_at: new Date(),
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.deal', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('bond.contact', () => {
    it('denies member viewing someone else\'s contact', async () => {
      mockAsker(ORG_A, 'viewer');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          owner_id: USER_OTHER,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.contact', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('bond_restricted_role_not_owner');
    });
  });

  describe('bond.company', () => {
    it('allows any org member to see a company', async () => {
      mockAsker(ORG_A, 'viewer');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.company', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies cross-org company with not_found', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_B,
          deleted_at: null,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'bond.company', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('brief.document', () => {
    it('allows organization-visibility documents to any org member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          visibility: 'organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies private documents with no collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'private',
        },
      ]);
      pushSelect([]); // not a collaborator
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('private_document_no_collaborator');
    });

    it('allows private documents when asker is the creator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: null,
          created_by: USER_ASKER,
          visibility: 'private',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows project documents when asker is a project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          visibility: 'project',
        },
      ]);
      pushSelect([]); // not a collaborator
      pushSelect([{ id: 'pm-1' }]); // is a project member
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies project documents with no project membership and no collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          visibility: 'project',
        },
      ]);
      pushSelect([]); // not a collaborator
      pushSelect([]); // not a project member
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });

    it('returns not_found for cross-org documents', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_B,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'brief.document', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('beacon.entry', () => {
    it('allows Organization visibility to org members', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          owned_by: USER_OTHER,
          visibility: 'Organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows Private to owned_by', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          owned_by: USER_ASKER,
          visibility: 'Private',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies Private to non-owner/non-creator with beacon_private_not_owner', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          owned_by: USER_OTHER,
          visibility: 'Private',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('beacon_private_not_owner');
    });

    it('allows Project visibility to project members', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          owned_by: USER_OTHER,
          visibility: 'Project',
        },
      ]);
      pushSelect([{ id: 'pm-1' }]); // is a project member
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies Project visibility with beacon_project_not_member when not a member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          owned_by: USER_OTHER,
          visibility: 'Project',
        },
      ]);
      pushSelect([]); // not a project member
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('beacon_project_not_member');
    });

    it('returns not_found for cross-org beacon', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          organization_id: ORG_B,
          project_id: null,
          created_by: USER_OTHER,
          owned_by: USER_OTHER,
          visibility: 'Organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'beacon.entry', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  // =========================================================================
  // Banter Feed entity-type registration (banter-feed-design-document.md §16)
  // =========================================================================

  const CHANNEL_ID = 'ffffffff-0000-0000-0000-000000000006';

  describe('banter.channel', () => {
    it('allows a member of a public channel', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
      pushSelect([{ id: 'cm-1' }]); // membership found
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
      expect(result.entity_org_id).toBe(ORG_A);
    });

    // Public channels are org-readable as of a5ee1b28 (feat(banter): make public
    // channels org-readable; feed surfaces them): a non-member org user may read
    // a public channel so the Banter Feed can surface it. Private/DM stay leak-safe.
    it('allows a non-member of a public channel (public channels are org-readable)', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
      pushSelect([]); // no membership — public channels are still org-readable
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
    });

    it('returns not_found for a non-member of a private channel (leak-safe)', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'private', is_archived: false }]);
      pushSelect([]); // no membership
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('does NOT elevate a non-member org admin', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'private', is_archived: false }]);
      pushSelect([]); // no membership — admin is not auto-allowed
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('allows a SuperUser without membership (bypass)', async () => {
      mockAsker(ORG_A, 'member', true);
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'private', is_archived: true }]);
      // no membership query — SuperUser bypasses membership and archived gate
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
    });

    it('returns not_found for an archived channel to a non-SuperUser', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: true }]);
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('returns not_found for a cross-org channel', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_B, type: 'public', is_archived: false }]);
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    // Guests only read the Banter channels they were added to, unless the org
    // sets banter_settings.allow_guest_access (same rule as banter-api).
    describe('guests', () => {
      const execute = vi.fn();
      beforeEach(() => {
        execute.mockReset();
        (mockDb as unknown as { execute: typeof execute }).execute = execute;
      });

      it('refuses a guest who is not a member of a public channel', async () => {
        execute.mockResolvedValue([{ allow_guest_access: false }]);
        mockAsker(ORG_A, 'guest');
        pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
        pushSelect([]); // no membership
        const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('not_found');
      });

      it('refuses a non-member guest when the org has no banter settings row', async () => {
        execute.mockResolvedValue([]);
        mockAsker(ORG_A, 'guest');
        pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
        pushSelect([]);
        const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
        expect(result.allowed).toBe(false);
      });

      it('allows a guest who is a member of the channel', async () => {
        mockAsker(ORG_A, 'guest');
        pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
        pushSelect([{ id: 'cm-1' }]);
        const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
        expect(result.allowed).toBe(true);
        expect(execute).not.toHaveBeenCalled();
      });

      it('allows a non-member guest on a public channel when the org allows guest access', async () => {
        execute.mockResolvedValue([{ allow_guest_access: true }]);
        mockAsker(ORG_A, 'guest');
        pushSelect([{ id: CHANNEL_ID, org_id: ORG_A, type: 'public', is_archived: false }]);
        pushSelect([]);
        const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID);
        expect(result.allowed).toBe(true);
      });
    });
  });

  describe('asker evaluated in an active org', () => {
    it('uses the active org when the asker is a member there', async () => {
      // Home org A; member of org B.
      mockAsker(ORG_B, 'member', false, ORG_A);
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_B, type: 'public', is_archived: false }]);
      pushSelect([{ id: 'cm-1' }]);
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID, {
        scopeOrgId: ORG_B,
      });
      expect(result.allowed).toBe(true);
      expect(result.entity_org_id).toBe(ORG_B);
    });

    it('lets a SuperUser act in an org they have no membership in', async () => {
      pushSelect([{ id: USER_ASKER, org_id: ORG_A, is_superuser: true }]); // home org A
      pushSelectAll([]); // no membership in org B
      pushSelectAll([]);
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_B, type: 'private', is_archived: false }]);
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID, {
        scopeOrgId: ORG_B,
      });
      expect(result.allowed).toBe(true);
      expect(result.entity_org_id).toBe(ORG_B);
    });

    it('sees nothing in an org the asker does not belong to', async () => {
      pushSelect([{ id: USER_ASKER, org_id: ORG_A, is_superuser: false }]);
      pushSelectAll([]); // no membership in org B
      pushSelectAll([]);
      pushSelect([{ id: CHANNEL_ID, org_id: ORG_B, type: 'public', is_archived: false }]);
      const result = await preflightAccess(USER_ASKER, 'banter.channel', CHANNEL_ID, {
        scopeOrgId: ORG_B,
      });
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });
  });

  describe('banter.message', () => {
    it('allows a message in a channel the asker belongs to', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          is_deleted: false,
          channel_id: CHANNEL_ID,
          org_id: ORG_A,
          type: 'public',
          is_archived: false,
        },
      ]);
      pushSelect([{ id: 'cm-1' }]); // membership found
      const result = await preflightAccess(USER_ASKER, 'banter.message', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a soft-deleted message', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          is_deleted: true,
          channel_id: CHANNEL_ID,
          org_id: ORG_A,
          type: 'public',
          is_archived: false,
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'banter.message', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('allows a message in a public channel even if the asker has not joined (public is org-readable)', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          is_deleted: false,
          channel_id: CHANNEL_ID,
          org_id: ORG_A,
          type: 'public',
          is_archived: false,
        },
      ]);
      pushSelect([]); // no membership — public channels are still org-readable
      const result = await preflightAccess(USER_ASKER, 'banter.message', ENTITY_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
    });
  });

  describe('bearing.goal', () => {
    it('allows any org member to read a goal (org-wide)', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_A }]);
      const result = await preflightAccess(USER_ASKER, 'bearing.goal', ENTITY_ID);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBe('ok');
    });

    it('returns not_found for a cross-org goal', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bearing.goal', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });

    it('returns not_found when the goal does not exist', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([]);
      const result = await preflightAccess(USER_ASKER, 'bearing.goal', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('bearing.kr', () => {
    it('allows a KR whose parent goal is in the asker org', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_A }]); // joined goal org
      const result = await preflightAccess(USER_ASKER, 'bearing.kr', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a KR whose goal is in another org', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bearing.kr', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('board.board', () => {
    it('allows organization-visibility boards to any org member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows private boards to a collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'private',
        },
      ]);
      pushSelect([{ id: 'bc-1' }]); // collaborator found
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies private boards with no collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'private',
        },
      ]);
      pushSelect([]); // not a collaborator
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('board_private_no_collaborator');
    });

    it('allows project boards to a project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          visibility: 'project',
        },
      ]);
      pushSelect([]); // not a collaborator
      pushSelect([{ id: 'pm-1' }]); // project member
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies project boards to a non-member, non-collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_A,
          project_id: PROJECT_ID,
          created_by: USER_OTHER,
          visibility: 'project',
        },
      ]);
      pushSelect([]); // not a collaborator
      pushSelect([]); // not a project member
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });

    it('returns not_found for a cross-org board', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        {
          id: ENTITY_ID,
          org_id: ORG_B,
          project_id: null,
          created_by: USER_OTHER,
          visibility: 'organization',
        },
      ]);
      const result = await preflightAccess(USER_ASKER, 'board.board', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('book.event', () => {
    it('allows any org member to read an event on a team calendar', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_A, calendar_id: PROJECT_ID, created_by: USER_OTHER }]);
      pushSelect([{ calendar_type: 'team', owner_user_id: USER_OTHER }]);
      const result = await preflightAccess(USER_ASKER, 'book.event', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a cross-org event', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'book.event', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('bill.invoice', () => {
    it('allows any org member to read an invoice (org-wide)', async () => {
      mockAsker(ORG_A, 'viewer');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_A }]);
      const result = await preflightAccess(USER_ASKER, 'bill.invoice', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a cross-org invoice', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: ENTITY_ID, organization_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bill.invoice', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('blank.form', () => {
    it('allows public forms to any org member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_A, project_id: null, visibility: 'public' },
      ]);
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows org-visibility forms to any org member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_A, project_id: null, visibility: 'org' },
      ]);
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows project-visibility forms to a project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_A, project_id: PROJECT_ID, visibility: 'project' },
      ]);
      pushSelect([{ id: 'pm-1' }]); // project member
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies project-visibility forms to a non-member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_A, project_id: PROJECT_ID, visibility: 'project' },
      ]);
      pushSelect([]); // not a project member
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });

    it('allows project-visibility forms to an org admin', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_A, project_id: PROJECT_ID, visibility: 'project' },
      ]);
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a cross-org form', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([
        { id: ENTITY_ID, organization_id: ORG_B, project_id: null, visibility: 'public' },
      ]);
      const result = await preflightAccess(USER_ASKER, 'blank.form', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  describe('bolt.rule', () => {
    it('allows any org member to read an automation (org-wide)', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: ENTITY_ID, org_id: ORG_A }]);
      const result = await preflightAccess(USER_ASKER, 'bolt.rule', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a cross-org automation', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([{ id: ENTITY_ID, org_id: ORG_B }]);
      const result = await preflightAccess(USER_ASKER, 'bolt.rule', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_found');
    });
  });

  // Mirrors blueprint-api's diagram read rule (diagram.service.ts).
  describe('blueprint.diagram', () => {
    function diagramRow(visibility: string, project_id: string | null, created_by = USER_OWNER) {
      return { id: ENTITY_ID, org_id: ORG_A, project_id, created_by, visibility };
    }

    it('denies a private diagram to an org member who is not a collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('private', null)]);
      pushSelect([]); // no collaborator row
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('blueprint_private_no_collaborator');
    });

    it('denies a private diagram to an org admin who is not a collaborator', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([diagramRow('private', null)]);
      pushSelect([]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(false);
    });

    it('allows a private diagram to a collaborator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('private', null)]);
      pushSelect([{ id: 'collab-1' }]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows a private diagram to its creator', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('private', null, USER_ASKER)]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('denies a project diagram to someone outside the project', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('project', PROJECT_ID)]);
      pushSelect([]); // not a project member
      pushSelect([]); // not a collaborator
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('not_project_member');
    });

    it('allows a project diagram to a project member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('project', PROJECT_ID)]);
      pushSelect([{ id: 'pm-1' }]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows a project diagram to an org admin', async () => {
      mockAsker(ORG_A, 'admin');
      pushSelect([diagramRow('project', PROJECT_ID)]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('allows an organization diagram to any org member', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([diagramRow('organization', null)]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });

    it('returns not_found for a cross-org diagram', async () => {
      mockAsker(ORG_B, 'admin');
      pushSelect([diagramRow('organization', null)]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.diagram', ENTITY_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });
  });

  describe('blueprint.node', () => {
    it('follows its private diagram', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A, project_id: null, created_by: USER_OWNER, visibility: 'private' }]);
      pushSelect([]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.node', ENTITY_ID);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('blueprint_private_no_collaborator');
    });

    it('follows its organization diagram', async () => {
      mockAsker(ORG_A, 'member');
      pushSelect([{ id: PROJECT_ID, org_id: ORG_A, project_id: null, created_by: USER_OWNER, visibility: 'organization' }]);
      const result = await preflightAccess(USER_ASKER, 'blueprint.node', ENTITY_ID);
      expect(result.allowed).toBe(true);
    });
  });
});

// A service account acts only while the person who created it is still a
// member or above in the org (service-account-standing.ts). One a viewer
// or guest created, or whose creator has since become one, sees nothing:
// every preflight and the org-level check bolt-api makes before delivering
// any event say no.
describe('service accounts and their creators', () => {
  const SERVICE = 'ffffffff-0000-0000-0000-000000000006';
  const SERVICE_2 = 'ffffffff-0000-0000-0000-000000000007';
  const CREATOR = 'ffffffff-0000-0000-0000-000000000008';

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.select.mockReset();
  });

  function serviceRow(id: string, created_by: string | null) {
    return { id, org_id: ORG_A, is_superuser: false, kind: 'service', created_by };
  }
  function humanRow(id: string, is_superuser = false) {
    return { id, org_id: ORG_A, is_superuser, kind: 'human', created_by: null };
  }

  for (const role of ['viewer', 'guest']) {
    it(`a service account a ${role} created cannot act in the org`, async () => {
      pushSelect([serviceRow(SERVICE, CREATOR)]);
      pushSelect([humanRow(CREATOR)]);
      pushSelect([{ legacy_role: role }]);
      expect(await askerCanActInOrg(SERVICE, ORG_A)).toBe(false);
    });

    it(`a service account a ${role} created sees no project`, async () => {
      pushSelect([serviceRow(SERVICE, CREATOR)]);
      pushSelect([humanRow(CREATOR)]);
      pushSelect([{ legacy_role: role }]);
      const result = await preflightAccess(SERVICE, 'bam.project', PROJECT_ID);
      expect(result).toEqual({ allowed: false, reason: 'not_found' });
    });
  }

  it('a service account whose creator left the org cannot act in it', async () => {
    pushSelect([serviceRow(SERVICE, CREATOR)]);
    pushSelect([humanRow(CREATOR)]);
    pushSelect([]); // no role in the org any more
    expect(await askerCanActInOrg(SERVICE, ORG_A)).toBe(false);
  });

  it('a service account created by another service account follows the chain to its human creator', async () => {
    // SERVICE_2 was created by SERVICE, which a guest created.
    pushSelect([serviceRow(SERVICE_2, SERVICE)]);
    pushSelect([serviceRow(SERVICE, CREATOR)]);
    pushSelect([{ legacy_role: 'member' }]); // SERVICE is a member
    pushSelect([humanRow(CREATOR)]);
    pushSelect([{ legacy_role: 'guest' }]); // its creator is a guest
    expect(await askerCanActInOrg(SERVICE_2, ORG_A)).toBe(false);
  });

  // After the creator check, loadAsker reads the account's own org
  // memberships and its org-scope roles.
  function accountInOrg(role: string) {
    pushSelectAll([{ org_id: ORG_A }]);
    pushSelectAll([{ scope_id: ORG_A, legacy_role: role }]);
  }

  it('a service account a member created can act in the org', async () => {
    pushSelect([serviceRow(SERVICE, CREATOR)]);
    pushSelect([humanRow(CREATOR)]);
    pushSelect([{ legacy_role: 'member' }]); // creator's role
    accountInOrg('member');
    expect(await askerCanActInOrg(SERVICE, ORG_A)).toBe(true);
  });

  it('a service account a SuperUser created can act in the org', async () => {
    pushSelect([serviceRow(SERVICE, CREATOR)]);
    pushSelect([humanRow(CREATOR, true)]);
    accountInOrg('member');
    expect(await askerCanActInOrg(SERVICE, ORG_A)).toBe(true);
  });

  it('a service account with no recorded creator (CLI or bootstrap) can act in the org', async () => {
    pushSelect([serviceRow(SERVICE, null)]);
    accountInOrg('member');
    expect(await askerCanActInOrg(SERVICE, ORG_A)).toBe(true);
  });

  it('a person in the org, whatever their role, can act in it', async () => {
    pushSelect([humanRow(USER_ASKER)]);
    accountInOrg('viewer');
    expect(await askerCanActInOrg(USER_ASKER, ORG_A)).toBe(true);
  });

  it('a person who is not a member of another org cannot act in it', async () => {
    pushSelect([{ ...humanRow(USER_ASKER), org_id: ORG_B }]);
    pushSelectAll([]); // no membership in org A
    pushSelectAll([]);
    expect(await askerCanActInOrg(USER_ASKER, ORG_A)).toBe(false);
  });
});

describe('askerIsOrgAdmin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.select.mockReset();
  });

  for (const [role, expected] of [
    ['owner', true],
    ['admin', true],
    ['member', false],
    ['viewer', false],
  ] as const) {
    it(`${role} -> ${expected}`, async () => {
      mockAsker(ORG_A, role);
      expect(await askerIsOrgAdmin(USER_ASKER, ORG_A)).toBe(expected);
    });
  }

  it('a SuperUser counts as an admin', async () => {
    mockAsker(ORG_A, 'member', true);
    expect(await askerIsOrgAdmin(USER_ASKER, ORG_A)).toBe(true);
  });
});
