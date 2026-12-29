#!/usr/bin/env node
//
// Generator for infra/postgres/migrations/0411_permissions_seed_actions_delta_023.sql.
//
// Writes built-in group defaults (Owner / Admin / Member / Viewer / Guest)
// for every catalog permission that has none after the earlier migrations,
// plus a short list of deliberate role-model corrections to existing rows.
//
// Every id is classified by hand in CLASSES below. The script refuses to
// write the migration while any catalog id without defaults is left
// unclassified, so a new id cannot slip through with a guessed grant.
//
// Role model:
//   owner   everything except SuperUser-only and platform-level ids
//   admin   everything Owner has, except owner-only ids
//           (ownership transfer); includes org settings and org SMTP
//   member  create / read / update / delete their own items and normal
//           collaboration in every app; no org administration
//   viewer  reads, plus comments, reactions and personal read-state
//           (marking things read or seen)
//   guest   reads of what they were invited to, plus task comments and
//           personal self-care; nothing in the satellite apps
//
// Usage: node scripts/build-permission-grants-delta.mjs [--check]
//   --check  exit 1 when the committed migration differs from the output

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUP_IDS, ROLES, loadDeltaInput, replayMigrations } from './lib/permission-grants-model.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DELTA_FILE = '0411_permissions_seed_actions_delta_023.sql';
const OUT = join(ROOT, 'infra', 'postgres', 'migrations', DELTA_FILE);

// Which roles each class grants.
const CLASS_ROLES = {
  none: [],
  owner: ['owner'],
  admin: ['owner', 'admin'],
  member: ['owner', 'admin', 'member'],
  viewer: ['owner', 'admin', 'member', 'viewer'],
  guest: ['owner', 'admin', 'member', 'viewer', 'guest'],
};

// ─────────────────────────────────────────────────────────────────────
// Classification of every catalog id that had no built-in defaults.
// Ids flagged requires_superuser are classified `none` automatically.
// ─────────────────────────────────────────────────────────────────────

export const CLASSES = {
  // SuperUser surfaces and internal service-to-service routes. The routes
  // are gated by the SuperUser check or the internal secret, not by role.
  none: [
    'bam.user.delete',
    'bam.system_setting_password_policy_preview.create',
    'bam.system_setting_smtp_test.create',
    'bam.system_error_record.create',
    'banter.feed_weight_platform.update',
    'banter.internal_dm.create',
  ],

  // Owner only. Each id is also listed in OWNER_ONLY_DELIBERATE
  // (scripts/lib/permission-grants-model.mjs) with its reason.
  owner: [
    'blip.app.delete',
  ],

  // Personal self-care and task content a guest was invited to.
  guest: [
    'bam.auth_me_avatar.create',
    'bam.system_error_record_browser.create',
    'bam.comment_revision.get',
    'bam.epic.get',
    'bam.epic_task.get',
    'bam.epic_tasks.list',
    'bam.priority.list',
    'bam.task_parent.get',
    'bam.task_parents.list',
    'bam.task_subtask.get',
    'bam.task_subtasks.list',
  ],

  // Org administration.
  admin: [
    'bam.auth_service_account.rotate',
    'bam.member.invite',
    'bam.member_activity.get',
    'bam.member_from_org.remove',
    'bam.member_projects.list',
    'bam.member_role.update',
    'bam.member_to_projects.add',
    'bam.org_member_delete_account.create',
    'bam.org_member_deletion_eligibility.get',
    'bam.org_member_reset_ftue.create',
    'bam.org_member_send_password_reset.create',
    'bam.org_smtp_setting.delete',
    'bam.org_smtp_setting.list',
    'bam.org_smtp_setting.update',
    'bam.org_smtp_setting_test.create',
    'bam.password_reset_link.send',
    'bam.priority.create',
    'bam.priority.delete',
    'bam.priority.update',
    'bam.priority_reorder.create',
    'bam.reset_password.admin',
    'banter.channel_bulk.create',
    'banter.channel_bulk_add_member.create',
    'banter.feed_weight_org.update',
    'banter.feed_weight_preview.create',
    'banter.weights_set_org.feed',
    'bill.expense_reimburse.create',
    // Voiding a finalized invoice (MCP bill_void_invoice) is an org-wide
    // financial action, like finalize and send.
    'bill.invoice.void',
    'bill.settings.get',
    'bill.settings.update',
    'blip.app.create',
    'blip.app.update',
    'blip.collection.toggle',
    'blip.entry.purge',
    'blip.field.index',
    'blip.field.metric',
    'blip.key.create',
    'blip.key.list',
    'blip.key.revoke',
    'blip.key.suspend',
    'blip.key.update',
    'blip.ratelimit.manage',
    'blip.retention.manage',
    'blip.transform.manage',
    'blip.watch.create',
    'blip.watch.update',
    'blip.watch.delete',
    'blip.watch.enable',
  ],

  // Reads, comments, reactions and personal read-state.
  viewer: [
    'bam.people.list',
    'bam.project_calling_setting.get',
    'bam.project_calling_setting_effective.get',
    'banter.bookmarks.list',
    'banter.call_participants.list',
    'banter.channel_members.list',
    'banter.channel_presence.list',
    'banter.channels.search',
    'banter.dms.list',
    'banter.feed.get',
    'banter.feed.list',
    'banter.feed_subscription.list',
    'banter.feed_weight.list',
    'banter.group_members.list',
    'banter.pins.list',
    'banter.presence.get',
    'banter.reactions.list',
    'banter.scheduled_messages.list',
    'banter.explain.feed',
    'banter.query.feed',
    'banter.subscription_list.feed',
    'banter.weights_get.feed',
    'banter.read.mark',
    'banter.feed_seen.create',
    'banter.mark_seen.feed',
    'banter.feed_dismiss.create',
    'banter.dismiss.feed',
    // Personal per-channel mute and notification level (PATCH
    // /channels/:id/me) and bulk presence for member lists.
    'banter.channel_me.update',
    'banter.user_presence.list',
    'bay.asset.get',
    'bay.asset.list',
    'bay.asset_version.get',
    'bay.review_link.list',
    'bay.version.get',
    'bay.version_annotation.get',
    'bay.version_decision.get',
    'bay.version_annotation.create',
    'beacon.list.attachments',
    'beacon.list.comments',
    'beacon.list.links',
    'beacon.self.stats',
    'beacon.add.comment',
    'beacon.edit.comment',
    'beacon.delete.comment',
    'bearing.get.kr',
    'bearing.history.goal',
    'bearing.history.kr',
    'bearing.links.kr',
    'bearing.list.kr',
    'bearing.period_report.get',
    'bearing.updates.goal',
    'bearing.watchers.goal',
    'bench.materialized_views.list',
    'bench.saved_queries.list',
    'bill.invoice_jobs.get',
    'bill.outstanding.get',
    'bill.rates.list',
    'bill.recurring_invoices.list',
    'bin.asset.get',
    'bin.asset.list',
    'bin.asset_download.get',
    'bin.asset_raw.get',
    'bin.asset_version.get',
    'bin.data.get',
    'bin.data_comment.get',
    'bin.folder.get',
    'bin.folder.list',
    'bin.tag.list',
    'bin.version.get',
    'bin.data_comment.create',
    'blank.embed_code.get',
    'blank.submission_file.get',
    'blast.campaign_device_analytics.get',
    'blast.campaign_recipients.list',
    'blast.campaigns.list',
    'blast.engagement_trend.get',
    'blast.template.preview',
    'blast.segment.evaluate',
    'blip.app.read',
    'blip.entry.read',
    'blip.timelapse.read',
    'blip.view.read',
    'blip.watch.read',
    'board.chat.read',
    'board.collaborators.list',
    'board.links.list',
    'board.recent.list',
    'board.starred.list',
    'board.templates.list',
    'board.versions.list',
    'board.self.stats',
    'board.integrity.check',
    'board.stats.org',
    'bolt.executions.list',
    'bolt.templates.list',
    'bolt.versions.list',
    'bolt.self.stats',
    'bond.activities.list',
    'bond.companies.search',
    'bond.company_contacts.list',
    'bond.company_deals.list',
    'bond.conversion_rates.get',
    'bond.custom_field.get',
    'bond.custom_fields.list',
    'bond.deal_activities.list',
    'bond.deal_contacts.list',
    'bond.deal_velocity.get',
    'bond.import_mappings.list',
    'bond.pipelines.list',
    'bond.scoring_rules.list',
    'bond.stages.list',
    'bond.user_setting.list',
    'bond.user_settings.get',
    'bond.win_loss.get',
    'book.booking_page.get',
    'book.booking_pages.list',
    'book.calendars.list',
    'book.connections.list',
    'book.working_hours.get',
    'brief.diff.version',
    'brief.html.export',
    'brief.markdown.export',
    'brief.list.collaborators',
    'brief.list.embeds',
    'brief.list.folders',
    'brief.list.links',
    'brief.list.templates',
    'brief.search.semantic',
    'brief.self.recent',
    'brief.self.starred',
    'brief.self.stats',
    'brief.edit.comment',
    'brief.delete.comment',
    'brief.react.comment',
    'brief.unreact.comment',
  ],

  // Normal writes on a member's own items and shared work.
  member: [
    'bam.csv.import',
    'bam.epic.create',
    'bam.project_calling_setting.update',
    'bam.project_import_csv_preview.create',
    'bam.task_parent.add',
    'bam.task_parent.create',
    'bam.task_parent.delete',
    'bam.task_parent.remove',
    'banter.bookmark_by_message.delete',
    'banter.channel.follow',
    'banter.feed_subscription.delete',
    'banter.feed_subscription.update',
    'banter.scheduled_message.cancel',
    'banter.subscription_set.feed',
    'bay.annotation_resolve.create',
    'bay.asset.archive',
    'bay.asset.create',
    'bay.asset_version.create',
    'bay.review_link.create',
    'bay.review_link.delete',
    'bay.review_resolve.create',
    'bay.version_decision.update',
    'beacon.delete.attachment',
    'bearing.activate.period',
    'bearing.complete.period',
    'bearing.create.period',
    'bearing.delete.goal',
    'bearing.delete.kr',
    'bearing.delete.period',
    'bearing.status_override.goal',
    'bearing.unlink.kr',
    'bearing.unwatch.goal',
    'bearing.update.period',
    'bearing.watch.goal',
    'bench.materialized_view.refresh',
    'bench.scheduled_report.create',
    'bench.scheduled_report.delete',
    'bench.scheduled_report.update',
    'bench.widget.add',
    'bench.widget.refresh',
    'bill.line_item.delete',
    'bill.line_item.update',
    'bill.recurring_invoice_generate_now.create',
    'bill.recurring_invoice_now.generate',
    'bill.recurring_invoice_pause.create',
    'bill.recurring_invoice_resume.create',
    'bin.asset.archive',
    'bin.asset.create',
    'bin.asset.delete',
    'bin.asset.update',
    'bin.asset_upload.create',
    'bin.asset_version.create',
    'bin.data_array.create',
    'bin.data_comment_resolve.create',
    'bin.data_row.create',
    'bin.data_row.update',
    'bin.data_session.create',
    'bin.data_tree.update',
    'bin.folder.create',
    'bin.folder.delete',
    'bin.folder.update',
    'bin.version_complete.create',
    'blank.field.add',
    'blank.fields.reorder',
    'blank.form_upload.create',
    'blast.campaign.pause',
    'blast.segment_count.recalculate',
    'blip.entry.export',
    'blip.timelapse.create',
    'blip.view.create',
    'blip.view.update',
    'blip.view.delete',
    'blip.watch.test',
    'board.chat.post',
    'board.collaborator.add',
    'board.collaborator.remove',
    'board.integrity.remediate',
    'board.permanent.delete',
    'board.self.duplicate',
    'board.self.restore',
    'board.template.instantiate',
    'board.toggle.star',
    'board.version.create',
    'board.version.restore',
    'bolt.execution.retry',
    'bolt.self.duplicate',
    'bolt.self.explain',
    'bolt.self.generate',
    'bolt.self.patch',
    'bolt.template.instantiate',
    'bolt.version.restore',
    'bond.custom_field.create',
    'bond.custom_field.update',
    'bond.custom_field.delete',
    'bond.deal_contact.add',
    'bond.deal_contact.remove',
    'bond.stage.create',
    'bond.stage.update',
    'bond.stage.delete',
    'bond.stages.reorder',
    'bond.user_setting.update',
    'bond.user_settings.update',
    'book.connection.create',
    'book.connection.sync',
    'book.connection_ic.create',
    'book.working_hours.set',
    'brief.add.collaborator',
    'brief.beacon.link',
    'brief.create.folder',
    'brief.create.template',
    'brief.create.version',
    'brief.delete.embed',
    'brief.delete.folder',
    'brief.delete.template',
    'brief.remove.collaborator',
    'brief.remove.link',
    'brief.self.star',
    'brief.update.collaborator',
    'brief.update.folder',
    'brief.update.template',
  ],
};

// ─────────────────────────────────────────────────────────────────────
// Corrections to rows that already exist. Each entry is one role, the ids
// it changes and the new value (granted defaults to true). Applied with
// ON CONFLICT ... DO UPDATE.
// ─────────────────────────────────────────────────────────────────────

export const CORRECTIONS = [
  {
    role: 'admin',
    why: 'Admins manage org settings (PATCH /org) and org SMTP.',
    ids: ['bam.org.update'],
  },
  {
    role: 'member',
    granted: false,
    why: 'Voiding a finalized invoice and deleting a recorded payment are org-wide financial actions, like finalizing and sending an invoice, which members do not hold (0156 granted these two by mistake).',
    ids: ['bill.invoice_void.create', 'bill.payment.delete'],
  },
  {
    role: 'member',
    why: 'Members delete phases, labels, epics, custom fields and their own saved views in projects they belong to (the routes check project membership and view ownership).',
    ids: ['bam.phase.delete', 'bam.label.delete', 'bam.custom_field.delete', 'bam.epic.delete', 'bam.view.delete'],
  },
  {
    role: 'member',
    why: 'Members import into projects they belong to (every import route runs requireProjectAccess).',
    ids: [
      'bam.import.csv',
      'bam.import.github_issues',
      'bam.project_import_csv.create',
      'bam.project_import_github.create',
      'bam.project_import_jira.create',
      'bam.project_import_trello.create',
    ],
  },
  {
    role: 'member',
    why: 'Members manage the webhooks of projects they belong to (requireProjectAccess / requireProjectAccessForEntity). The Slack and GitHub integrations stay with org admins and project admins: those routes run requireProjectAdmin, and project admins reach them through the project-admin resolver path.',
    ids: [
      'bam.project_webhook.create',
      'bam.project_webhook.get',
      'bam.webhook.update',
      'bam.webhook.delete',
    ],
  },
  {
    role: 'member',
    why: 'Bolt AI assist resolves the org LLM provider on behalf of the member.',
    ids: ['bam.llm_provider_resolve.list'],
  },
  {
    role: 'member',
    why: 'GET /launchpad/apps serves the app switcher to every signed-in user.',
    ids: ['bam.launchpad_app.list'],
  },
  {
    role: 'viewer',
    why: 'GET /launchpad/apps serves the app switcher to every signed-in user.',
    ids: ['bam.launchpad_app.list'],
  },
  {
    role: 'viewer',
    why: 'Viewers comment and react, and edit or delete their own comments (the routes check authorship).',
    ids: [
      'bam.task_comment.create',
      'bam.comment.create',
      'bam.comment.update',
      'bam.comment.delete',
      'bam.comment_reaction.create',
      'banter.message_reaction.create',
      'banter.self.react',
      'beacon.beacon_comment.create',
      'beacon.beacon_comment.update',
      'beacon.beacon_comment.delete',
      'brief.add.comment',
      'brief.document_comment.create',
      'brief.comment.update',
      'brief.comment.delete',
      'brief.comment_reaction.create',
      'brief.comment_reaction.delete',
    ],
  },
  {
    role: 'viewer',
    why: 'Viewers keep their own read-state: marking channels and notifications read.',
    ids: [
      'banter.channel_mark_read.create',
      'bam.me_notification_mark_read.create',
      'bam.me_notification_mark_all_read.create',
      'bam.me_notification_read.create',
    ],
  },
  {
    role: 'viewer',
    why: 'Read-only lookups whose catalog verb is not a read verb.',
    ids: [
      'platform.user.get_profile',
      'beacon.get.policy',
      'beacon.get.version',
      'beacon.list.tags',
      'beacon.search.create',
      'beacon.search_context.create',
      'bearing.get.goal',
      'bearing.get.period',
      'brief.get.version',
      'brief.list.comment',
      'bolt.events.recent',
    ],
  },
  {
    role: 'guest',
    why: 'Guests comment on tasks they were invited to and edit or delete their own comments; they read and clear their notifications.',
    ids: [
      'bam.task_comment.create',
      'bam.comment.update',
      'bam.comment.delete',
      'bam.me_notification.list',
      'bam.me_notification_mark_read.create',
      'bam.me_notification_mark_all_read.create',
      'bam.me_notification_read.create',
    ],
  },
  {
    role: 'guest',
    why: 'Guests read the projects they were invited to through the REST routes (each route checks project membership).',
    ids: [
      'bam.project.list',
      'bam.project_board.get',
      'bam.project_task.get',
      'bam.project_member.get',
      'bam.project_label.get',
      'bam.project_state.get',
      'bam.project_sprint.get',
      'bam.project_custom_field.get',
      'bam.project_view.get',
      'bam.sprint.get',
      'bam.task_by_ref.get',
      'bam.task_comment.get',
      'bam.task_activity.get',
      'bam.task_attachment.get',
    ],
  },
];

// ─────────────────────────────────────────────────────────────────────

/**
 * Rows for every id this migration fills. `present` is the catalog as the
 * earlier migrations leave it; `catalog` supplies the attributes.
 */
export function buildFillRows(catalog, present, missingIds) {
  const classOf = new Map();
  const problems = [];
  for (const [cls, ids] of Object.entries(CLASSES)) {
    for (const id of ids) {
      if (classOf.has(id)) problems.push(`${id} is classified twice (${classOf.get(id)} and ${cls})`);
      classOf.set(id, cls);
      if (!present.has(id)) problems.push(`${id} is classified but not in the catalog`);
    }
  }
  const rows = [];
  const ids = [...missingIds].sort();
  for (const id of ids) {
    const p = catalog.get(id);
    let cls = classOf.get(id);
    if (p?.requires_superuser) cls = 'none';
    if (!cls) {
      problems.push(`${id} has no built-in defaults and is not classified in CLASSES`);
      continue;
    }
    for (const role of ROLES) rows.push({ role, id, granted: CLASS_ROLES[cls].includes(role) });
  }
  for (const id of classOf.keys()) {
    if (present.has(id) && !missingIds.has(id) && !catalog.get(id)?.requires_superuser) {
      problems.push(`${id} is classified in CLASSES but already has defaults (use CORRECTIONS)`);
    }
  }
  return { rows, problems };
}

function tupleLines(rows) {
  const width = Math.max(...rows.map((r) => r.id.length));
  return rows
    .map((r) => `    ('${GROUP_IDS[r.role]}'::uuid, '${r.id}',${' '.repeat(width - r.id.length + 1)}${r.granted})`)
    .join(',\n');
}

function guardedInsert(rows, conflict) {
  return [
    'INSERT INTO permission_group_defaults (group_id, permission_id, granted)',
    'SELECT v.group_id, v.permission_id, v.granted',
    '  FROM (VALUES',
    tupleLines(rows),
    '  ) AS v(group_id, permission_id, granted)',
    ' WHERE EXISTS (SELECT 1 FROM permissions p WHERE p.id = v.permission_id)',
    conflict === 'update'
      ? 'ON CONFLICT (group_id, permission_id) DO UPDATE SET granted = EXCLUDED.granted;'
      : 'ON CONFLICT (group_id, permission_id) DO NOTHING;',
  ].join('\n');
}

export function renderMigration(root = ROOT) {
  // The state this migration starts from: the frozen list of migrations it
  // was generated from (scripts/permission-grants-delta-input.json). A
  // migration merged later, whatever its number, does not change the input.
  const frozen = loadDeltaInput(root);
  if (!frozen) return { problems: ['scripts/permission-grants-delta-input.json is missing'] };
  const inputProblems = [];
  if (frozen.delta !== DELTA_FILE) inputProblems.push(`delta input names ${frozen.delta}, expected ${DELTA_FILE}`);
  for (const f of frozen.input) if (f >= DELTA_FILE) inputProblems.push(`frozen input ${f} does not sort before ${DELTA_FILE}`);
  const replay = replayMigrations(root, { only: frozen.input });
  for (const p of replay.problems) inputProblems.push(`${p.file}: ${p.kind}: ${p.detail}`);
  if (inputProblems.length) return { problems: inputProblems };
  const { state, catalog } = replay;
  const missing = new Set([...state.present].filter((id) => ROLES.some((r) => !state.defaults[r].has(id))));
  const { rows, problems } = buildFillRows(catalog, state.present, missing);
  for (const c of CORRECTIONS) {
    for (const id of c.ids) {
      if (!state.present.has(id)) problems.push(`correction id ${id} is not in the catalog`);
      else if (!state.defaults[c.role].has(id)) problems.push(`correction id ${id} has no existing ${c.role} row`);
    }
  }
  if (problems.length) return { problems };

  const roleOrder = (r) => ROLES.indexOf(r.role);
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const fill = [...rows].sort((a, b) => roleOrder(a) - roleOrder(b) || byId(a, b));
  const counts = Object.fromEntries(ROLES.map((r) => [r, rows.filter((x) => x.role === r && x.granted).length]));

  const parts = [];
  parts.push(`-- ${DELTA_FILE}`);
  parts.push('-- Why: Built-in group defaults for every catalog permission that had none.');
  parts.push('--   Catalog deltas after 0156 added permissions without Owner / Admin / Member /');
  parts.push('--   Viewer / Guest defaults, so with BBB_PERMISSIONS_ENFORCE=on those actions');
  parts.push('--   resolved to implicit_deny for everyone except SuperUsers. This fills them');
  parts.push('--   from a hand-classified role model and applies a short list of role-model');
  parts.push('--   corrections (admins manage org settings and SMTP, members manage project');
  parts.push('--   structure, imports and webhooks in projects they belong to, viewers');
  parts.push('--   comment and react, guests comment on tasks). Project Slack and GitHub');
  parts.push('--   integrations stay with org admins and project admins. Users detached from');
  parts.push('--   their group by a per-account override get snapshot rows for the same ids.');
  const revoked = CORRECTIONS.filter((c) => c.granted === false).flatMap((c) => c.ids.map((id) => `${c.role} ${id}`));
  parts.push('-- Client impact: additive grants, plus these revocations from the built-in');
  parts.push(`--   defaults: ${revoked.join(', ')}.`);
  parts.push('--   Rows for ids not in the catalog are skipped by the WHERE EXISTS guard.');
  parts.push('--   Re-running is safe (ON CONFLICT). Generated by');
  parts.push('--   scripts/build-permission-grants-delta.mjs; edit the classification there and');
  parts.push('--   regenerate rather than editing this file.');
  parts.push(`--   Fill grants: owner ${counts.owner}, admin ${counts.admin}, member ${counts.member}, viewer ${counts.viewer}, guest ${counts.guest}.`);
  parts.push('');
  parts.push('-- Defaults for permissions that had no built-in rows. DO NOTHING keeps any');
  parts.push('-- row an operator set by hand since.');
  parts.push(guardedInsert(fill, 'nothing'));
  for (const c of CORRECTIONS) {
    parts.push('');
    parts.push(`-- ${c.role}: ${c.why}`);
    parts.push(guardedInsert(c.ids.map((id) => ({ role: c.role, id, granted: c.granted ?? true })), 'update'));
  }

  // Detached memberships. A user who has ever had a per-account override
  // is detached from their group (0144 account_permissions_detach): the
  // resolver reads only their account_permissions rows at that scope, so
  // new group defaults never reach them. Give every detached membership of
  // a built-in group snapshot rows for the ids this migration fills or
  // corrects, and bring existing snapshot rows for corrected ids in line.
  // Operator overrides (is_snapshot = false) are left alone. is_snapshot =
  // true keeps the detach trigger from firing again.
  const builtinIn = ROLES.map((r) => `'${GROUP_IDS[r]}'`).join(',\n                        ');
  const correctedIds = [...new Set(CORRECTIONS.flatMap((c) => c.ids))].sort();
  const snapshotIds = [...new Set([...rows.map((r) => r.id), ...correctedIds])].sort();
  const idList = (ids) => ids.map((id) => `       '${id}'`).join(',\n');
  parts.push('');
  parts.push('-- Detached memberships (users with a per-account override) read only their');
  parts.push('-- account_permissions rows, so give them snapshot rows for every id above.');
  parts.push('-- ON CONFLICT DO NOTHING keeps operator overrides and existing snapshots.');
  parts.push('INSERT INTO account_permissions (user_id, scope_type, scope_id, permission_id, granted, is_snapshot, set_by, set_at, notes)');
  parts.push("SELECT agm.user_id, agm.scope_type, agm.scope_id, pgd.permission_id, pgd.granted, true, NULL, now(),");
  parts.push(`       'built-in default added by ${DELTA_FILE.replace(/\.sql$/, '')}'`);
  parts.push('  FROM account_group_memberships agm');
  parts.push('  JOIN permission_group_defaults pgd ON pgd.group_id = agm.group_id');
  parts.push(' WHERE agm.detached_at IS NOT NULL');
  parts.push(`   AND agm.group_id IN (${builtinIn})`);
  parts.push('   AND pgd.permission_id IN (');
  parts.push(idList(snapshotIds));
  parts.push('   )');
  parts.push('ON CONFLICT (user_id, scope_type, scope_id, permission_id) DO NOTHING;');
  parts.push('');
  parts.push('-- Existing snapshot rows (not operator overrides) for the corrected ids take');
  parts.push("-- the group's new default.");
  parts.push('UPDATE account_permissions ap');
  parts.push('   SET granted = pgd.granted');
  parts.push('  FROM account_group_memberships agm');
  parts.push('  JOIN permission_group_defaults pgd ON pgd.group_id = agm.group_id');
  parts.push(' WHERE ap.is_snapshot = true');
  parts.push('   AND agm.user_id = ap.user_id');
  parts.push('   AND agm.scope_type = ap.scope_type');
  parts.push('   AND agm.scope_id IS NOT DISTINCT FROM ap.scope_id');
  parts.push('   AND agm.detached_at IS NOT NULL');
  parts.push(`   AND agm.group_id IN (${builtinIn})`);
  parts.push('   AND pgd.permission_id = ap.permission_id');
  parts.push('   AND ap.granted IS DISTINCT FROM pgd.granted');
  parts.push('   AND ap.permission_id IN (');
  parts.push(idList(correctedIds));
  parts.push('   );');

  // Keep the factory-defaults snapshot (0161) in step, so "Reset to
  // defaults" in the permission editor restores these grants instead of
  // dropping them.
  const builtinList = ROLES.map((r) => `'${GROUP_IDS[r]}'`).join(',\n                        ');
  parts.push('');
  parts.push('-- Factory-defaults snapshot used by "Reset to defaults" in the permission');
  parts.push('-- editor: add the rows it lacks, then apply the same corrections.');
  parts.push('INSERT INTO permission_group_defaults_baseline (group_id, permission_id, granted)');
  parts.push('SELECT pgd.group_id, pgd.permission_id, pgd.granted');
  parts.push('  FROM permission_group_defaults pgd');
  parts.push(` WHERE pgd.group_id IN (${builtinList})`);
  parts.push('ON CONFLICT (group_id, permission_id) DO NOTHING;');
  const byRole = new Map();
  for (const c of CORRECTIONS) {
    const key = `${c.role}:${c.granted ?? true}`;
    if (!byRole.has(key)) byRole.set(key, []);
    byRole.get(key).push(...c.ids);
  }
  for (const [key, ids] of byRole) {
    const [role, granted] = key.split(':');
    parts.push('');
    parts.push('UPDATE permission_group_defaults_baseline');
    parts.push(`   SET granted = ${granted}`);
    parts.push(` WHERE group_id = '${GROUP_IDS[role]}'`);
    parts.push('   AND permission_id IN (');
    parts.push(ids.map((id) => `       '${id}'`).join(',\n'));
    parts.push('   );');
  }
  parts.push('');
  return { sql: parts.join('\n') };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { sql, problems } = renderMigration();
  if (problems) {
    console.error('Cannot build the grants delta:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  if (process.argv.includes('--check')) {
    const current = existsSync(OUT) ? readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
    if (current !== sql) {
      console.error(`${DELTA_FILE} is out of date. Run node scripts/build-permission-grants-delta.mjs`);
      process.exit(1);
    }
    console.log(`${DELTA_FILE} matches the generator.`);
  } else {
    writeFileSync(OUT, sql);
    console.log(`Wrote infra/postgres/migrations/${DELTA_FILE}`);
  }
}
