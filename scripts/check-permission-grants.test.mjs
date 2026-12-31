// Tests for scripts/check-permission-grants.mjs and the migration replay
// model behind it. Run: node --test scripts/check-permission-grants.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkPermissionGrants } from './check-permission-grants.mjs';
import {
  GROUP_IDS,
  detachedSnapshotIds,
  listMigrations,
  loadDeltaInput,
  replayMigrations,
  splitSql,
} from './lib/permission-grants-model.mjs';
import { CORRECTIONS, DELTA_FILE, renderMigration } from './build-permission-grants-delta.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('the committed tree passes', () => {
  const { errors } = checkPermissionGrants(ROOT);
  assert.deepEqual(errors, []);
});

test('without the built-in defaults migration the check fails on real gates', () => {
  const { errors } = checkPermissionGrants(ROOT, { exclude: [DELTA_FILE] });
  const text = errors.join('\n');
  for (const id of ['bam.priority.create', 'bin.asset.create', 'bay.version_annotation.create', 'blip.entry.read']) {
    assert.match(text, new RegExp(`${id.replace(/\./g, '\\.')}: not granted to Owner`), id);
  }
  // Admin loses bam.org.update without the correction, so it shows as owner-only.
  assert.match(text, /bam\.org\.update: granted to Owner only/);
});

test('the committed migration matches the generator output', () => {
  const { sql, problems } = renderMigration();
  assert.equal(problems, undefined);
  const committed = readFileSync(join(ROOT, 'infra', 'postgres', 'migrations', DELTA_FILE), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(committed, sql);
});

test('detached memberships get snapshot rows for every id the delta fills or corrects', () => {
  const frozen = loadDeltaInput(ROOT);
  const { state } = replayMigrations(ROOT, { only: frozen.input });
  const filled = [...state.present].filter((id) => ['owner', 'admin', 'member', 'viewer', 'guest'].some((r) => !state.defaults[r].has(id)));
  const corrected = [...new Set(CORRECTIONS.flatMap((c) => c.ids))];
  const committed = readFileSync(join(ROOT, 'infra', 'postgres', 'migrations', DELTA_FILE), 'utf8');
  const { insert, update } = detachedSnapshotIds(committed);
  assert.ok(filled.length > 300, `expected the delta to fill many ids, got ${filled.length}`);
  assert.deepEqual([...insert].sort(), [...new Set([...filled, ...corrected])].sort());
  assert.deepEqual([...update].sort(), corrected.sort());
});

test('the generator input is the frozen list and nothing else', () => {
  const frozen = loadDeltaInput(ROOT);
  assert.equal(frozen.delta, DELTA_FILE);
  const onDisk = new Set(listMigrations(ROOT));
  for (const f of frozen.input) {
    assert.ok(onDisk.has(f), `${f} is in the frozen input but not on disk`);
    assert.ok(f < DELTA_FILE, `${f} does not sort before ${DELTA_FILE}`);
  }
});

// A copy of the parts of the repo the generator and the check read, so a
// test can add a migration without touching the real tree.
function copyRepo() {
  const root = mkdtempSync(join(tmpdir(), 'perm-grants-copy-'));
  for (const rel of [
    ['docs', 'permissions-action-manifest.json'],
    ['scripts', 'permission-grants-delta-input.json'],
    ['packages', 'permissions', 'src', 'generated', 'permissions.ts'],
  ]) {
    mkdirSync(join(root, ...rel.slice(0, -1)), { recursive: true });
    cpSync(join(ROOT, ...rel), join(root, ...rel));
  }
  cpSync(join(ROOT, 'infra', 'postgres', 'migrations'), join(root, 'infra', 'postgres', 'migrations'), { recursive: true });
  mkdirSync(join(root, 'apps'), { recursive: true });
  return root;
}

function addCatalogId(root, id, file, body) {
  const manifestPath = join(root, 'docs', 'permissions-action-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.permissions.push(perm(id));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(root, 'infra', 'postgres', 'migrations', file), body);
}

test('a catalog delta merged after the back-fill delta must ship its own defaults', () => {
  // A delta that sorts before 0411 but is not in its frozen input: in
  // production it can apply after 0411 has run, so 0411 cannot be what
  // grants its ids. The name is unused, so the copy keeps every real
  // migration (0404 among them) intact.
  const id = 'bam.demo_widget.create';
  const lateFile = '0399_permissions_seed_actions_delta_demo.sql';
  const without = copyRepo();
  const withOwn = copyRepo();
  try {
    addCatalogId(without, id, lateFile, CATALOG_SQL([id]));
    const textWithout = checkPermissionGrants(without).errors.join('\n');
    assert.match(textWithout, /bam\.demo_widget\.create: no built-in default/);

    // Defaults granted by a different, later file are flagged too.
    writeFileSync(join(without, 'infra', 'postgres', 'migrations', '0412_later_grants.sql'), GRANTS_SQL(ALL(id)));
    const textLater = checkPermissionGrants(without).errors.join('\n');
    assert.match(textLater, /bam\.demo_widget\.create: inserted by 0399_permissions_seed_actions_delta_demo\.sql but its built-in defaults/);

    addCatalogId(withOwn, id, lateFile, `${CATALOG_SQL([id])}\n${GRANTS_SQL(ALL(id))}`);
    assert.deepEqual(checkPermissionGrants(withOwn).errors, []);

    // The late file does not change what the generator produces.
    assert.equal(renderMigration(withOwn).sql, renderMigration(ROOT).sql);
  } finally {
    rmSync(without, { recursive: true, force: true });
    rmSync(withOwn, { recursive: true, force: true });
  }
});

test('splitSql keeps strings and dollar-quoted bodies whole and drops comments', () => {
  const stmts = splitSql("-- head; comment\nSELECT 'a;b'; DO $$ BEGIN PERFORM 1; END $$; /* x; */ SELECT 2;");
  assert.deepEqual(stmts, ["SELECT 'a;b'", 'DO $$ BEGIN PERFORM 1; END $$', 'SELECT 2']);
});

// ─── Fixture repo ───────────────────────────────────────────────────

function perm(id, extra = {}) {
  const [app, resource, verb] = id.split('.');
  return { id, app, resource, verb, is_destructive: false, is_read: verb === 'list', requires_confirmation: false, requires_superuser: false, sources: [], ...extra };
}

function makeRepo({ permissions, migrations, gates, tools = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'perm-grants-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'permissions-action-manifest.json'), JSON.stringify({ permissions }));
  mkdirSync(join(root, 'packages', 'permissions', 'src', 'generated'), { recursive: true });
  const toolLines = tools.map(([t, p]) => `  ["${t}", "${p}"],`).join('\n');
  writeFileSync(
    join(root, 'packages', 'permissions', 'src', 'generated', 'permissions.ts'),
    `export const TOOL_TO_PERMISSION: ReadonlyMap<string, string> = new Map([\n${toolLines}\n]);\n`,
  );
  mkdirSync(join(root, 'infra', 'postgres', 'migrations'), { recursive: true });
  for (const [name, body] of Object.entries(migrations)) writeFileSync(join(root, 'infra', 'postgres', 'migrations', name), body);
  mkdirSync(join(root, 'apps', 'demo-api', 'src', 'routes'), { recursive: true });
  writeFileSync(join(root, 'apps', 'demo-api', 'src', 'routes', 'demo.routes.ts'), gates.map((g) => `fastify.requireCan('${g}');`).join('\n'));
  return root;
}

const CATALOG_SQL = (ids) =>
  [
    'INSERT INTO permissions (id, app, resource, verb, description, is_destructive, requires_confirmation, is_read, requires_superuser) VALUES',
    ids.map((id) => `  ('${id}', 'x', 'y', 'z', 'd', false, false, false, false)`).join(',\n'),
    'ON CONFLICT (id) DO NOTHING;',
  ].join('\n');

const GRANTS_SQL = (rows) =>
  [
    'INSERT INTO permission_group_defaults (group_id, permission_id, granted) VALUES',
    rows.map(([role, id, g]) => `  ('${GROUP_IDS[role]}', '${id}', ${g})`).join(',\n'),
    'ON CONFLICT (group_id, permission_id) DO NOTHING;',
    BASELINE_SQL([...new Set(rows.map(([, id]) => id))]),
  ].join('\n');

// Copies the factory-defaults baseline from the built-in defaults for ids.
const BASELINE_SQL = (ids) =>
  [
    'INSERT INTO permission_group_defaults_baseline (group_id, permission_id, granted)',
    'SELECT pgd.group_id, pgd.permission_id, pgd.granted',
    '  FROM permission_group_defaults pgd',
    ` WHERE pgd.permission_id IN (${ids.map((id) => `'${id}'`).join(', ')})`,
    'ON CONFLICT (group_id, permission_id) DO NOTHING;',
  ].join('\n');

// Built-in defaults without the baseline copy.
const GRANTS_ONLY_SQL = (rows) =>
  [
    'INSERT INTO permission_group_defaults (group_id, permission_id, granted) VALUES',
    rows.map(([role, id, g]) => `  ('${GROUP_IDS[role]}', '${id}', ${g})`).join(',\n'),
    'ON CONFLICT (group_id, permission_id) DO NOTHING;',
  ].join('\n');

const ALL =(id, owner = true, admin = true, member = true, viewer = false, guest = false) => [
  ['owner', id, owner], ['admin', id, admin], ['member', id, member], ['viewer', id, viewer], ['guest', id, guest],
];

test('a gate id missing from the catalog fails the check', () => {
  const root = makeRepo({
    permissions: [perm('bill.expense_reimburse.create')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['bill.expense_reimburse.create']),
      '0501_b.sql': GRANTS_SQL(ALL('bill.expense_reimburse.create', true, true, false)),
    },
    gates: ['bill.expense.reimburse'],
  });
  try {
    const { errors } = checkPermissionGrants(root);
    assert.ok(errors.some((e) => e.startsWith('bill.expense.reimburse: not in the permission catalog')), errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a catalog delta without built-in defaults fails, and passes once granted', () => {
  const base = {
    permissions: [perm('demo.widget.create'), perm('demo.widget.list')],
    gates: ['demo.widget.create'],
    tools: [['demo_list_widgets', 'demo.widget.list']],
  };
  const bad = makeRepo({ ...base, migrations: { '0500_a.sql': CATALOG_SQL(['demo.widget.create', 'demo.widget.list']) } });
  const good = makeRepo({
    ...base,
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create', 'demo.widget.list']),
      '0501_b.sql': GRANTS_SQL([...ALL('demo.widget.create'), ...ALL('demo.widget.list', true, true, true, true)]),
    },
  });
  try {
    const badErrors = checkPermissionGrants(bad).errors.join('\n');
    assert.match(badErrors, /demo\.widget\.create: not granted to Owner/);
    assert.match(badErrors, /demo\.widget\.list: not granted to Owner .*mcp tool demo_list_widgets/);
    assert.match(badErrors, /demo\.widget\.create: no built-in default for owner, admin, member, viewer, guest/);
    assert.deepEqual(checkPermissionGrants(good).errors, []);
  } finally {
    rmSync(bad, { recursive: true, force: true });
    rmSync(good, { recursive: true, force: true });
  }
});

test('later DO UPDATE rows and UPDATE statements change the replayed grant', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.create')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_SQL(ALL('demo.widget.create')),
      '0502_c.sql': `UPDATE permission_group_defaults SET granted = false WHERE group_id = '${GROUP_IDS.owner}' AND permission_id IN ('demo.widget.create');`,
    },
    gates: ['demo.widget.create'],
  });
  try {
    const { errors } = checkPermissionGrants(root);
    assert.ok(errors.some((e) => e.startsWith('demo.widget.create: not granted to Owner')), errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unrecognized write to permission_group_defaults is reported', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.create')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_SQL(ALL('demo.widget.create')),
      '0502_c.sql': 'INSERT INTO permission_group_defaults (group_id, permission_id, granted) SELECT id, \'demo.widget.create\', true FROM permission_groups;',
    },
    gates: ['demo.widget.create'],
  });
  try {
    const { errors } = checkPermissionGrants(root);
    assert.ok(errors.some((e) => e.includes('unrecognized_group_default_write')), errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an owner-only grant must be listed as deliberate', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.purge')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.purge']),
      '0501_b.sql': GRANTS_SQL(ALL('demo.widget.purge', true, false, false)),
    },
    gates: ['demo.widget.purge'],
  });
  try {
    const { errors, ownerOnly } = checkPermissionGrants(root);
    assert.deepEqual(ownerOnly, ['demo.widget.purge']);
    assert.ok(errors.some((e) => e.startsWith('demo.widget.purge: granted to Owner only')), errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without 0427 the verify-email id has built-in defaults but no baseline rows', () => {
  const { errors } = checkPermissionGrants(ROOT, { exclude: ['0427_permissions_baseline_user_verify_email.sql'] });
  assert.deepEqual(errors, [
    'bam.user_verify_email.create: built-in default for owner, admin, member, viewer, guest has no permission_group_defaults_baseline row',
  ]);
});

test('every built-in default row in the committed tree has a baseline row with the same value', () => {
  const { state } = replayMigrations(ROOT);
  for (const role of ['owner', 'admin', 'member', 'viewer', 'guest']) {
    for (const id of state.defaults[role].keys()) {
      assert.ok(state.baseline[role].has(id), `${role} ${id}: no baseline row`);
    }
  }
});

test('built-in defaults without a baseline row fail, and pass once the baseline is copied', () => {
  const base = { permissions: [perm('demo.widget.create')], gates: ['demo.widget.create'] };
  const bad = makeRepo({
    ...base,
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_ONLY_SQL(ALL('demo.widget.create')),
    },
  });
  const good = makeRepo({
    ...base,
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_ONLY_SQL(ALL('demo.widget.create')),
      '0502_c.sql': BASELINE_SQL(['demo.widget.create']),
    },
  });
  try {
    assert.deepEqual(checkPermissionGrants(bad).errors, [
      'demo.widget.create: built-in default for owner, admin, member, viewer, guest has no permission_group_defaults_baseline row',
    ]);
    assert.deepEqual(checkPermissionGrants(good).errors, []);
  } finally {
    rmSync(bad, { recursive: true, force: true });
    rmSync(good, { recursive: true, force: true });
  }
});

test('a baseline row whose value differs from the built-in default fails', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.create')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_SQL(ALL('demo.widget.create')),
      '0502_c.sql': `UPDATE permission_group_defaults_baseline SET granted = true WHERE group_id = '${GROUP_IDS.viewer}' AND permission_id IN ('demo.widget.create');`,
    },
    gates: ['demo.widget.create'],
  });
  try {
    assert.deepEqual(checkPermissionGrants(root).errors, [
      'demo.widget.create: permission_group_defaults_baseline differs from the built-in default (viewer default false, baseline true)',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('0427 writes explicit factory values for the verify-email id, not a copy of live defaults', () => {
  const file = '0427_permissions_baseline_user_verify_email.sql';
  const text = readFileSync(join(ROOT, 'infra', 'postgres', 'migrations', file), 'utf8');
  const body = splitSql(text).join('\n');
  assert.doesNotMatch(body, /FROM\s+permission_group_defaults\b(?!_)/i);
  const { state } = replayMigrations(ROOT);
  for (const role of ['owner', 'admin', 'member', 'viewer', 'guest']) {
    assert.equal(state.baseline[role].get('bam.user_verify_email.create'), false, role);
    assert.equal(state.defaults[role].get('bam.user_verify_email.create'), false, role);
  }
});

test('a baseline copy narrowed to other ids does not cover the id', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.create'), perm('demo.widget.list')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create', 'demo.widget.list']),
      '0501_b.sql': GRANTS_ONLY_SQL([...ALL('demo.widget.create'), ...ALL('demo.widget.list', true, true, true, true)]),
      '0502_c.sql': BASELINE_SQL(['demo.widget.list']),
    },
    gates: ['demo.widget.create', 'demo.widget.list'],
  });
  try {
    const { errors } = checkPermissionGrants(root);
    assert.deepEqual(errors, [
      'demo.widget.create: built-in default for owner, admin, member, viewer, guest has no permission_group_defaults_baseline row',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unrecognized write to permission_group_defaults_baseline is reported', () => {
  const root = makeRepo({
    permissions: [perm('demo.widget.create')],
    migrations: {
      '0500_a.sql': CATALOG_SQL(['demo.widget.create']),
      '0501_b.sql': GRANTS_SQL(ALL('demo.widget.create')),
      '0502_c.sql': 'DELETE FROM permission_group_defaults_baseline WHERE permission_id = \'demo.widget.create\';',
    },
    gates: ['demo.widget.create'],
  });
  try {
    const { errors } = checkPermissionGrants(root);
    assert.ok(errors.some((e) => e.includes('unrecognized_baseline_write')), errors.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 0156 and 0157 decided the built-in defaults from is_read. An id a later
// migration flipped with UPDATE permissions SET is_read keeps the defaults
// 0156 wrote from its earlier value: the flip changes no grant row.
test('the replay decides 0156 from is_read as it stood then, not after a later flip', () => {
  const { state } = replayMigrations(ROOT);
  for (const id of [
    'bam.expertise_for_topic.create',
    'bam.visibility_can_access.create',
    'bench.query_preview.create',
    'bench.widget_query.create',
    'blast.segment_evaluate.create',
    'blast.template_preview.create',
    'bolt.ai_explain.create',
    'book.availability_meeting_time_mixed.create',
  ]) {
    assert.equal(state.defaults.member.get(id), true, `${id}: member`);
    assert.equal(state.defaults.viewer.get(id), false, `${id}: viewer`);
  }
  // Ids 0420 flipped whose viewer grant came from a later migration keep it.
  assert.equal(state.defaults.viewer.get('beacon.search.create'), true);
});
