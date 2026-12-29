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
  },
  bench: {
    'bench.dashboard.create': 'AAADD',
    'bench.dashboard.get': 'AAAAD',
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
  },
  board: {
    'board.board.create': 'AAADD',
    'board.board.get': 'AAAAD',
  },
  bolt: {
    'bolt.automation.create': 'AAADD',
    'bolt.automation.get': 'AAAAD',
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

describe('enforcement on: project scope without a project role', () => {
  it('a plain Member is refused project deletion with the project in scope', async () => {
    expect(await statusFor('bam.project.delete', { 'x-role': 'member', 'x-project': PROJECT_ID })).toBe(403);
  });

  it('org defaults still apply when the project has no membership row', async () => {
    expect(await statusFor('bam.phase.delete', { 'x-role': 'member', 'x-project': PROJECT_ID })).toBe(200);
    expect(await statusFor('bam.phase.delete', { 'x-role': 'viewer', 'x-project': PROJECT_ID })).toBe(403);
  });
});
