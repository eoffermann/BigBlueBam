// Permission scope for api routes, and project admin roles under
// BBB_PERMISSIONS_ENFORCE=on. The project-admin cases resolve against the
// built-in defaults replayed from every migration, with the real resolver.

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolvePermission, type PermissionContext } from '@bigbluebam/permissions';

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));

import {
  BUILTIN_ADMIN_GROUP_ID,
  BUILTIN_MEMBER_GROUP_ID,
  PROJECT_ADMIN_GROUP_ID,
  isProjectAdminPermission,
  projectAdminMemberships,
  scopeFromRequestParts,
} from '../src/lib/permission-scope.js';
import { buildGroupDefaults, groupIdsToLoad, loadProjectAdminMemberships } from '../src/services/permissions.service.js';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000b2';

describe('scopeFromRequestParts', () => {
  it('reads :id on /projects/:id and its sub-routes', () => {
    expect(scopeFromRequestParts({ orgId: ORG, routeUrl: '/projects/:id', params: { id: PROJECT } })).toEqual({
      org_id: ORG,
      project_id: PROJECT,
    });
    expect(
      scopeFromRequestParts({ orgId: ORG, routeUrl: '/projects/:id/slack-integration', params: { id: PROJECT } }).project_id,
    ).toBe(PROJECT);
  });

  it('does not treat :id on other routes as a project', () => {
    expect(scopeFromRequestParts({ orgId: ORG, routeUrl: '/phases/:id', params: { id: PROJECT } }).project_id).toBeNull();
    expect(scopeFromRequestParts({ orgId: ORG, routeUrl: '/org/members/:id', params: { id: PROJECT } }).project_id).toBeNull();
    expect(
      scopeFromRequestParts({ orgId: ORG, routeUrl: '/public/projects/:id/calendar.ics', params: { id: PROJECT } }).project_id,
    ).toBeNull();
  });

  it('prefers explicit project params, then a project resolved from the entity', () => {
    expect(scopeFromRequestParts({ orgId: ORG, routeUrl: '/x/:projectId', params: { projectId: PROJECT } }).project_id).toBe(PROJECT);
    expect(
      scopeFromRequestParts({ orgId: ORG, routeUrl: '/labels/:id', params: { id: 'l1' }, resolvedProjectId: PROJECT }).project_id,
    ).toBe(PROJECT);
  });
});

describe('projectAdminMemberships', () => {
  const memberOrgRow = { group_id: BUILTIN_MEMBER_GROUP_ID, scope_type: 'org', scope_id: ORG, detached_at: null };
  const memberOrg = [memberOrgRow];

  it('adds a project-admin membership per administered project for a live org Member', () => {
    expect(projectAdminMemberships(memberOrg, ORG, [PROJECT, PROJECT])).toEqual([
      { group_id: PROJECT_ADMIN_GROUP_ID, scope_type: 'project', scope_id: PROJECT, detached_at: null },
    ]);
  });

  it('adds nothing for other org roles, detached memberships or org-scope denies', () => {
    const adminOrg = [{ group_id: BUILTIN_ADMIN_GROUP_ID, scope_type: 'org', scope_id: ORG, detached_at: null }];
    expect(projectAdminMemberships(adminOrg, ORG, [PROJECT])).toEqual([]);
    const viewerOrg = [{ group_id: '44444444-4444-4444-8444-444444444444', scope_type: 'org', scope_id: ORG, detached_at: null }];
    expect(projectAdminMemberships(viewerOrg, ORG, [PROJECT])).toEqual([]);
    const detached = [{ ...memberOrgRow, detached_at: new Date() }];
    expect(projectAdminMemberships(detached, ORG, [PROJECT])).toEqual([]);
    expect(
      projectAdminMemberships(memberOrg, ORG, [PROJECT], [{ scope_type: 'org', scope_id: ORG, granted: false }]),
    ).toEqual([]);
  });

  it('keeps an explicit project-scope membership', () => {
    const withProject = [
      ...memberOrg,
      { group_id: BUILTIN_MEMBER_GROUP_ID, scope_type: 'project', scope_id: PROJECT, detached_at: null },
    ];
    expect(projectAdminMemberships(withProject, ORG, [PROJECT])).toEqual([]);
  });

  it('a failing project lookup degrades to no project-admin rows instead of failing the request', async () => {
    // The mocked db has no select(), so the lookup throws.
    await expect(loadProjectAdminMemberships('u-member', ORG, memberOrg)).resolves.toEqual([]);
  });

  it('loads the built-in Admin defaults in place of the project-admin group', () => {
    expect(groupIdsToLoad([{ group_id: BUILTIN_MEMBER_GROUP_ID }, { group_id: PROJECT_ADMIN_GROUP_ID }]).sort()).toEqual(
      [BUILTIN_ADMIN_GROUP_ID, BUILTIN_MEMBER_GROUP_ID].sort(),
    );
  });

  it('covers project structure but not org administration', () => {
    for (const id of ['bam.project.delete', 'bam.phase.delete', 'bam.project_member.create', 'bam.project_slack_integration.update', 'bam.webhook.delete']) {
      expect(isProjectAdminPermission(id), id).toBe(true);
    }
    for (const id of ['bam.org.update', 'bam.priority.create', 'bam.org_member.invite', 'bam.agent_runner_webhook.create', 'bill.invoice.finalize']) {
      expect(isProjectAdminPermission(id), id).toBe(false);
    }
  });
});

describe('project admins under enforcement on', () => {
  let defaultRows: { group_id: string; permission_id: string; granted: boolean }[];

  beforeAll(async () => {
    const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const url = pathToFileURL(resolvePath(repoRoot, 'scripts', 'lib', 'permission-grants-model.mjs')).href;
    const model = (await import(/* @vite-ignore */ url)) as {
      GROUP_IDS: Record<string, string>;
      replayMigrations: (root: string) => { state: { defaults: Record<string, Map<string, boolean>> } };
    };
    const { state } = model.replayMigrations(repoRoot);
    defaultRows = [];
    for (const [role, groupId] of [
      ['admin', BUILTIN_ADMIN_GROUP_ID],
      ['member', BUILTIN_MEMBER_GROUP_ID],
    ] as const) {
      expect(model.GROUP_IDS[role]).toBe(groupId);
      for (const [permission_id, granted] of state.defaults[role] ?? new Map<string, boolean>()) {
        defaultRows.push({ group_id: groupId, permission_id, granted });
      }
    }
  });

  function memberContext(adminProjects: string[]): PermissionContext {
    const base = [{ group_id: BUILTIN_MEMBER_GROUP_ID, scope_type: 'org' as const, scope_id: ORG, detached_at: null }];
    const extra = projectAdminMemberships(base, ORG, adminProjects);
    return {
      subject: { id: 'u-member', is_superuser: false, kind: 'human', api_key_scope: null },
      memberships: [...base, ...extra],
      account_overrides: [],
      group_defaults: buildGroupDefaults(defaultRows),
    };
  }

  const decide = (ctx: PermissionContext, id: string, project: string | null) =>
    resolvePermission(ctx, id, { org_id: ORG, project_id: project }).decision;

  it('a Member who administers a project can delete it', () => {
    expect(decide(memberContext([PROJECT]), 'bam.project.delete', PROJECT)).toBe('allow');
  });

  it('but not another project, and not without the project in scope', () => {
    const ctx = memberContext([PROJECT]);
    expect(decide(ctx, 'bam.project.delete', OTHER_PROJECT)).toBe('deny');
    expect(decide(ctx, 'bam.project.delete', null)).toBe('deny');
  });

  it('project admin rights never reach org administration, even with the project in scope', () => {
    const ctx = memberContext([PROJECT]);
    for (const id of ['bam.org.update', 'bam.priority.create', 'bam.org_member.invite', 'bam.llm_provider.create']) {
      expect(decide(ctx, id, PROJECT), id).toBe('deny');
    }
  });

  it('a Member who administers a project manages its Slack and GitHub integrations there only', () => {
    const ctx = memberContext([PROJECT]);
    for (const id of [
      'bam.project_slack_integration.get',
      'bam.project_slack_integration.update',
      'bam.project_slack_integration.delete',
      'bam.project_slack_integration_test.create',
      'bam.project_github_integration.get',
      'bam.project_github_integration.update',
      'bam.project_github_integration.delete',
    ]) {
      expect(decide(ctx, id, PROJECT), id).toBe('allow');
      expect(decide(ctx, id, OTHER_PROJECT), id).toBe('deny');
      expect(decide(memberContext([]), id, PROJECT), id).toBe('deny');
    }
  });

  it('a Member without the project admin role is refused project deletion', () => {
    expect(decide(memberContext([]), 'bam.project.delete', PROJECT)).toBe('deny');
  });

  it('ordinary member work in the administered project still resolves through the org defaults', () => {
    const ctx = memberContext([PROJECT]);
    expect(decide(ctx, 'bam.task_comment.create', PROJECT)).toBe('allow');
    expect(decide(ctx, 'bam.project_task.create', PROJECT)).toBe('allow');
  });
});
