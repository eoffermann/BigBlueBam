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
    // Task comments use the 'comment' project level, which lets guests in and
    // refuses org viewers (apps/api/src/middleware/authorize.ts); 0423.
    'bam.task_comment.create': 'AAADA',
    'bam.comment.create': 'AAADA',
    'bam.comment_reaction.create': 'AAAAA',
    'bam.comment.update': 'AAADA',
    'bam.comment.delete': 'AAADA',
    // requireOrgAdmin routes: GET /org/members/:userId and GET /v1/guests (0423).
    'bam.org_member.get': 'AADDD',
    'bam.guest.list': 'AADDD',
    'bam.system_setting.update': 'DDDDD',
    'bam.user.delete': 'DDDDD',
    'bam.superuser_backup.create': 'DDDDD',
    // Read-only MCP tool ids, aligned with the REST routes they call (0423).
    'bam.count_by_phrase.task': 'AAAAD',
    'bam.report.burndown': 'AAAAD',
    'bam.report.cumulative_flow': 'AAAAD',
    'bam.report.cycle_time': 'AAAAD',
    'bam.report.status_distribution': 'AAAAD',
    'bam.report.time_tracking': 'AAAAD',
    'bam.report.velocity': 'AAAAD',
    'bam.report.workload': 'AAAAD',
    'bam.sprint.report': 'AAAAD',
    // Bam resolver tools; their routes check the guest's project membership.
    'bam.epics.list': 'AAAAA',
    'bam.labels.list': 'AAAAA',
    'bam.phases.list': 'AAAAA',
    'bam.sprint.list': 'AAAAA',
    'bam.states.list': 'AAAAA',
    'bam.task_by_human_id.get': 'AAAAA',
    // bam_list_member_projects stays admin and above: its route runs requireOrgAdmin.
    'bam.member_projects.list': 'AADDD',
    // The route id for the same read: requireOrgAdmin refuses Viewers (0423).
    'bam.org_member_project.get': 'AADDD',
    // Dedupe decisions run requireOrgRole('member') on both routes (0424).
    'bam.dedupe_decision.create': 'AAADD',
    'bam.dedupe_decision_pending.list': 'AAADD',
  },
  platform: {
    // list_members: GET /org/members and GET /projects/:id/members let Members and Viewers in.
    'platform.org.list_members': 'AAAAD',
  },
  shared: {
    // Members and above, as GET /v1/dedupe-decisions/pending (0424).
    'shared.dedupe.list_pending': 'AAADD',
    'shared.dedupe.record_decision': 'AAADD',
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
    // POST /versions/:id/annotations runs requireOrgRole('member') (0423).
    'bay.version_annotation.create': 'AAADD',
    'bay.version_decision.update': 'AAADD',
    'bay.review_link.create': 'AAADD',
  },
  beacon: {
    'beacon.beacon.create': 'AAADD',
    'beacon.beacon.get': 'AAAAD',
    'beacon.beacon_comment.create': 'AAAAD',
    // Read-only MCP tool ids (beacon_policy_resolve, beacon_suggest, beacon_versions).
    'beacon.resolve.policy': 'AAAAD',
    'beacon.self.suggest': 'AAAAD',
    'beacon.self.versions': 'AAAAD',
    // beacon_query_save: POST /search/saved runs requireOrgRole('member') (0423).
    'beacon.save.query': 'AAADD',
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
    // The MCP tool ids for the same period writes (bearing_period_* tools).
    'bearing.create.period': 'AADDD',
    'bearing.update.period': 'AADDD',
    'bearing.delete.period': 'AADDD',
    'bearing.activate.period': 'AADDD',
    'bearing.complete.period': 'AADDD',
    // Read-only MCP tool ids (bearing_at_risk, bearing_goals, bearing_periods).
    'bearing.risk.at': 'AAAAD',
    'bearing.self.goals': 'AAAAD',
    'bearing.self.periods': 'AAAAD',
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
    // The MCP tool ids for the same report writes (bench_*_scheduled_report,
    // bench_generate_report).
    'bench.scheduled_report.create': 'AADDD',
    'bench.scheduled_report.update': 'AADDD',
    'bench.scheduled_report.delete': 'AADDD',
    'bench.report.generate': 'AADDD',
    // The manual materialized-view refresh is org-admin only
    // (requireOrgRole('admin') in materialized-views.routes.ts): the route id
    // and the bench_refresh_materialized_view tool id (0428).
    'bench.materialized_view_refresh.create': 'AADDD',
    'bench.materialized_view.refresh': 'AADDD',
    'bench.materialized_views.list': 'AAAAD',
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
    // Read-only MCP tool id (bill_resolve_rate).
    'bill.rate.resolve': 'AAAAD',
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
    // Read-only MCP tool id (blast_check_unsubscribed).
    'blast.unsubscribed.check': 'AAAAD',
    // blast_evaluate_segment, blast_preview_template: the routes run
    // requireOrgRole('member') (0423).
    'blast.segment.evaluate': 'AAADD',
    'blast.template.preview': 'AAADD',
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
    // The MCP tool ids for the same run history (bolt_list_executions,
    // bolt_recent_events, bolt_execution_detail, bolt_executions,
    // bolt_event_trace).
    'bolt.executions.list': 'AAADD',
    'bolt.events.recent': 'AAADD',
    'bolt.detail.execution': 'AAADD',
    'bolt.self.executions': 'AAADD',
    'bolt.trace.event': 'AAADD',
    // The event and action catalogs are not run history: GET /events,
    // GET /events/:source and GET /actions let Viewers in (bolt_events,
    // bolt_actions).
    'bolt.self.events': 'AAAAD',
    'bolt.self.actions': 'AAAAD',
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
    // Read-only MCP tool id (brief_versions).
    'brief.self.versions': 'AAAAD',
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

// The grants migration after the back-fill delta. Its statements are applied
// to in-memory copies of the tables they touch by applyGrantStatements.
const LATE_GRANTS = '0421_permissions_grants_match_admin_and_run_history_rules.sql';
// The grants migration that aligns read-only MCP tool ids with their routes.
const MCP_TOOL_GRANTS = '0423_permissions_read_only_mcp_tools_match_their_routes.sql';
// The grants migration that makes the Bench materialized-view refresh admin only.
const MV_REFRESH_GRANTS = '0428_permissions_bench_mv_refresh_admin_only.sql';
const LATE_GRANT_FILES = [LATE_GRANTS, MCP_TOOL_GRANTS, MV_REFRESH_GRANTS];

interface SimRow {
  user: string;
  group: string;
  permission_id: string;
  granted: boolean;
  is_snapshot: boolean;
  detached: boolean;
}

interface SimDb {
  pgd: Map<string, boolean>;
  baseline: Map<string, boolean>;
  account: SimRow[];
}

const UUID_RE = '[0-9a-fA-F-]{36}';
const DEFAULTS_UPDATE = new RegExp(
  `^UPDATE (permission_group_defaults|permission_group_defaults_baseline) SET granted = (true|false) WHERE group_id = '(${UUID_RE})' AND permission_id IN \\(([^)]*)\\)$`,
  'i',
);

function sqlLiterals(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
}

/** Group default changes a grants migration makes: `<group id>:<permission id>` to the new value. */
function groupDefaultChanges(sqlText: string, split: (t: string) => string[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const raw of split(sqlText)) {
    const m = raw.replace(/\s+/g, ' ').trim().match(DEFAULTS_UPDATE);
    if (!m || m[1]!.toLowerCase() !== 'permission_group_defaults') continue;
    for (const id of sqlLiterals(m[4]!)) out.set(`${m[3]}:${id}`, m[2]!.toLowerCase() === 'true');
  }
  return out;
}

/**
 * Applies a grants migration's statements to `db`, as Postgres would. Only
 * the shapes 0421 uses are recognized; any other statement throws, so a
 * change of shape fails here instead of being skipped.
 *
 *   UPDATE permission_group_defaults[_baseline] SET granted = <bool>
 *    WHERE group_id = '<uuid>' AND permission_id IN (...)
 *   UPDATE account_permissions ap SET granted = pgd.granted ...: rows whose
 *    (group, permission) pair the WHERE clause admits take the group's
 *    current default. The pairs come from `(agm.group_id = '<uuid>' AND
 *    ap.permission_id IN (...))` terms, or, without those, from every group
 *    in `agm.group_id IN (...)` crossed with every id in
 *    `ap.permission_id IN (...)`.
 */
function applyGrantStatements(sqlText: string, db: SimDb, split: (t: string) => string[]): void {
  for (const raw of split(sqlText)) {
    const stmt = raw.replace(/\s+/g, ' ').trim();
    const def = stmt.match(DEFAULTS_UPDATE);
    if (def) {
      const table = def[1]!.toLowerCase() === 'permission_group_defaults' ? db.pgd : db.baseline;
      for (const id of sqlLiterals(def[4]!)) {
        const key = `${def[3]}:${id}`;
        if (table.has(key)) table.set(key, def[2]!.toLowerCase() === 'true');
      }
      continue;
    }
    if (/^UPDATE account_permissions ap SET granted = pgd\.granted /i.test(stmt)) {
      const pairs = new Set<string>();
      const paired = [
        ...stmt.matchAll(
          new RegExp(`\\(\\s*agm\\.group_id = '(${UUID_RE})' AND ap\\.permission_id IN \\(([^)]*)\\)\\s*\\)`, 'gi'),
        ),
      ];
      if (paired.length > 0) {
        for (const m of paired) for (const id of sqlLiterals(m[2]!)) pairs.add(`${m[1]}:${id}`);
      } else {
        const groups = stmt.match(/agm\.group_id IN \(([^)]*)\)/i);
        const ids = stmt.match(/ap\.permission_id IN \(([^)]*)\)/i);
        if (!groups || !ids) throw new Error(`unrecognized account_permissions update: ${stmt.slice(0, 160)}`);
        for (const g of sqlLiterals(groups[1]!)) for (const id of sqlLiterals(ids[1]!)) pairs.add(`${g}:${id}`);
      }
      const snapshotOnly = /\bap\.is_snapshot = true\b/i.test(stmt);
      const detachedOnly = /\bagm\.detached_at IS NOT NULL\b/i.test(stmt);
      for (const row of db.account) {
        if (snapshotOnly && !row.is_snapshot) continue;
        if (detachedOnly && !row.detached) continue;
        const key = `${row.group}:${row.permission_id}`;
        if (!pairs.has(key) || !db.pgd.has(key)) continue;
        row.granted = db.pgd.get(key)!;
      }
      continue;
    }
    throw new Error(`unrecognized statement: ${stmt.slice(0, 160)}`);
  }
}

interface ModelModule {
  GROUP_IDS: Record<Role, string>;
  replayMigrations: (root: string, opts?: { exclude?: string[]; before?: string }) => { state: ModelState };
  detachedSnapshotIds: (text: string) => { insert: Set<string>; update: Set<string> };
  splitSql: (text: string) => string[];
}

async function loadModel(): Promise<ModelModule> {
  const modelUrl = pathToFileURL(resolvePath(repoRoot, 'scripts', 'lib', 'permission-grants-model.mjs')).href;
  return (await import(/* @vite-ignore */ modelUrl)) as ModelModule;
}

async function readMigration(file: string): Promise<string> {
  const { readFileSync } = await import('node:fs');
  return readFileSync(resolvePath(repoRoot, 'infra', 'postgres', 'migrations', file), 'utf8');
}

describe('enforcement on: detached memberships', () => {
  // A user with any per-account override is detached from their group and
  // resolves only from account_permissions rows. Their snapshot is what the
  // group held when they detached (modelled as the defaults before the
  // back-fill delta), plus what the delta writes for detached users, plus
  // what the later grants migrations (0421, 0423) write to their snapshot
  // rows, applied in order against the group defaults as each finds them.
  const DELTA = '0411_permissions_seed_actions_delta_023.sql';
  let snapshots: Record<Role, Map<string, boolean>>;
  let simulatedDefaults: Map<string, boolean>;

  beforeAll(async () => {
    const model = await loadModel();
    const before = model.replayMigrations(repoRoot, { exclude: [DELTA, ...LATE_GRANT_FILES] }).state;
    const mid = model.replayMigrations(repoRoot, { exclude: LATE_GRANT_FILES }).state;
    const { insert, update } = model.detachedSnapshotIds(await readMigration(DELTA));
    snapshots = {} as Record<Role, Map<string, boolean>>;
    for (const role of ROLES) {
      const snap = new Map(before.defaults[role]);
      for (const id of insert) {
        if (!snap.has(id) && mid.defaults[role].has(id)) snap.set(id, mid.defaults[role].get(id)!);
      }
      for (const id of update) {
        if (snap.has(id) && mid.defaults[role].has(id)) snap.set(id, mid.defaults[role].get(id)!);
      }
      snapshots[role] = snap;
    }

    // 0421, 0423 then 0428, starting from the group defaults before any ran.
    const pgd = new Map<string, boolean>();
    for (const role of ROLES) {
      for (const [id, granted] of mid.defaults[role]) pgd.set(`${groupIds[role]}:${id}`, granted);
    }
    const db: SimDb = { pgd, baseline: new Map(), account: [] };
    for (const role of ROLES) {
      for (const [permission_id, granted] of snapshots[role]) {
        db.account.push({
          user: `detached-${role}`,
          group: groupIds[role],
          permission_id,
          granted,
          is_snapshot: true,
          detached: true,
        });
      }
    }
    for (const file of LATE_GRANT_FILES) applyGrantStatements(await readMigration(file), db, model.splitSql);
    simulatedDefaults = db.pgd;
    for (const role of ROLES) {
      for (const row of db.account) if (row.group === groupIds[role]) snapshots[role].set(row.permission_id, row.granted);
    }
  });

  it('the simulated late grants leave the group defaults the full replay gives', () => {
    expect(simulatedDefaults.size).toBe(groupDefaults.size);
    for (const [key, granted] of groupDefaults) expect(simulatedDefaults.get(key), key).toBe(granted);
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
    'bam.task_comment.create': 'AAADA',
    'bam.guest.list': 'AADDD',
    'bay.version_annotation.create': 'AAADD',
    'bill.payment.delete': 'AADDD',
    'blip.key.create': 'AADDD',
    'bench.report.create': 'AADDD',
    'bench.materialized_view_refresh.create': 'AADDD',
    'bench.materialized_view.refresh': 'AADDD',
    'bearing.create.period': 'AADDD',
    'bolt.execution.list': 'AAADD',
    'bolt.events.recent': 'AAADD',
    'bearing.self.periods': 'AAAAD',
    'bam.report.burndown': 'AAAAD',
    'platform.org.list_members': 'AAAAD',
    'bam.phases.list': 'AAAAA',
    'bam.member_projects.list': 'AADDD',
    'bam.org_member_project.get': 'AADDD',
  };
  for (const [id, expected] of Object.entries(CASES)) {
    it(`${id} -> ${expected} for detached users`, () => {
      expect(ROLES.map((r) => detachedStatus(r, id)).join('')).toBe(expected);
    });
  }
});

describe('enforcement on: 0421 changes only the groups and ids it names', () => {
  // The database as 0421 finds it: every migration before it has run, and an
  // operator has since denied two of 0421's ids to the built-in Admin group.
  // Detached Member, Viewer and Admin users hold snapshot rows for every id
  // 0421 changes; the detached Member also holds one operator override.
  const OPERATOR_ADMIN_DENIES = ['bolt.execution.list', 'bench.report.create'];
  const OVERRIDE_ID = 'bearing.update.period';
  let changes: Map<string, boolean>;
  let pre: SimDb;
  let post: SimDb;

  const copy = (db: SimDb): SimDb => ({
    pgd: new Map(db.pgd),
    baseline: new Map(db.baseline),
    account: db.account.map((r) => ({ ...r })),
  });
  const row = (db: SimDb, user: string, id: string) =>
    db.account.find((r) => r.user === user && r.permission_id === id)!;

  beforeAll(async () => {
    const model = await loadModel();
    const sqlText = await readMigration(LATE_GRANTS);
    changes = groupDefaultChanges(sqlText, model.splitSql);
    const preState = model.replayMigrations(repoRoot, { exclude: [LATE_GRANTS] }).state;

    const pgd = new Map<string, boolean>();
    for (const role of ROLES) {
      for (const [id, granted] of preState.defaults[role]) pgd.set(`${groupIds[role]}:${id}`, granted);
    }
    const baseline = new Map(pgd);
    for (const id of OPERATOR_ADMIN_DENIES) pgd.set(`${groupIds.admin}:${id}`, false);

    const ids = [...new Set([...changes.keys()].map((k) => k.slice(37)))].sort();
    const account: SimRow[] = [];
    for (const role of ['member', 'viewer', 'admin'] as const) {
      for (const id of ids) {
        if (role === 'member' && id === OVERRIDE_ID) continue;
        account.push({
          user: `detached-${role}`,
          group: groupIds[role],
          permission_id: id,
          granted: preState.defaults[role].get(id) ?? false,
          is_snapshot: true,
          detached: true,
        });
      }
    }
    account.push({
      user: 'detached-member',
      group: groupIds.member,
      permission_id: OVERRIDE_ID,
      granted: true,
      is_snapshot: false,
      detached: true,
    });

    pre = { pgd, baseline, account };
    post = copy(pre);
    applyGrantStatements(sqlText, post, model.splitSql);
  });

  it('0421 changes Member and Viewer defaults only', () => {
    const groups = new Set([...changes.keys()].map((k) => k.slice(0, 36)));
    expect([...groups].sort()).toEqual([groupIds.member, groupIds.viewer].sort());
    expect([...changes.values()].every((v) => v === false)).toBe(true);
    expect(changes.has(`${groupIds.member}:bench.report.create`)).toBe(true);
    expect(changes.has(`${groupIds.viewer}:bolt.execution.list`)).toBe(true);
  });

  it("a detached Member's and Viewer's snapshot rows take the new default", () => {
    let flipped = 0;
    for (const [key, value] of changes) {
      const role = key.startsWith(groupIds.member) ? 'member' : 'viewer';
      const id = key.slice(37);
      const before = row(pre, `detached-${role}`, id);
      if (!before.is_snapshot) continue;
      if (before.granted !== value) flipped++;
      expect(row(post, `detached-${role}`, id).granted, `${role} ${id}`).toBe(value);
    }
    expect(flipped).toBeGreaterThan(0);
  });

  it("a detached Admin's snapshot rows for the same ids are untouched", () => {
    for (const r of pre.account.filter((x) => x.user === 'detached-admin')) {
      expect(row(post, 'detached-admin', r.permission_id).granted, r.permission_id).toBe(r.granted);
    }
    for (const id of OPERATOR_ADMIN_DENIES) expect(row(post, 'detached-admin', id).granted).toBe(true);
  });

  it('an operator override (is_snapshot = false) is untouched', () => {
    expect(row(post, 'detached-member', OVERRIDE_ID).granted).toBe(true);
  });

  it('the factory-defaults baseline follows the new defaults', () => {
    for (const [key, value] of changes) {
      expect(pre.baseline.get(key), key).toBeDefined();
      expect(post.baseline.get(key), key).toBe(value);
    }
    for (const id of OPERATOR_ADMIN_DENIES) expect(post.baseline.get(`${groupIds.admin}:${id}`)).toBe(true);
  });

  it('the resolver gives the detached users the expected decisions', () => {
    const decide = (role: 'member' | 'viewer' | 'admin', id: string) => {
      const ctx = contextFor(role, {
        memberships: [{ group_id: groupIds[role], scope_type: 'org', scope_id: ORG_ID, detached_at: '2026-01-01T00:00:00.000Z' }],
        account_overrides: post.account
          .filter((r) => r.user === `detached-${role}`)
          .map((r) => ({
            scope_type: 'org' as const,
            scope_id: ORG_ID,
            permission_id: r.permission_id,
            granted: r.granted,
            is_snapshot: r.is_snapshot,
          })),
      });
      return resolve(ctx, id, { org_id: ORG_ID, project_id: null }).decision;
    };
    expect(decide('admin', 'bolt.execution.list')).toBe('allow');
    expect(decide('admin', 'bench.report.create')).toBe('allow');
    expect(decide('member', 'bench.report.create')).toBe('deny');
    expect(decide('member', OVERRIDE_ID)).toBe('allow');
    expect(decide('viewer', 'bolt.execution.list')).toBe('deny');
    expect(decide('member', 'bolt.execution.list')).toBe('allow');
  });
});

describe('enforcement on: 0428 changes only the group and ids it names', () => {
  // The database as 0428 finds it: every migration before it has run, and an
  // operator has since denied one of 0428's ids to the built-in Admin group.
  // Detached Member and Admin users hold snapshot rows for both ids; the
  // detached Member's row for the tool id is an operator override.
  const IDS = ['bench.materialized_view_refresh.create', 'bench.materialized_view.refresh'];
  const OVERRIDE_ID = 'bench.materialized_view.refresh';
  let changes: Map<string, boolean>;
  let pre: SimDb;
  let post: SimDb;
  const row = (db: SimDb, user: string, id: string) =>
    db.account.find((r) => r.user === user && r.permission_id === id)!;

  beforeAll(async () => {
    const model = await loadModel();
    const sqlText = await readMigration(MV_REFRESH_GRANTS);
    changes = groupDefaultChanges(sqlText, model.splitSql);
    const preState = model.replayMigrations(repoRoot, { exclude: [MV_REFRESH_GRANTS] }).state;
    const pgd = new Map<string, boolean>();
    for (const role of ROLES) {
      for (const [id, granted] of preState.defaults[role]) pgd.set(`${groupIds[role]}:${id}`, granted);
    }
    const baseline = new Map(pgd);
    pgd.set(`${groupIds.admin}:${IDS[0]}`, false);
    const account: SimRow[] = [];
    for (const role of ['member', 'admin'] as const) {
      for (const id of IDS) {
        const override = role === 'member' && id === OVERRIDE_ID;
        account.push({
          user: `detached-${role}`,
          group: groupIds[role],
          permission_id: id,
          granted: override ? true : (preState.defaults[role].get(id) ?? false),
          is_snapshot: !override,
          detached: true,
        });
      }
    }
    pre = { pgd, baseline, account };
    post = { pgd: new Map(pgd), baseline: new Map(baseline), account: account.map((r) => ({ ...r })) };
    applyGrantStatements(sqlText, post, model.splitSql);
  });

  it('0428 denies the Member group the two refresh ids and changes nothing else', () => {
    expect([...changes.entries()].sort()).toEqual(IDS.map((id) => [`${groupIds.member}:${id}`, false]).sort());
    for (const id of IDS) expect(pre.pgd.get(`${groupIds.member}:${id}`), id).toBe(true);
  });

  it("a detached Member's snapshot row takes the new default; an operator override does not", () => {
    expect(row(pre, 'detached-member', IDS[0]!).granted).toBe(true);
    expect(row(post, 'detached-member', IDS[0]!).granted).toBe(false);
    expect(row(post, 'detached-member', OVERRIDE_ID).granted).toBe(true);
  });

  it("a detached Admin's rows and the operator's Admin default are untouched", () => {
    for (const id of IDS) expect(row(post, 'detached-admin', id).granted, id).toBe(row(pre, 'detached-admin', id).granted);
    expect(post.pgd.get(`${groupIds.admin}:${IDS[0]}`)).toBe(false);
  });

  it('the factory-defaults baseline follows the new defaults', () => {
    for (const id of IDS) {
      expect(pre.baseline.get(`${groupIds.member}:${id}`), id).toBe(true);
      expect(post.baseline.get(`${groupIds.member}:${id}`), id).toBe(false);
      expect(post.baseline.get(`${groupIds.admin}:${id}`), id).toBe(true);
    }
  });
});

describe('enforcement on: 0423 changes only the groups and ids it names', () => {
  // The database as 0423 finds it: every migration before it has run, and an
  // operator has since denied two of 0423's ids to the built-in Admin group
  // and one Viewer-only id to the built-in Member group. Detached Admin,
  // Member, Viewer and Guest users hold snapshot rows for every id 0423
  // changes; the detached Viewer also holds one operator override.
  const OPERATOR_ADMIN_DENIES = ['bam.report.burndown', 'bam.epics.list'];
  const OPERATOR_MEMBER_DENY = 'bearing.self.periods';
  const OVERRIDE_ID = 'bearing.self.goals';
  const DETACHED = ['admin', 'member', 'viewer', 'guest'] as const;
  let changes: Map<string, boolean>;
  let pre: SimDb;
  let post: SimDb;

  const copy = (db: SimDb): SimDb => ({
    pgd: new Map(db.pgd),
    baseline: new Map(db.baseline),
    account: db.account.map((r) => ({ ...r })),
  });
  const row = (db: SimDb, user: string, id: string) =>
    db.account.find((r) => r.user === user && r.permission_id === id)!;

  beforeAll(async () => {
    const model = await loadModel();
    const sqlText = await readMigration(MCP_TOOL_GRANTS);
    changes = groupDefaultChanges(sqlText, model.splitSql);
    const preState = model.replayMigrations(repoRoot, { before: MCP_TOOL_GRANTS }).state;

    const pgd = new Map<string, boolean>();
    for (const role of ROLES) {
      for (const [id, granted] of preState.defaults[role]) pgd.set(`${groupIds[role]}:${id}`, granted);
    }
    const baseline = new Map(pgd);
    for (const id of OPERATOR_ADMIN_DENIES) pgd.set(`${groupIds.admin}:${id}`, false);
    pgd.set(`${groupIds.member}:${OPERATOR_MEMBER_DENY}`, false);

    const ids = [...new Set([...changes.keys()].map((k) => k.slice(37)))].sort();
    const account: SimRow[] = [];
    for (const role of DETACHED) {
      for (const id of ids) {
        if (role === 'viewer' && id === OVERRIDE_ID) continue;
        account.push({
          user: `detached-${role}`,
          group: groupIds[role],
          permission_id: id,
          granted: preState.defaults[role].get(id) ?? false,
          is_snapshot: true,
          detached: true,
        });
      }
    }
    account.push({
      user: 'detached-viewer',
      group: groupIds.viewer,
      permission_id: OVERRIDE_ID,
      granted: false,
      is_snapshot: false,
      detached: true,
    });

    pre = { pgd, baseline, account };
    post = copy(pre);
    applyGrantStatements(sqlText, post, model.splitSql);
  });

  it('0423 changes Viewer, Member and Guest defaults only, and denies only ids whose routes refuse the role', () => {
    const groups = new Set([...changes.keys()].map((k) => k.slice(0, 36)));
    expect([...groups].sort()).toEqual([groupIds.member, groupIds.viewer, groupIds.guest].sort());
    const denies = [...changes].filter(([, v]) => v === false).map(([k]) => k);
    expect(denies.sort()).toEqual(
      [
        ...[
          'bam.comment.create',
          'bam.comment.delete',
          'bam.comment.update',
          'bam.guest.list',
          'bam.org_member.get',
          'bam.org_member_project.get',
          'bam.task_comment.create',
          'bay.version_annotation.create',
          'beacon.save.query',
          'blast.segment.evaluate',
          'blast.template.preview',
        ].map((id) => `${groupIds.viewer}:${id}`),
        `${groupIds.member}:bam.guest.list`,
      ].sort(),
    );
    expect(changes.has(`${groupIds.viewer}:shared.dedupe.list_pending`)).toBe(false);
    expect(changes.has(`${groupIds.viewer}:bearing.self.periods`)).toBe(true);
    expect(changes.has(`${groupIds.member}:platform.org.list_members`)).toBe(true);
    expect(changes.has(`${groupIds.guest}:bam.phases.list`)).toBe(true);
    // Members: list_members widened, the guest list (requireOrgAdmin) tightened.
    expect([...changes.keys()].filter((k) => k.startsWith(groupIds.member)).sort()).toEqual([
      `${groupIds.member}:bam.guest.list`,
      `${groupIds.member}:platform.org.list_members`,
    ]);
    // Guests keep task comments.
    expect([...changes.keys()].some((k) => k.startsWith(groupIds.guest) && k.includes('comment'))).toBe(false);
  });

  it('0423 widens no write and no tool whose route refuses the role', () => {
    const ids = [...new Set([...changes].filter(([, v]) => v === true).map(([k]) => k.slice(37)))];
    for (const id of ids) {
      const meta = PERMISSIONS_BY_ID.get(id);
      expect(meta, id).toBeDefined();
      expect(meta!.is_destructive, id).toBe(false);
      expect(['create', 'update', 'delete'].includes(meta!.verb), id).toBe(false);
    }
    expect(ids).not.toContain('bam.member_projects.list');
  });

  it("a detached Viewer's, Member's and Guest's snapshot rows take the new default", () => {
    let flipped = 0;
    for (const [key, value] of changes) {
      const role = (['viewer', 'member', 'guest'] as const).find((r) => key.startsWith(groupIds[r]))!;
      const id = key.slice(37);
      const before = row(pre, `detached-${role}`, id);
      if (!before.is_snapshot) continue;
      if (before.granted !== value) flipped++;
      expect(row(post, `detached-${role}`, id).granted, `${role} ${id}`).toBe(value);
    }
    expect(flipped).toBeGreaterThan(20);
  });

  it("a detached Admin's snapshot rows for the same ids are untouched", () => {
    for (const r of pre.account.filter((x) => x.user === 'detached-admin')) {
      expect(row(post, 'detached-admin', r.permission_id).granted, r.permission_id).toBe(r.granted);
    }
    for (const id of OPERATOR_ADMIN_DENIES) expect(row(post, 'detached-admin', id).granted).toBe(true);
  });

  it("a detached Member's rows for ids 0423 changes only for other groups are untouched", () => {
    const memberIds = new Set(
      [...changes.keys()].filter((k) => k.startsWith(groupIds.member)).map((k) => k.slice(37)),
    );
    for (const r of pre.account.filter((x) => x.user === 'detached-member' && !memberIds.has(x.permission_id))) {
      expect(row(post, 'detached-member', r.permission_id).granted, r.permission_id).toBe(r.granted);
    }
    // The operator denied this id to the Member group; the snapshot keeps what it held.
    expect(row(post, 'detached-member', OPERATOR_MEMBER_DENY).granted).toBe(true);
  });

  it('an operator override (is_snapshot = false) is untouched', () => {
    expect(row(post, 'detached-viewer', OVERRIDE_ID).granted).toBe(false);
  });

  it('the factory-defaults baseline follows the new defaults', () => {
    for (const [key, value] of changes) {
      expect(pre.baseline.get(key), key).toBeDefined();
      expect(post.baseline.get(key), key).toBe(value);
    }
    for (const id of OPERATOR_ADMIN_DENIES) expect(post.baseline.get(`${groupIds.admin}:${id}`)).toBe(true);
  });

  it('the resolver gives the detached users the expected decisions', () => {
    const decide = (role: (typeof DETACHED)[number], id: string) => {
      const ctx = contextFor(role, {
        memberships: [{ group_id: groupIds[role], scope_type: 'org', scope_id: ORG_ID, detached_at: '2026-01-01T00:00:00.000Z' }],
        account_overrides: post.account
          .filter((r) => r.user === `detached-${role}`)
          .map((r) => ({
            scope_type: 'org' as const,
            scope_id: ORG_ID,
            permission_id: r.permission_id,
            granted: r.granted,
            is_snapshot: r.is_snapshot,
          })),
      });
      return resolve(ctx, id, { org_id: ORG_ID, project_id: null }).decision;
    };
    expect(decide('viewer', 'bearing.self.periods')).toBe('allow');
    expect(decide('viewer', 'bam.report.burndown')).toBe('allow');
    expect(decide('viewer', OVERRIDE_ID)).toBe('deny');
    expect(decide('member', 'platform.org.list_members')).toBe('allow');
    expect(decide('guest', 'bam.phases.list')).toBe('allow');
    expect(decide('guest', 'bearing.self.periods')).toBe('deny');
    expect(decide('admin', 'bam.report.burndown')).toBe('allow');
    expect(decide('viewer', 'bam.org_member_project.get')).toBe('deny');
    expect(decide('admin', 'bam.org_member_project.get')).toBe('allow');
    expect(decide('viewer', 'bam.task_comment.create')).toBe('deny');
    expect(decide('guest', 'bam.task_comment.create')).toBe('allow');
    expect(decide('member', 'bam.task_comment.create')).toBe('allow');
    expect(decide('member', 'bam.guest.list')).toBe('deny');
    expect(decide('admin', 'bam.guest.list')).toBe('allow');
  });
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
