#!/usr/bin/env node
//
// CI guard for permission grants.
//
// With BBB_PERMISSIONS_ENFORCE=on, a permission id resolves to allow only
// when the caller's group has a default (or override) granting it. An id
// that is missing from the catalog, or that no built-in group holds,
// denies every non-SuperUser, owners included. This script replays every
// migration (scripts/lib/permission-grants-model.mjs, no database needed)
// and fails when:
//
//   1. a requireCan / shadowOnly / adminPreHandler id used in apps/*/src,
//      or a permission id mapped to an MCP tool, is not in the catalog;
//   2. such an id is not granted to the Owner group after all migrations
//      (SuperUser-only and platform-level ids are exempt, as are the ids
//      listed in OWNER_EXEMPT with a reason);
//   3. any catalog id has no row for one of the five built-in groups
//      (new catalog deltas must ship their built-in defaults);
//   4. a catalog id in docs/permissions-action-manifest.json is never
//      inserted by a migration, or a migration writes
//      permission_group_defaults in a shape the model cannot read;
//   5. an id is granted to Owner and to no other built-in group without
//      being listed in OWNER_ONLY_DELIBERATE;
//   7. a built-in group default row has no matching row in
//      permission_group_defaults_baseline (the factory defaults that
//      "Reset to defaults" restores), or one with a different value, or a
//      migration writes the baseline in a shape the model cannot read;
//   6. a catalog id inserted by a migration outside the frozen input of
//      the back-fill delta (scripts/permission-grants-delta-input.json)
//      gets its built-in defaults from a different migration. Production
//      applies migrations in merge order, so such defaults may never land.
//
// It also prints the owner-only ids so they stay visible.
//
// Usage: node scripts/check-permission-grants.mjs [--exclude <migration.sql>]...
//   --exclude  replay without the named migration (shows what it fixes)

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OWNER_EXEMPT,
  OWNER_ONLY_DELIBERATE,
  ROLES,
  isPlatformLevel,
  loadDeltaInput,
  loadToolPermissions,
  replayMigrations,
  scanGateIds,
} from './lib/permission-grants-model.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function checkPermissionGrants(root = ROOT, options = {}) {
  const { state, problems, catalog } = replayMigrations(root, options);
  const errors = [];
  const notes = [];

  for (const p of problems) errors.push(`${p.file}: ${p.kind}: ${p.detail}`);

  for (const id of catalog.keys()) {
    if (!state.present.has(id)) errors.push(`${id}: in the catalog manifest but never inserted by a migration`);
  }
  for (const id of state.present) {
    if (!catalog.has(id)) notes.push(`${id}: inserted by a migration but not in the catalog manifest`);
  }

  // Every id a gate or a tool can ask the resolver about.
  const used = new Map();
  for (const [id, sites] of scanGateIds(root)) used.set(id, [...sites]);
  for (const [tool, id] of loadToolPermissions(root)) {
    if (!used.has(id)) used.set(id, []);
    used.get(id).push(`mcp tool ${tool}`);
  }

  for (const [id, sites] of [...used].sort()) {
    const where = sites.slice(0, 3).join(', ') + (sites.length > 3 ? ` (+${sites.length - 3} more)` : '');
    const p = catalog.get(id);
    if (!p) {
      errors.push(`${id}: not in the permission catalog (${where})`);
      continue;
    }
    if (isPlatformLevel(p) || OWNER_EXEMPT[id]) continue;
    if (state.defaults.owner.get(id) !== true) {
      errors.push(`${id}: not granted to Owner after all migrations (${where})`);
    }
  }

  const missingDefaults = [...catalog.keys()].filter((id) => ROLES.some((r) => !state.defaults[r].has(id)));
  for (const id of missingDefaults.sort()) {
    const lacking = ROLES.filter((r) => !state.defaults[r].has(id)).join(', ');
    errors.push(`${id}: no built-in default for ${lacking}`);
  }

  // "Reset to defaults" in the permission editor restores the factory
  // defaults from permission_group_defaults_baseline, so every built-in
  // group default row needs a baseline row with the same value.
  for (const id of [...catalog.keys()].sort()) {
    const lacking = ROLES.filter((r) => state.defaults[r].has(id) && !state.baseline[r].has(id));
    if (lacking.length) {
      errors.push(`${id}: built-in default for ${lacking.join(', ')} has no permission_group_defaults_baseline row`);
    }
    const differ = ROLES.filter(
      (r) => state.defaults[r].has(id) && state.baseline[r].has(id) && state.defaults[r].get(id) !== state.baseline[r].get(id),
    );
    if (differ.length) {
      const detail = differ
        .map((r) => `${r} default ${state.defaults[r].get(id)}, baseline ${state.baseline[r].get(id)}`)
        .join('; ');
      errors.push(`${id}: permission_group_defaults_baseline differs from the built-in default (${detail})`);
    }
  }

  // The model replays in filename order, but production applies pending
  // migrations in the order they merge. A catalog id inserted by a
  // migration outside the back-fill delta's frozen input gets nothing from
  // that delta in production (it may already have run), so such an id must
  // receive its built-in defaults in the same migration that inserts it.
  const deltaInput = options.deltaInput !== undefined ? options.deltaInput : loadDeltaInput(root);
  if (deltaInput) {
    const baseline = new Set([...deltaInput.input, deltaInput.delta]);
    for (const id of [...catalog.keys()].sort()) {
      const from = state.insertedBy.get(id);
      if (!from || baseline.has(from)) continue;
      const elsewhere = ROLES.filter((r) => state.defaults[r].has(id) && state.firstDefaultFrom[r].get(id) !== from);
      if (elsewhere.length) {
        const files = [...new Set(elsewhere.map((r) => state.firstDefaultFrom[r].get(id)))].join(', ');
        errors.push(
          `${id}: inserted by ${from} but its built-in defaults (${elsewhere.join(', ')}) come from ${files}; ` +
            'ship the defaults in the same migration as the catalog row (migrations apply in merge order, not filename order)',
        );
      }
    }
  }

  const ownerOnly = [...catalog.keys()]
    .filter((id) => state.defaults.owner.get(id) === true && ROLES.slice(1).every((r) => state.defaults[r].get(id) !== true))
    .sort();
  for (const id of ownerOnly) {
    if (!OWNER_ONLY_DELIBERATE[id]) {
      errors.push(`${id}: granted to Owner only; add it to OWNER_ONLY_DELIBERATE with a reason or grant it to Admin`);
    }
  }

  return { errors, notes, ownerOnly, usedCount: used.size, catalogSize: catalog.size, state };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const exclude = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--exclude' && argv[i + 1]) exclude.push(argv[++i]);

  const t0 = Date.now();
  console.log('check-permission-grants: replaying migrations and scanning route gates...');
  const { errors, notes, ownerOnly, usedCount, catalogSize } = checkPermissionGrants(ROOT, { exclude });

  console.log(`  ${catalogSize} catalog ids, ${usedCount} ids used by route gates and MCP tools`);
  console.log(`  Owner-only ids (${ownerOnly.length}):`);
  for (const id of ownerOnly) console.log(`    ${id}${OWNER_ONLY_DELIBERATE[id] ? ` - ${OWNER_ONLY_DELIBERATE[id]}` : ''}`);
  for (const n of notes) console.log(`  note: ${n}`);

  if (errors.length) {
    console.error(`\n✗ ${errors.length} permission grant problem(s):`);
    for (const e of errors.slice(0, 200)) console.error(`  - ${e}`);
    if (errors.length > 200) console.error(`  ... and ${errors.length - 200} more`);
    console.error('\n  Fix the id at the call site, or add built-in defaults for it in a new');
    console.error('  migration (INSERT INTO permission_group_defaults ... VALUES rows for the');
    console.error('  five built-in groups; see 0411_permissions_seed_actions_delta_023.sql).');
    process.exit(1);
  }
  console.log(`✓ permission grants consistent (${Date.now() - t0} ms)`);
}
