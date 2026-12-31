// Static model of the permission catalog and the built-in group defaults
// as they stand after every migration in infra/postgres/migrations/ has run.
//
// Used by:
//   - scripts/check-permission-grants.mjs   (CI guard)
//   - scripts/build-permission-grants-delta.mjs (generator for the
//     built-in defaults back-fill migration)
//   - packages/permissions resolver tests (role x action matrix built from
//     the real post-migration defaults)
//
// No database is needed. The model replays the migration files in filename
// order. Production applies pending files in the order they merge, which
// can differ; check-permission-grants guards the one place that matters
// (a catalog delta must ship its own built-in defaults).
//
//   * Catalog rows: every `INSERT INTO permissions` and
//     `DELETE FROM permissions` statement, in any migration.
//   * Built-in group defaults written by migrations that are already
//     applied everywhere (0146-0198) are reproduced by HISTORIC_EFFECTS
//     below. Those files are immutable (the migrate runner checksums their
//     bodies), so encoding their effect here cannot drift.
//   * Every other migration is parsed generically. Writes to
//     permission_group_defaults must use one of the recognized shapes
//     (see applyGenericStatement). Any other write is reported as
//     `unrecognized` so the check fails loudly instead of guessing.
//
// Catalog attributes (app, resource, verb, is_read, ...) come from
// docs/permissions-action-manifest.json, which check:permission-catalog
// keeps identical to the codegen output. A historic effect sees is_read as
// it stood when that migration ran: an id a later migration flipped with
// `UPDATE permissions SET is_read = ...` carries its earlier value
// (catalogAsOf).

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export const GROUP_IDS = Object.freeze({
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  member: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  guest: '55555555-5555-4555-8555-555555555555',
});

export const ROLES = Object.freeze(['owner', 'admin', 'member', 'viewer', 'guest']);

const ROLE_BY_GROUP_ID = new Map(Object.entries(GROUP_IDS).map(([role, id]) => [id, role]));

export function roleForGroupId(groupId) {
  return ROLE_BY_GROUP_ID.get(String(groupId).toLowerCase()) ?? null;
}

const ID_LITERAL = /^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+$/;

// ─────────────────────────────────────────────────────────────────────
// Catalog
// ─────────────────────────────────────────────────────────────────────

export function loadCatalog(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'docs', 'permissions-action-manifest.json'), 'utf8'));
  const byId = new Map();
  for (const p of manifest.permissions) byId.set(p.id, p);
  return byId;
}

/** Tool name to permission id, read from the generated codegen file. */
export function loadToolPermissions(root) {
  const text = readFileSync(join(root, 'packages', 'permissions', 'src', 'generated', 'permissions.ts'), 'utf8');
  const block = text.match(/TOOL_TO_PERMISSION[^=]*=\s*new Map\(\[([\s\S]*?)\]\);/);
  const map = new Map();
  if (!block) return map;
  for (const m of block[1].matchAll(/\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]/g)) map.set(m[1], m[2]);
  return map;
}

const IS_READ_UPDATE =
  /^UPDATE\s+permissions\s+SET\s+is_read\s*=\s*(true|false)\s+WHERE\s+id\s+(?:IN\s*\(([^)]*)\)|=\s*'([^']+)')\s*;?$/i;

/**
 * Every `UPDATE permissions SET is_read = <bool> WHERE id ...` statement,
 * as filename-ordered [{ file, value, ids }]. A later migration that flips
 * is_read changes what the manifest says today, not what an earlier
 * migration saw when it ran.
 */
function collectIsReadUpdates(dir, files) {
  const updates = [];
  for (const file of files) {
    const text = readFileSync(join(dir, file), 'utf8');
    if (!/SET\s+is_read/i.test(text)) continue;
    for (const stmt of splitSql(text)) {
      const m = stmt.replace(/\s+/g, ' ').trim().match(IS_READ_UPDATE);
      if (!m) continue;
      const ids = m[3] ? [m[3]] : [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]);
      updates.push({ file, value: m[1].toLowerCase() === 'true', ids: new Set(ids) });
    }
  }
  return updates;
}

/**
 * The catalog as a historic migration saw it: today's manifest, except an
 * id whose is_read a later migration set carries the value it had before
 * that first later update. 0156 and 0157 decide defaults from is_read, so
 * replaying them with a flag flipped since would grant (or withhold) what
 * the database never did.
 */
function catalogAsOf(catalog, file, isReadUpdates) {
  let view = null;
  const seen = new Set();
  for (const u of isReadUpdates) {
    if (u.file <= file) continue;
    for (const id of u.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const p = catalog.get(id);
      if (!p) continue;
      if (!view) view = new Map(catalog);
      view.set(id, { ...p, is_read: !u.value });
    }
  }
  return view ?? catalog;
}

/** Fallback attributes for an id that is no longer in the manifest. */
function attrsFor(catalog, id) {
  const p = catalog.get(id);
  if (p) return p;
  const [app, resource, verb] = id.split('.');
  return { id, app, resource, verb, is_read: false, is_destructive: false, requires_superuser: false };
}

// ─────────────────────────────────────────────────────────────────────
// SQL splitting
// ─────────────────────────────────────────────────────────────────────

/**
 * Split SQL text into statements. Strips `--` and block comments that sit
 * outside string literals; keeps single-quoted strings and dollar-quoted
 * bodies intact (a DO $$ ... $$ block stays one statement).
 */
export function splitSql(text) {
  const out = [];
  let cur = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '-' && next === '-') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (text[j] === "'" && text[j + 1] === "'") { j += 2; continue; }
        if (text[j] === "'") break;
        j++;
      }
      cur += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const tag = text.slice(i).match(/^\$[A-Za-z_]*\$/);
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        const stop = end === -1 ? n : end + tag[0].length;
        cur += text.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stringLiterals(stmt) {
  return [...stmt.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
}

// ─────────────────────────────────────────────────────────────────────
// Historic built-in default effects (immutable, already applied)
// ─────────────────────────────────────────────────────────────────────

const PLATFORM_SYSTEM_OWNER_DENY = new Set([
  'list_beta_signups', 'set_launchpad_defaults', 'set_public_signup_disabled', 'test_slack_webhook',
]);

/**
 * Platform-level ids that 0156 withheld from Owner on purpose. They belong
 * to SuperUsers even where the catalog has not (yet) flagged them
 * requires_superuser.
 */
export function isPlatformLevel(p) {
  return Boolean(
    p.requires_superuser ||
      p.id.startsWith('bam.platform_') ||
      p.id.startsWith('bam.system_setting.') ||
      (p.app === 'platform' && p.resource === 'system' && PLATFORM_SYSTEM_OWNER_DENY.has(p.verb)),
  );
}

/**
 * Ids used by a route gate that Owner deliberately does not hold, beyond
 * the requires_superuser / platform-level rule above. Each needs a reason.
 */
export const OWNER_EXEMPT = Object.freeze({
  'bam.user.delete': 'DELETE /users/:id is a SuperUser route (superuser.routes.ts runs requirePlatformSuperuser).',
  'bam.user_verify_email.create':
    'POST /superuser/users/:id/verify-email is a SuperUser route (superuser.routes.ts runs requirePlatformSuperuser); an org owner must not confirm an address on an account that may belong to other orgs.',
});

/**
 * Ids that only Owner holds among the built-in groups. Each must be
 * listed here with a reason, so an owner-only grant is always a decision.
 */
export const OWNER_ONLY_DELIBERATE = Object.freeze({
  'bam.org_member_transfer_ownership.create': 'Only the org owner hands over ownership.',
  'blip.app.delete':
    'Deleting a Blip app drops all of its telemetry, keys and views; the Blip help (docs/apps/blip/help.md) makes it owner-level.',
});

const MEMBER_ADMIN_SHAPED = new Set([
  'audit_log', 'auth_service_account', 'guest_invitation', 'guest_invitation_resend', 'guest_scope',
  'import', 'launchpad_app', 'llm_provider', 'llm_provider_resolve', 'llm_provider_test',
  'org_launchpad_app', 'org_member', 'org_member_active', 'org_member_activity',
  'org_member_api_key', 'org_member_force_password_change', 'org_member_invite_bulk',
  'org_member_profile', 'org_member_project', 'org_member_reset_password',
  'org_member_sign_out_everywhere', 'org_member_transfer_ownership', 'platform_setting',
  'project_github_integration', 'project_slack_integration', 'webhook', 'agent_runner_webhook',
  'agent_webhook_delivery',
]);

const VIEWER_DENY_RESOURCES = new Set([
  'audit_log', 'auth_service_account', 'guest_invitation', 'guest_invitation_resend', 'guest_scope',
  'launchpad_app', 'llm_provider', 'llm_provider_resolve', 'llm_provider_test', 'org_launchpad_app',
  'org_member_api_key', 'org_member_activity', 'platform_setting', 'webhook', 'agent_runner_webhook',
  'agent_webhook_delivery',
]);

const GUEST_0156 = new Set([
  'platform.user.get_profile', 'platform.user.view', 'platform.user.logout', 'platform.user.change_password',
  'platform.user.list_notifications', 'platform.user.mark_notification_read',
  'platform.user.mark_notifications_read', 'platform.user.mark_all_notifications_read',
  'platform.user.switch_org', 'platform.user.list_orgs', 'platform.system.get_info',
  'platform.system.get_public_config', 'platform.system.confirm_action', 'platform.visibility.can_access',
  'bam.task.get', 'bam.task.search', 'bam.comment.list', 'bam.comment.create', 'bam.comment_reaction.create',
  'bam.comment_reaction.get', 'bam.attachment.get', 'bam.attachment.list', 'bam.file.list', 'bam.project.get',
  'bam.label.list', 'bam.project_phase.get', 'bam.project_epic.get', 'shared.attachment.get',
  'shared.attachment.list', 'shared.system.resolve_references', 'shared.system.search_global',
]);

const SELF_CARE_0158 = [
  'platform.user.change_password', 'platform.user.list_notifications', 'platform.user.mark_notification_read',
  'platform.user.mark_notifications_read', 'platform.user.mark_all_notifications_read',
  'platform.user.switch_org', 'platform.user.list_orgs', 'platform.user.logout', 'platform.user.update_profile',
  'platform.user.get_my_tasks', 'platform.user.get_overdue_tasks', 'platform.user.find_by_email',
  'platform.user.find_by_name', 'platform.visibility.can_access', 'platform.system.confirm_action',
  'platform.system.get_info', 'platform.system.get_launchpad_apps', 'platform.system.get_public_config',
  'platform.system.get_platform_settings', 'shared.system.search_global', 'shared.system.resolve_references',
  'shared.activity.by_actor', 'shared.expertise.for_topic',
];

function tighten0157(p) {
  const r = p.resource;
  return (
    r.includes('audit') || r.includes('integration') || r.includes('webhook') || r.includes('setting') ||
    r === 'import' || r.startsWith('project_import_') ||
    ['approval', 'proposal_decide', 'agent_policy', 'agent_policy_check'].includes(r)
  );
}

function decide0156(p) {
  const base = !isPlatformLevel(p);
  const owner = base;
  const admin = base && !['bam.org.update', 'bam.org_member_transfer_ownership.create'].includes(p.id);
  const member =
    admin &&
    !MEMBER_ADMIN_SHAPED.has(p.resource) &&
    !(p.app === 'agent' && p.resource !== 'self') &&
    !(p.app === 'platform' && p.resource === 'org' &&
      ['set_launchpad_apps', 'list_members', 'update', 'create', 'delete'].includes(p.verb)) &&
    !(p.app === 'platform' && p.resource === 'proposal' && p.verb === 'decide') &&
    !['bill.invoice.finalize', 'bill.invoice.send', 'bill.expense.approve', 'bill.expense.reject'].includes(p.id) &&
    !(p.app === 'bam' && p.is_destructive &&
      ['project', 'guest', 'epic', 'phase', 'label', 'custom_field', 'template', 'view'].includes(p.resource));
  const viewer =
    p.is_read &&
    !p.requires_superuser &&
    !p.id.startsWith('bam.platform_') &&
    !p.id.startsWith('bam.system_setting.') &&
    !VIEWER_DENY_RESOURCES.has(p.resource) &&
    !(p.app === 'agent' && p.resource !== 'self') &&
    !(p.app === 'platform' && p.resource === 'org' && ['set_launchpad_apps', 'list_members'].includes(p.verb));
  const guest = GUEST_0156.has(p.id);
  return { owner, admin, member, viewer, guest };
}

function copyRows(state, fromId, toId) {
  if (!state.present.has(toId)) return;
  for (const role of ROLES) {
    const m = state.defaults[role];
    if (m.has(fromId) && !m.has(toId)) m.set(toId, m.get(fromId));
  }
}

/** Effects of applied migrations, keyed by filename. */
const HISTORIC_EFFECTS = {
  // 0146 and 0154 wrote defaults that 0156 deleted and rewrote in full.
  '0146_permissions_builtin_groups.sql': () => {},
  '0154_permissions_singularize_repair.sql': () => {},
  '0156_permissions_remediate_builtin_defaults.sql': (state, catalog) => {
    for (const role of ROLES) state.defaults[role].clear();
    for (const id of state.present) {
      const d = decide0156(attrsFor(catalog, id));
      for (const role of ROLES) state.defaults[role].set(id, d[role]);
    }
  },
  '0157_permissions_tighten_member_defaults.sql': (state, catalog) => {
    for (const role of ['member', 'viewer']) {
      for (const [id, granted] of state.defaults[role]) {
        if (granted && tighten0157(attrsFor(catalog, id))) state.defaults[role].set(id, false);
      }
    }
  },
  '0158_permissions_viewer_self_care.sql': (state) => {
    for (const role of ['member', 'viewer']) {
      for (const id of SELF_CARE_0158) if (state.defaults[role].has(id)) state.defaults[role].set(id, true);
    }
  },
  '0169_banter_admin_import_group_defaults.sql': (state) => {
    for (const id of ['banter.admin_import.create', 'banter.admin_import.status', 'banter.admin_import.abort']) {
      if (!state.present.has(id)) continue;
      for (const role of ROLES) state.defaults[role].set(id, role === 'owner' || role === 'admin');
    }
  },
  '0180_member_org_member_list_grant.sql': (state) => {
    if (state.defaults.member.has('bam.org_member.list')) state.defaults.member.set('bam.org_member.list', true);
  },
  '0197_bill_expense_reimburse_defaults.sql': (state) => {
    copyRows(state, 'bill.expense.reject', 'bill.expense.reimburse');
  },
  '0198_bill_recurring_invoices.sql': (state) => {
    for (const id of ['bill.recurring_invoice.list', 'bill.recurring_invoice.get']) copyRows(state, 'bill.invoice.list', id);
    for (const id of [
      'bill.recurring_invoice.create', 'bill.recurring_invoice.update', 'bill.recurring_invoice.pause',
      'bill.recurring_invoice.resume', 'bill.recurring_invoice.generate_now',
    ]) copyRows(state, 'bill.invoice.create', id);
    copyRows(state, 'bill.invoice.delete', 'bill.recurring_invoice.cancel');
  },
};

// ─────────────────────────────────────────────────────────────────────
// Generic statement handling (every non-historic migration)
// ─────────────────────────────────────────────────────────────────────

const PGD_WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?permission_group_defaults\b(?!_)/i;

function conflictMode(stmt) {
  if (/ON\s+CONFLICT[^;]*DO\s+UPDATE\s+SET\s+granted\s*=\s*EXCLUDED\.granted/i.test(stmt)) return 'update';
  if (/ON\s+CONFLICT[^;]*DO\s+NOTHING/i.test(stmt)) return 'nothing';
  return null;
}

/** Parse `('<uuid>', '<permission id>', true|false)` tuples. */
function parseGrantTuples(text) {
  const tuples = [];
  const re = /\(\s*'([0-9a-fA-F-]{36})'(?:::uuid)?\s*,\s*'([^']+)'\s*,\s*(true|false)\s*\)/g;
  for (const m of text.matchAll(re)) tuples.push({ groupId: m[1], permissionId: m[2], granted: m[3] === 'true' });
  return tuples;
}

/**
 * Recognized writes to permission_group_defaults:
 *
 *   A. INSERT INTO permission_group_defaults (group_id, permission_id, granted)
 *      VALUES ('<group uuid>', '<id>', true|false), ...
 *      ON CONFLICT (group_id, permission_id) DO NOTHING
 *                                          | DO UPDATE SET granted = EXCLUDED.granted
 *      Every id must already be in the catalog (the FK would reject it).
 *
 *   B. INSERT INTO permission_group_defaults (group_id, permission_id, granted)
 *      SELECT v.group_id, v.permission_id, v.granted
 *        FROM (VALUES ('<group uuid>'::uuid, '<id>', true|false), ...)
 *             AS v(group_id, permission_id, granted)
 *       WHERE EXISTS (SELECT 1 FROM permissions p WHERE p.id = v.permission_id)
 *      ON CONFLICT ... (as above)
 *      Rows whose id is not in the catalog are skipped, as the guard does.
 *
 *   C. UPDATE permission_group_defaults SET granted = true|false
 *       WHERE group_id = '<group uuid>' AND permission_id IN ('<id>', ...)
 *      (or permission_id = '<id>')
 */
function applyGenericStatement(state, stmt, file, problems) {
  if (!PGD_WRITE.test(stmt)) return;
  const head = stmt.replace(/\s+/g, ' ').trim();

  const insertHead = /^INSERT INTO permission_group_defaults \( ?group_id, ?permission_id, ?granted ?\)/i;
  if (insertHead.test(head)) {
    const mode = conflictMode(stmt);
    const guarded = /\bWHERE\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+permissions\b/i.test(stmt);
    const isValues = /^INSERT INTO permission_group_defaults \( ?group_id, ?permission_id, ?granted ?\) VALUES/i.test(head);
    const isGuardedSelect = /\bSELECT\s+v\.group_id\b[\s\S]*FROM\s*\(\s*VALUES/i.test(stmt) && guarded;
    if (mode && (isValues || isGuardedSelect)) {
      for (const t of parseGrantTuples(stmt)) {
        const role = roleForGroupId(t.groupId);
        if (!role) continue; // a non-built-in group: out of scope here
        if (!state.present.has(t.permissionId)) {
          if (!isGuardedSelect) {
            problems.push({ file, kind: 'grant_for_unknown_permission', detail: t.permissionId });
          } else {
            state.pendingGrants.add(t.permissionId);
          }
          continue;
        }
        const m = state.defaults[role];
        if (!m.has(t.permissionId)) state.firstDefaultFrom[role].set(t.permissionId, file);
        if (mode === 'update' || !m.has(t.permissionId)) m.set(t.permissionId, t.granted);
      }
      return;
    }
  }

  const upd = head.match(/^UPDATE permission_group_defaults SET granted = (true|false) WHERE group_id = '([0-9a-fA-F-]{36})'(?:::uuid)? AND permission_id (?:= '([^']+)'|IN \(([^)]*)\))$/i);
  if (upd) {
    const role = roleForGroupId(upd[2]);
    const granted = upd[1].toLowerCase() === 'true';
    const ids = upd[3] ? [upd[3]] : stringLiterals(upd[4]);
    if (role) {
      for (const id of ids) if (state.defaults[role].has(id)) state.defaults[role].set(id, granted);
    }
    return;
  }

  problems.push({ file, kind: 'unrecognized_group_default_write', detail: head.slice(0, 160) });
}

const PGDB_WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?permission_group_defaults_baseline\b/i;

/**
 * Recognized writes to permission_group_defaults_baseline, the factory
 * defaults "Reset to defaults" restores (applied for every migration,
 * historic ones included, since HISTORIC_EFFECTS covers only the live
 * defaults):
 *
 *   A. INSERT INTO permission_group_defaults_baseline (group_id, permission_id, granted[, snapshot_at])
 *      SELECT ... FROM permission_group_defaults [pgd] [WHERE ...]
 *      ON CONFLICT (group_id, permission_id) DO NOTHING | DO UPDATE SET granted = EXCLUDED.granted
 *      Copies the current built-in defaults. Group uuid literals in the
 *      statement narrow it to those groups; permission id literals narrow
 *      it to those ids.
 *
 *   B. INSERT INTO permission_group_defaults_baseline ... VALUES tuples
 *      (plain or as a guarded SELECT v.* FROM (VALUES ...)), as for
 *      permission_group_defaults.
 *
 *   C. UPDATE permission_group_defaults_baseline SET granted = true|false
 *       WHERE group_id = '<group uuid>' AND permission_id IN ('<id>', ...)
 *      (or permission_id = '<id>'), optionally AND granted = true|false.
 */
function applyBaselineStatement(state, stmt, file, problems) {
  if (!PGDB_WRITE.test(stmt)) return;
  const head = stmt.replace(/\s+/g, ' ').trim();

  if (/^INSERT INTO permission_group_defaults_baseline \( ?group_id, ?permission_id, ?granted(?:, ?snapshot_at)? ?\)/i.test(head)) {
    const mode = conflictMode(stmt);
    const tuples = parseGrantTuples(stmt);
    if (mode && tuples.length) {
      for (const t of tuples) {
        const role = roleForGroupId(t.groupId);
        if (!role || !state.present.has(t.permissionId)) continue;
        const m = state.baseline[role];
        if (mode === 'update' || !m.has(t.permissionId)) m.set(t.permissionId, t.granted);
      }
      return;
    }
    if (mode && /\bFROM\s+permission_group_defaults\b(?!_)/i.test(stmt)) {
      const literals = stringLiterals(stmt);
      const roles = literals.map((s) => roleForGroupId(s)).filter(Boolean);
      const ids = new Set(literals.filter((s) => ID_LITERAL.test(s)));
      for (const role of roles.length ? [...new Set(roles)] : ROLES) {
        const m = state.baseline[role];
        for (const [id, granted] of state.defaults[role]) {
          if (ids.size && !ids.has(id)) continue;
          if (mode === 'update' || !m.has(id)) m.set(id, granted);
        }
      }
      return;
    }
  }

  const upd = head.match(
    /^UPDATE permission_group_defaults_baseline SET granted = (true|false) WHERE group_id = '([0-9a-fA-F-]{36})'(?:::uuid)? AND permission_id (?:= '([^']+)'|IN \(([^)]*)\))(?: AND granted = (true|false))?$/i,
  );
  if (upd) {
    const role = roleForGroupId(upd[2]);
    const granted = upd[1].toLowerCase() === 'true';
    const ids = upd[3] ? [upd[3]] : stringLiterals(upd[4]);
    const onlyIf = upd[5] ? upd[5].toLowerCase() === 'true' : null;
    if (role) {
      const m = state.baseline[role];
      for (const id of ids) {
        if (m.has(id) && (onlyIf === null || m.get(id) === onlyIf)) m.set(id, granted);
      }
    }
    return;
  }

  problems.push({ file, kind: 'unrecognized_baseline_write', detail: head.slice(0, 160) });
}

function applyCatalogStatement(state, stmt, file) {
  const head = stmt.replace(/\s+/g, ' ').trim();
  if (/^INSERT INTO permissions ?\(/i.test(head)) {
    const ids = new Set();
    for (const m of stmt.matchAll(/\(\s*'([a-z0-9_]+\.[a-z0-9_.]+)'\s*,/g)) ids.add(m[1]);
    for (const m of stmt.matchAll(/SELECT\s+'([a-z0-9_]+\.[a-z0-9_.]+)'/gi)) ids.add(m[1]);
    for (const id of ids) {
      if (!ID_LITERAL.test(id)) continue;
      if (!state.present.has(id)) state.insertedBy.set(id, file);
      state.present.add(id);
    }
    return;
  }
  if (/^DELETE FROM permissions\b/i.test(head)) {
    for (const id of stringLiterals(stmt)) {
      if (!ID_LITERAL.test(id)) continue;
      state.present.delete(id);
      state.insertedBy.delete(id);
      // permission_group_defaults(_baseline).permission_id is ON DELETE CASCADE.
      for (const role of ROLES) {
        state.defaults[role].delete(id);
        state.baseline[role].delete(id);
        state.firstDefaultFrom[role].delete(id);
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// Replay
// ─────────────────────────────────────────────────────────────────────

export function listMigrations(root) {
  return readdirSync(join(root, 'infra', 'postgres', 'migrations'))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
}

/**
 * Replay every migration and return the resulting state.
 *
 * options.exclude: filenames to skip (used by tests to prove the check
 * fails without a given migration).
 * options.before: stop at the first filename that sorts at or after this
 * one (the state a new migration starts from).
 * options.only: replay only these filenames (a frozen input list); a
 * listed file that is missing is reported as a problem.
 */
export function replayMigrations(root, options = {}) {
  const exclude = new Set(options.exclude ?? []);
  const only = options.only ? new Set(options.only) : null;
  const catalog = options.catalog ?? loadCatalog(root);
  const state = {
    present: new Set(),
    defaults: Object.fromEntries(ROLES.map((r) => [r, new Map()])),
    // Per role: catalog id -> granted in permission_group_defaults_baseline.
    baseline: Object.fromEntries(ROLES.map((r) => [r, new Map()])),
    pendingGrants: new Set(),
    // Catalog id -> the migration that inserted it.
    insertedBy: new Map(),
    // Per role: catalog id -> the migration that first wrote its default.
    firstDefaultFrom: Object.fromEntries(ROLES.map((r) => [r, new Map()])),
  };
  const problems = [];
  const dir = join(root, 'infra', 'postgres', 'migrations');
  const files = listMigrations(root);
  if (only) {
    const onDisk = new Set(files);
    for (const f of only) if (!onDisk.has(f)) problems.push({ file: f, kind: 'frozen_input_missing', detail: f });
  }
  const isReadUpdates = collectIsReadUpdates(dir, files);
  for (const file of files) {
    if (exclude.has(file)) continue;
    if (only && !only.has(file)) continue;
    if (options.before && file >= options.before) break;
    const text = readFileSync(join(dir, file), 'utf8');
    const historic = Object.prototype.hasOwnProperty.call(HISTORIC_EFFECTS, file);
    for (const stmt of splitSql(text)) {
      applyCatalogStatement(state, stmt, file);
      if (!historic) applyGenericStatement(state, stmt, file, problems);
      applyBaselineStatement(state, stmt, file, problems);
    }
    if (historic) {
      HISTORIC_EFFECTS[file](state, catalogAsOf(catalog, file, isReadUpdates));
      for (const role of ROLES) {
        for (const id of state.defaults[role].keys()) {
          if (!state.firstDefaultFrom[role].has(id)) state.firstDefaultFrom[role].set(id, file);
        }
      }
    }
  }
  return { state, problems, catalog };
}

/**
 * The frozen input of the built-in defaults back-fill delta
 * (scripts/permission-grants-delta-input.json): { delta, input[] }.
 * Returns null when the file does not exist.
 */
export function loadDeltaInput(root) {
  const path = join(root, 'scripts', 'permission-grants-delta-input.json');
  if (!existsSync(path)) return null;
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return { delta: json.delta, input: [...json.input] };
}

/**
 * Ids a migration writes into detached users' account_permissions:
 *   insert  ids given snapshot rows (INSERT INTO account_permissions ...
 *           WHERE agm.detached_at IS NOT NULL ...)
 *   update  ids whose existing snapshot rows take the new group default
 *           (UPDATE account_permissions ... WHERE ap.is_snapshot = true ...)
 */
export function detachedSnapshotIds(text) {
  const out = { insert: new Set(), update: new Set() };
  for (const stmt of splitSql(text)) {
    const head = stmt.replace(/\s+/g, ' ').trim();
    if (!/detached_at IS NOT NULL/i.test(head)) continue;
    const ids = stringLiterals(stmt).filter((s) => ID_LITERAL.test(s));
    if (/^INSERT INTO account_permissions\b/i.test(head) && /ON CONFLICT .* DO NOTHING$/i.test(head)) {
      for (const id of ids) out.insert.add(id);
    } else if (/^UPDATE account_permissions\b/i.test(head) && /is_snapshot = true/i.test(head)) {
      for (const id of ids) out.update.add(id);
    }
  }
  return out;
}

/** Group-default map for one built-in role, as the resolver keys it. */
export function groupDefaultsFor(state, roles = ROLES) {
  const out = new Map();
  for (const role of roles) {
    for (const [id, granted] of state.defaults[role]) out.set(`${GROUP_IDS[role]}:${id}`, granted);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────
// Code scan: permission ids used by route gates
// ─────────────────────────────────────────────────────────────────────

const GATE_PATTERNS = [
  /\brequireCan\(\s*['"`]([^'"`]+)['"`]/g,
  /\bshadowOnly\(\s*['"`]([^'"`]+)['"`]/g,
  // banter-api admin factories wrap fastify.requireCan(permission).
  /\badminPreHandler\(\s*['"`]([^'"`]+)['"`]/g,
];

function walk(dir, files) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (['node_modules', 'dist', '__tests__', 'test', 'tests'].includes(e.name)) continue;
      walk(join(dir, e.name), files);
    } else if (/\.(ts|tsx|mts|js|mjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) {
      files.push(join(dir, e.name));
    }
  }
}

/** Map<permission id, string[] of "path:line"> for every gate in apps/<name>/src. */
export function scanGateIds(root) {
  const uses = new Map();
  const appsDir = join(root, 'apps');
  for (const app of readdirSync(appsDir, { withFileTypes: true })) {
    if (!app.isDirectory()) continue;
    const files = [];
    walk(join(appsDir, app.name, 'src'), files);
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const re of GATE_PATTERNS) {
          re.lastIndex = 0;
          for (const m of line.matchAll(re)) {
            const id = m[1];
            if (!ID_LITERAL.test(id)) continue;
            const where = `${relative(root, file).replace(/\\/g, '/')}:${idx + 1}`;
            if (!uses.has(id)) uses.set(id, []);
            uses.get(id).push(where);
          }
        }
      });
    }
  }
  return uses;
}
