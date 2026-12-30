// Role x action matrix under BBB_PERMISSIONS_ENFORCE=on.
//
// The built-in group defaults are not hand-written here: they come from
// replaying every migration in infra/postgres/migrations with
// scripts/lib/permission-grants-model.mjs, so this suite checks the
// grants production will actually hold. Each case runs a real Fastify
// route behind requireCan in "on" mode and asserts 200 (allow) or 403
// (deny) for Owner, Admin, Member, Viewer and Guest.

import { beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { permissionsPlugin } from '../index.js';
import { resolve } from '../resolver.js';
import { PERMISSIONS_BY_ID } from '../generated/permissions.js';
import type { PermissionContext } from '../types.js';

type Role = 'owner' | 'admin' | 'member' | 'viewer' | 'guest';
const ROLES: Role[] = ['owner', 'admin', 'member', 'viewer', 'guest'];

const ORG_ID = '00000000-0000-4000-8000-0000000000aa';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000bb';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolvePath(here, '..', '..', '..', '..');

// 'A' allow, 'D' deny, in ROLES order: owner, admin, member, viewer, guest.
const MATRIX: Record<string, Record<string, string>> = {
  bam: {
    'bam.org.update': 'AADDD',
    'bam.org_smtp_setting.update': 'AADDD',
    'bam.org_member_transfer_ownership.create': 'ADDDD',
    'bam.org_member.invite': 'AADDD',
    'bam.priority.create': 'AADDD',
    'bam.project.delete': 'AADDD',
    'bam.project.update': 'AAADD',
    'bam.project_task.create': 'AAADD',
    'bam.project_task.get': 'AAAAA',
    'bam.project_board.get': 'AAAAA',
    'bam.phase.delete': 'AAADD',
    'bam.label.delete': 'AAADD',
    'bam.epic.delete': 'AAADD',
    'bam.custom_field.delete': 'AAADD',
    'bam.view.delete': 'AAADD',
    'bam.project_import_csv.create': 'AAADD',
    'bam.project_webhook.create': 'AAADD',
    'bam.project_import_trello.create': 'AAADD',
    'bam.project_slack_integration.get': 'AADDD',
    'bam.project_slack_integration.update': 'AADDD',
    'bam.project_github_integration.update': 'AADDD',
    'bam.llm_provider_resolve.list': 'AAADD',
    'bam.llm_provider.create': 'AADDD',
    'bam.task_comment.create': 'AAAAA',
    'bam.comment_reaction.create': 'AAAAA',
    'bam.comment.update': 'AAAAA',
    'bam.system_setting.update': 'DDDDD',
    'bam.user.delete': 'DDDDD',
    'bam.superuser_backup.create': 'DDDDD',
  },
  banter: {
    'banter.channel_message.create': 'AAADD',
    'banter.message_reaction.create': 'AAAAD',
    'banter.channel.list': 'AAAAD',
    'banter.admin_setting.update': 'AADDD',
    'banter.feed_weight_org.update': 'AADDD',
    'banter.channel_me.update': 'AAAAD',
    'banter.user_presence.list': 'AAAAD',
  },
  bay: {
    'bay.asset.create': 'AAADD',
    'bay.asset.list': 'AAAAD',
    'bay.version_annotation.create': 'AAAAD',
    'bay.version_decision.update': 'AAADD',
    'bay.review_link.create': 'AAADD',
  },
  beacon: {
    'beacon.beacon.create': 'AAADD',
    'beacon.beacon.get': 'AAAAD',
    'beacon.beacon_comment.create': 'AAAAD',
  },
  bearing: {
    'bearing.goal.create': 'AAADD',
    'bearing.goal.get': 'AAAAD',
    // Period writes are org-admin only (requireOrgRole('admin') in periods.ts).
    'bearing.period.create': 'AADDD',
    'bearing.period.update': 'AADDD',
    'bearing.period.delete': 'AADDD',
    'bearing.period_activate.create': 'AADDD',
    'bearing.period_complete.create': 'AADDD',
    'bearing.period.list': 'AAAAD',
  },
  bench: {
    'bench.dashboard.create': 'AAADD',
    'bench.dashboard.get': 'AAAAD',
    // Scheduled report writes are org-admin only (requireOrgRole('admin') in reports.routes.ts).
    'bench.report.create': 'AADDD',
    'bench.report.update': 'AADDD',
    'bench.report.delete': 'AADDD',
    'bench.report_send_now.create': 'AADDD',
    'bench.report.list': 'AAAAD',
  },
  bill: {
    'bill.invoice.create': 'AAADD',
    'bill.invoice.get': 'AAAAD',
    'bill.invoice.finalize': 'AADDD',
    'bill.invoice.void': 'AADDD',
    'bill.invoice_void.create': 'AADDD',
    'bill.payment.delete': 'AADDD',
    'bill.expense_reimburse.create': 'AADDD',
    'bill.recurring_invoice_generate_now.create': 'AAADD',
  },
  bin: {
    'bin.asset.create': 'AAADD',
    'bin.asset.delete': 'AAADD',
    'bin.asset.list': 'AAAAD',
    'bin.folder.create': 'AAADD',
    'bin.data_comment.create': 'AAAAD',
  },
  blank: {
    'blank.form.create': 'AAADD',
    'blank.form.get': 'AAAAD',
  },
  blast: {
    'blast.campaign.create': 'AAADD',
    'blast.campaign.get': 'AAAAD',
  },
  blip: {
    'blip.entry.read': 'AAAAD',
    'blip.watch.read': 'AAAAD',
    'blip.view.create': 'AAADD',
    'blip.timelapse.create': 'AAADD',
    'blip.key.create': 'AADDD',
    'blip.retention.manage': 'AADDD',
    'blip.app.update': 'AADDD',
    'blip.app.delete': 'ADDDD',
  },
  board: {
    'board.board.create': 'AAADD',
    'board.board.get': 'AAAAD',
  },
  bolt: {
    'bolt.automation.create': 'AAADD',
    'bolt.automation.get': 'AAAAD',
    // Run history is members and above (requireRunHistoryRole in
    // apps/bolt-api/src/lib/automation-access.ts).
    'bolt.execution.list': 'AAADD',
    'bolt.execution.get': 'AAADD',
    'bolt.automation_execution.get': 'AAADD',
    'bolt.event_trace.get': 'AAADD',
    'bolt.event_recent.list': 'AAADD',
  },
  bond: {
    'bond.deal.create': 'AAADD',
    'bond.deal.delete': 'AAADD',
  },
  book: {
    'book.event.create': 'AAADD',
    'book.booking_page.create': 'AAADD',
  },
  brief: {
    'brief.document.create': 'AAADD',
    'brief.document.get': 'AAAAD',
    'brief.comment.update': 'AAAAD',
  },
};

interface ModelState {
  defaults: Record<Role, Map<string, boolean>>;
}

let groupIds: Record<Role, string>;
let groupDefaults: Map<string, boolean>;
let app: FastifyInstance;

function contextFor(role: Role, extra: Partial<PermissionContext> = {}): PermissionContext {
  return {
    subject: { id: `user-${role}`, is_superuser: false, kind: 'human', api_key_scope: null },
    memberships: [{ group_id: groupIds[role], scope_type: 'org', scope_id: ORG_ID, detached_at: null }],
    account_overrides: [],
    group_defaults: groupDefaults,
    ...extra,
  };
}

beforeAll(async () => {
  const modelUrl = pathToFileURL(resolvePath(repoRoot, 'scripts', 'lib', 'permission-grants-model.mjs')).href;
  const model = (await import(/* @vite-ignore */ modelUrl)) as {
    GROUP_IDS: Record<Role, string>;
    replayMigrations: (root: string) => { state: ModelState; problems: unknown[] };
  };
  const { state, problems } = model.replayMigrations(repoRoot);
  expect(problems).toEqual([]);
  groupIds = model.GROUP_IDS;
  groupDefaults = new Map();
  for (const role of ROLES) {
    for (const [id, granted] of state.defaults[role]) groupDefaults.set(`${groupIds[role]}:${id}`, granted);
  }

  app = Fastify();
  await app.register(permissionsPlugin, {
    mode: 'on',
    contextLoader: async (request) => contextFor(request.headers['x-role'] as Role),
    scopeLoader: (request) => ({
      org_id: ORG_ID,
      project_id: (request.headers['x-project'] as string | undefined) ?? null,
    }),
  });
  const ids = new Set<string>(Object.values(MATRIX).flatMap((m) => Object.keys(m)));
  for (const id of ids) {
    app.get(`/gate/${id}`, { preHandler: [app.requireCan(id)] }, async () => ({ ok: true }));
  }
  await app.ready();
});

async function statusFor(id: string, headers: Record<string, string>): Promise<number> {
  const res = await app.inject({ method: 'GET', url: `/gate/${id}`, headers });
  return res.statusCode;
}

for (const [appName, cases] of Object.entries(MATRIX)) {
  describe(`enforcement on: ${appName}`, () => {
    for (const [id, expected] of Object.entries(cases)) {
      it(`${id} -> ${expected}`, async () => {
        expect(PERMISSIONS_BY_ID.has(id)).toBe(true);
        const got = [];
        for (const role of ROLES) {
          got.push((await statusFor(id, { 'x-role': role })) === 200 ? 'A' : 'D');
        }
        expect(got.join('')).toBe(expected);
      });
    }
  });
}

describe('enforcement on: detached memberships', () => {
  // A user with any per-account override is detached from their group and
  // resolves only from account_permissions rows. Their snapshot is what the
  // group held when they detached (modelled as the defaults before the
  // back-fill delta), plus what the delta writes for detached users.
  const DELTA = '0411_permissions_seed_actions_delta_023.sql';
  let snapshots: Record<Role, Map<string, boolean>>;

  beforeAll(async () => {
    const modelUrl = pathToFileURL(resolvePath(repoRoot, 'scripts', 'lib', 'permission-grants-model.mjs')).href;
    const model = (await import(/* @vite-ignore */ modelUrl)) as {
      replayMigrations: (root: string, opts?: { exclude?: string[] }) => { state: ModelState };
      detachedSnapshotIds: (text: string) => { insert: Set<string>; update: Set<string> };
    };
    const before = model.replayMigrations(repoRoot, { exclude: [DELTA] }).state;
    const after = model.replayMigrations(repoRoot).state;
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(resolvePath(repoRoot, 'infra', 'postgres', 'migrations', DELTA), 'utf8');
    const { insert, update } = model.detachedSnapshotIds(sql);
    snapshots = {} as Record<Role, Map<string, boolean>>;
    for (const role of ROLES) {
      const snap = new Map(before.defaults[role]);
      for (const id of insert) {
        if (!snap.has(id) && after.defaults[role].has(id)) snap.set(id, after.defaults[role].get(id)!);
      }
      for (const id of update) {
        if (snap.has(id) && after.defaults[role].has(id)) snap.set(id, after.defaults[role].get(id)!);
      }
      snapshots[role] = snap;
    }
  });

  function detachedStatus(role: Role, id: string): 'A' | 'D' {
    const ctx = contextFor(role, {
      memberships: [{ group_id: groupIds[role], scope_type: 'org', scope_id: ORG_ID, detached_at: '2026-01-01T00:00:00.000Z' }],
      account_overrides: [...snapshots[role]].map(([permission_id, granted]) => ({
        scope_type: 'org' as const,
        scope_id: ORG_ID,
        permission_id,
        granted,
        is_snapshot: true,
      })),
    });
    return resolve(ctx, id, { org_id: ORG_ID, project_id: null }).decision === 'allow' ? 'A' : 'D';
  }

  const CASES: Record<string, string> = {
    'bin.asset.create': 'AAADD',
    'bam.priority.create': 'AADDD',
    'bam.org.update': 'AADDD',
    'bam.phase.delete': 'AAADD',
    'bam.task_comment.create': 'AAAAA',
    'bill.payment.delete': 'AADDD',
    'blip.key.create': 'AADDD',
  };
  for (const [id, expected] of Object.entries(CASES)) {
    it(`${id} -> ${expected} for detached users`, () => {
      expect(ROLES.map((r) => detachedStatus(r, id)).join('')).toBe(expected);
    });
  }
});

describe('enforcement on: project scope without a project role', () => {
  it('a plain Member is refused project deletion with the project in scope', async () => {
    expect(await statusFor('bam.project.delete', { 'x-role': 'member', 'x-project': PROJECT_ID })).toBe(403);
  });

  it('org defaults still apply when the project has no membership row', async () => {
    expect(await statusFor('bam.phase.delete', { 'x-role': 'member', 'x-project': PROJECT_ID })).toBe(200);
    expect(await statusFor('bam.phase.delete', { 'x-role': 'viewer', 'x-project': PROJECT_ID })).toBe(403);
  });
});
