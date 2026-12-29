import { describe, it, expect, vi, beforeEach } from 'vitest';

// Visibility answers given for a request are limited to the org that
// request is acting in (the session's active org, or the org an API key is
// pinned to). Alice belongs to org A and org B. Acting in A (for example
// with a key pinned to A), she cannot read B's attachment metadata, link to
// a B entity, or have can_access confirm that a B id exists. Acting in B,
// she can.

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', SESSION_TTL_SECONDS: 604800 },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-db-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

vi.mock('../src/services/upload.service.js', () => ({
  getFileUrl: vi.fn(async () => 'https://signed.example/obj'),
  ensureBucket: vi.fn(),
  uploadFile: vi.fn(),
  getFileStream: vi.fn(),
  deleteFile: vi.fn(),
  buildStorageKey: vi.fn(),
}));

import { reset, state } from './helpers/table-db-mock.js';
import { preflightAccess } from '../src/services/visibility.service.js';
import {
  getAttachmentMetaById,
  listAttachmentsForParent,
} from '../src/services/attachment-meta.service.js';
import { createLink } from '../src/services/entity-links.service.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ALICE = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const TASK_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const TASK_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const ATT_B = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
const PROJECT_A = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const PROJECT_B = 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3';

const TASKS: Record<string, { id: string; project_id: string; org_id: string }> = {
  [TASK_A]: { id: TASK_A, project_id: PROJECT_A, org_id: ORG_A },
  [TASK_B]: { id: TASK_B, project_id: PROJECT_B, org_id: ORG_B },
};

beforeEach(() => {
  reset((call) => {
    if (call.op === 'insert') return [{ id: 'link-1', created_at: new Date() }];
    if (call.op !== 'select') return [];
    const where = call.whereText ?? '';
    switch (call.table) {
      case 'users':
        return [{ id: ALICE, org_id: ORG_A, is_superuser: false, kind: 'human' }];
      case 'organization_memberships':
        return [{ org_id: ORG_A }, { org_id: ORG_B }];
      case 'account_group_memberships':
        // Admin in both orgs, so project membership never decides the answer.
        return [
          { scope_id: ORG_A, legacy_role: 'admin' },
          { scope_id: ORG_B, legacy_role: 'admin' },
        ];
      case 'tasks': {
        const hit = Object.values(TASKS).find((t) => where.includes(t.id));
        return hit ? [hit] : [];
      }
      case 'attachments':
        if (where.includes(ATT_B) || where.includes(TASK_B)) {
          return [
            {
              id: ATT_B,
              task_id: TASK_B,
              uploader_id: ALICE,
              filename: 'org-b-contract.pdf',
              content_type: 'application/pdf',
              size_bytes: 10,
              storage_key: 'k',
              scan_status: 'clean',
              created_at: new Date(0),
            },
          ];
        }
        return [];
      default:
        return [];
    }
  });
});

describe('visibility answers are limited to the active org', () => {
  it('can_access scoped to org A does not confirm an org B task', async () => {
    expect(await preflightAccess(ALICE, 'bam.task', TASK_B, { scopeOrgId: ORG_A })).toEqual({
      allowed: false,
      reason: 'not_found',
    });
  });

  it('can_access scoped to org B allows the org B task', async () => {
    const res = await preflightAccess(ALICE, 'bam.task', TASK_B, { scopeOrgId: ORG_B });
    expect(res).toMatchObject({ allowed: true, entity_org_id: ORG_B });
  });

  it('acting in org A, attachment_get on an org B attachment is NOT_FOUND', async () => {
    const res = await getAttachmentMetaById(ALICE, ATT_B, ORG_A);
    expect(res).toEqual({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('acting in org A, attachment_list on an org B task is NOT_FOUND', async () => {
    const res = await listAttachmentsForParent(ALICE, 'bam.task', TASK_B, { scopeOrgId: ORG_A });
    expect(res).toEqual({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('acting in org B, attachment_get on the org B attachment works', async () => {
    const res = await getAttachmentMetaById(ALICE, ATT_B, ORG_B);
    expect(res.ok).toBe(true);
  });

  it('acting in org A, a link from an org A task to an org B task is refused', async () => {
    const res = await createLink({
      callerUserId: ALICE,
      orgId: ORG_A,
      srcType: 'bam.task',
      srcId: TASK_A,
      dstType: 'bam.task',
      dstId: TASK_B,
      linkKind: 'related_to',
    });
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN', preflight: { side: 'dst', reason: 'not_found' } });
    expect(state.calls.some((c) => c.op === 'insert' && c.table === 'entity_links')).toBe(false);
  });
});
