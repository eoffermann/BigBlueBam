// Tests for scripts/check-mcp-tool-grants.mjs and scripts/lib/mcp-tool-calls.mjs.
// Run: node --test scripts/check-mcp-tool-grants.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OVER_GRANT_ALLOWLIST,
  UNDER_GRANT_ALLOWLIST,
  WRITE_GRANT_ALLOWLIST,
  checkMcpToolGrants,
  errorLines,
  evaluateMcpToolGrants,
  idNamesWrite,
  loadToolRestIds,
} from './check-mcp-tool-grants.mjs';
import { pathTemplate, scanToolCalls } from './lib/mcp-tool-calls.mjs';
import { ROLES, loadCatalog } from './lib/permission-grants-model.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIX = '0423_permissions_read_only_mcp_tools_match_their_routes.sql';

const keys = (part) => new Set(part.findings.map((f) => `${f.tool}:${f.role}`));

test('the committed tree passes', () => {
  const result = checkMcpToolGrants(ROOT);
  assert.deepEqual(errorLines(result), []);
  assert.ok(result.checked > 100, `expected many read-only tools to be checked, got ${result.checked}`);
});

test('without 0424 dedupe_list_pending refuses Viewers its route id still granted', () => {
  const result = checkMcpToolGrants(ROOT, { exclude: ['0424_permissions_dedupe_pending_members_and_above.sql'] });
  assert.ok(keys(result.under).has('dedupe_list_pending:viewer'));
});

test(`without ${FIX} the check fails on what it fixes, in both directions`, () => {
  const result = checkMcpToolGrants(ROOT, { exclude: [FIX] });
  const under = keys(result.under);
  for (const key of [
    'bearing_periods:viewer',
    'bearing_goals:viewer',
    'bolt_events:viewer',
    'bolt_actions:viewer',
    'beacon_versions:viewer',
    'brief_versions:viewer',
    'get_burndown:viewer',
    'get_velocity_report:viewer',
    'get_cycle_time_report:viewer',
    'bam_task_count_by_phrase:viewer',
    'list_members:viewer',
    'list_members:member',
    'bam_list_phases:guest',
    'list_sprints:guest',
    // bam.org_member_project.get still granted Viewers, so the tool looked too strict.
    'bam_list_member_projects:viewer',
  ]) {
    assert.ok(under.has(key), `expected an under-grant finding for ${key}`);
  }
  // 0424 denies Viewers the route id too, so tool and route agree.
  assert.ok(!under.has('dedupe_list_pending:viewer'), 'dedupe_list_pending agrees with its route');
  const over = keys(result.over);
  for (const key of ['beacon_query_save:viewer', 'blast_evaluate_segment:viewer', 'blast_preview_template:viewer']) {
    assert.ok(over.has(key), `expected an over-grant finding for ${key}`);
  }
  const write = keys(result.write);
  for (const key of [
    'beacon_query_save:viewer',
    'blast_evaluate_segment:viewer',
    'blast_preview_template:viewer',
    'add_comment:viewer',
    'bay_annotation_create:viewer',
  ]) {
    assert.ok(write.has(key), `expected a write-grant finding for ${key}`);
  }
});

test('widening bam.task.move for Viewers fails the check', () => {
  const result = checkMcpToolGrants(ROOT, {
    mutateDefaults: (defaults) => defaults.viewer.set('bam.task.move', true),
  });
  const write = result.write.findings.find((f) => f.tool === 'move_task' && f.role === 'viewer');
  assert.ok(write, 'expected a write-grant finding for move_task');
  assert.match(write.why, /handler issues POST/);
  assert.match(write.why, /id names a write/);
  assert.ok(errorLines(result).some((e) => e.startsWith('write grant: move_task (bam.task.move)')));
});

test('granting a Viewer a tool its route id denies fails the check', () => {
  const result = checkMcpToolGrants(ROOT, {
    mutateDefaults: (defaults) => defaults.viewer.set('bam.member_projects.list', true),
  });
  assert.ok(keys(result.over).has('bam_list_member_projects:viewer'));
});

test('the REST id map is read from the generated file', () => {
  const rest = loadToolRestIds(ROOT);
  assert.deepEqual(rest.get('bearing_periods'), ['bearing.period.list']);
  assert.deepEqual([...rest.get('bolt_events')].sort(), ['bolt.event.get', 'bolt.event.list']);
});

test('every allowlist entry names roles and a reason', () => {
  for (const list of [UNDER_GRANT_ALLOWLIST, OVER_GRANT_ALLOWLIST, WRITE_GRANT_ALLOWLIST]) {
    for (const [tool, entry] of Object.entries(list)) {
      assert.ok(Array.isArray(entry.roles) && entry.roles.length > 0, tool);
      for (const r of entry.roles) assert.ok(ROLES.includes(r), `${tool}: ${r}`);
      assert.ok(typeof entry.reason === 'string' && entry.reason.length > 20, tool);
    }
  }
});

// ── the handler scan ────────────────────────────────────────────────────

test('pathTemplate turns call paths into route shapes', () => {
  assert.equal(pathTemplate("'/actions'"), '/actions');
  assert.equal(pathTemplate('`/beacons/${beaconId}/versions`'), '/beacons/:p/versions');
  assert.equal(pathTemplate('`/goals${buildQs(params)}`'), '/goals');
  assert.equal(pathTemplate("`/projects/${id}/reports/velocity${qs ? `?${qs}` : ''}`"), '/projects/:p/reports/velocity');
  assert.equal(pathTemplate('path'), null);
});

test('the scan finds the routes real handlers call', () => {
  const calls = scanToolCalls(ROOT, loadCatalog(ROOT));
  const ids = (tool) => calls.get(tool).calls.map((c) => c.id).sort();
  assert.deepEqual(ids('bearing_periods'), ['bearing.period.list']);
  assert.deepEqual(ids('move_task'), ['bam.task.get', 'bam.task.move']);
  assert.deepEqual([...calls.get('move_task').methods].sort(), ['GET', 'POST']);
  assert.deepEqual(ids('get_burndown'), ['bam.sprint_report.get']);
  assert.deepEqual(ids('bam_task_count_by_phrase'), ['bam.task_analytic_count_by_phrase.list']);
});

test('calls the surface map does not list are reported', () => {
  const result = checkMcpToolGrants(ROOT);
  const move = result.unmappedCalls.find((u) => u.tool === 'move_task');
  assert.deepEqual(move?.ids, ['bam.task.get']);
});

// ── the rules on synthetic fixtures ─────────────────────────────────────

function fixture() {
  const meta = (id, extra = {}) => {
    const [app, resource, verb] = id.split('.');
    return { id, app, resource, verb, is_read: true, is_destructive: false, requires_superuser: false, ...extra };
  };
  const catalog = new Map(
    [
      meta('x.tool.read'),
      meta('x.route.list'),
      meta('x.route_other.list'),
      meta('x.tool.write', { is_read: false }),
      meta('x.route.create', { is_read: false }),
      meta('helpdesk.tool.count', { is_read: false }),
      meta('helpdesk.route.list'),
      meta('x.su_tool.list', { requires_superuser: true }),
      meta('x.tool.delete', { is_read: false, is_destructive: true }),
      meta('x.delete.query', { is_read: false }),
      meta('x.su_route.list', { requires_superuser: true }),
      meta('x.tool.find'),
    ].map((p) => [p.id, p]),
  );
  const all = (ids, value) => new Map(ids.map((id) => [id, value]));
  const ids = [...catalog.keys()];
  const defaults = {
    owner: all(ids, true),
    admin: all(ids, true),
    member: all(ids, true),
    viewer: all(ids, true),
    guest: all(ids, false),
  };
  for (const id of ['x.tool.read', 'x.tool.write', 'helpdesk.tool.count', 'x.su_tool.list', 'x.tool.delete', 'x.delete.query']) {
    defaults.viewer.set(id, false);
  }
  return { catalog, defaults };
}

const NONE = { under: {}, over: {}, write: {} };
const calls = (methods, ids = [], unresolved = []) => ({ methods: new Set(methods), calls: ids.map((id) => ({ id })), unresolved });

test('under-grant: a read-only tool that denies a role all its routes allow is a finding', () => {
  const { catalog, defaults } = fixture();
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list', 'x.route_other.list']]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual([...keys(r.under)], ['x_read:viewer']);
});

test('under-grant: no finding when one route also denies the role, or the handler issues a POST', () => {
  const { catalog, defaults } = fixture();
  defaults.viewer.set('x.route_other.list', false);
  const a = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list', 'x.route_other.list']]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual(a.under.findings, []);
  const b = fixture();
  const c = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list']]]),
    toolCalls: new Map([['x_read', calls(['POST'], ['x.route.list'])]]),
    catalog: b.catalog,
    defaults: b.defaults,
    allowlists: NONE,
  });
  assert.deepEqual(c.under.findings, []);
  assert.equal(c.checked, 0);
});

test('over-grant: a tool granted a role one of its route ids denies is a finding', () => {
  const { catalog, defaults } = fixture();
  defaults.viewer.set('x.route_other.list', false);
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_find', 'x.tool.find']]),
    toolToRest: new Map([['x_find', ['x.route.list', 'x.route_other.list']]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual(r.over.findings, [{ tool: 'x_find', id: 'x.tool.find', role: 'viewer', rest: ['x.route_other.list'] }]);
});

test('over-grant: a stricter route the handler calls counts even when the surface map does not list it', () => {
  const { catalog, defaults } = fixture();
  defaults.viewer.set('x.route_other.list', false);
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_find', 'x.tool.find']]),
    toolToRest: new Map([['x_find', ['x.route.list']]]),
    toolCalls: new Map([['x_find', calls(['GET'], ['x.route.list', 'x.route_other.list'])]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual(r.over.findings, [{ tool: 'x_find', id: 'x.tool.find', role: 'viewer', rest: ['x.route_other.list'] }]);
  assert.deepEqual(r.unmappedCalls, [{ tool: 'x_find', ids: ['x.route_other.list'] }]);
});

test('over-grant on the real tree sees routes only the handler scan finds', () => {
  const over = { ...OVER_GRANT_ALLOWLIST };
  delete over.search_everything;
  delete over.bench_summarize_dashboard;
  const result = checkMcpToolGrants(ROOT, { allowlists: { over } });
  const found = result.over.findings.map((f) => `${f.tool}:${f.role}:${f.rest.join(',')}`).sort();
  assert.deepEqual(found, [
    'bench_summarize_dashboard:viewer:bench.widget_query.create',
    'search_everything:guest:bam.visibility_can_access.create',
    'search_everything:viewer:bam.visibility_can_access.create',
  ]);
  // Neither route id is in the surface map for these tools.
  const rest = loadToolRestIds(ROOT);
  assert.ok(!(rest.get('search_everything') ?? []).includes('bam.visibility_can_access.create'));
  assert.ok(!(rest.get('bench_summarize_dashboard') ?? []).includes('bench.widget_query.create'));
});

test('tools whose block shows no HTTP call are listed', () => {
  const result = checkMcpToolGrants(ROOT);
  assert.ok(result.noCallsSeen.includes('account_view'), 'account_view calls through helpers');
  assert.ok(!result.noCallsSeen.includes('move_task'));
});

test('over-grant: a SuperUser-only route id does not count', () => {
  const { catalog, defaults } = fixture();
  for (const role of ROLES) defaults[role].set('x.su_route.list', false);
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_find', 'x.tool.find']]),
    toolToRest: new Map([['x_find', ['x.su_route.list']]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual(r.over.findings, []);
});

test('write grant: a non-GET handler, a destructive id or a write verb granted to Viewer or Guest is a finding', () => {
  const { catalog, defaults } = fixture();
  defaults.viewer.set('x.tool.find', true);
  defaults.guest.set('x.tool.find', true);
  defaults.viewer.set('x.delete.query', true);
  defaults.viewer.set('x.tool.delete', true);
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([
      ['x_find', 'x.tool.find'],
      ['x_query_delete', 'x.delete.query'],
      ['x_delete', 'x.tool.delete'],
    ]),
    toolToRest: new Map(),
    toolCalls: new Map([['x_find', calls(['GET', 'PATCH'])]]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual([...keys(r.write)].sort(), ['x_delete:viewer', 'x_find:guest', 'x_find:viewer', 'x_query_delete:viewer']);
  assert.match(r.write.findings.find((f) => f.tool === 'x_find').why, /handler issues PATCH/);
  assert.match(r.write.findings.find((f) => f.tool === 'x_delete').why, /id is destructive/);
});

test('idNamesWrite reads the verb in either id segment', () => {
  assert.equal(idNamesWrite('bam.task.move'), true);
  assert.equal(idNamesWrite('beacon.delete.query'), true);
  assert.equal(idNamesWrite('bearing.self.periods'), false);
  assert.equal(idNamesWrite('brief.list.comment'), false);
});

test('out of scope: helpdesk ids, SuperUser ids and unmapped read tools', () => {
  const { catalog, defaults } = fixture();
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([
      ['helpdesk_count', 'helpdesk.tool.count'],
      ['x_su', 'x.su_tool.list'],
      ['x_unmapped', 'x.tool.read'],
    ]),
    toolToRest: new Map([
      ['helpdesk_count', ['helpdesk.route.list']],
      ['x_su', ['x.route.list']],
    ]),
    catalog,
    defaults,
    allowlists: NONE,
  });
  assert.deepEqual(errorLines(r), []);
  assert.equal(r.checked, 0);
});

test('allowlisted findings are reported as allowed, and stale entries fail', () => {
  const { catalog, defaults } = fixture();
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list']]]),
    catalog,
    defaults,
    allowlists: {
      under: { x_read: { roles: ['viewer'], reason: 'route has a stricter check' }, x_gone: { roles: ['viewer'], reason: 'r' } },
      over: { x_old: { roles: ['guest'], reason: 'r' } },
      write: {},
    },
  });
  assert.deepEqual(r.under.findings, []);
  assert.deepEqual(r.under.allowed.map((a) => `${a.tool}:${a.role}`), ['x_read:viewer']);
  assert.deepEqual(r.under.stale, [{ tool: 'x_gone', role: 'viewer' }]);
  assert.deepEqual(r.over.stale, [{ tool: 'x_old', role: 'guest' }]);
  assert.equal(errorLines(r).filter((e) => e.includes('no longer matches')).length, 2);
});

test('unmapped and unresolved calls are reported without failing', () => {
  const { catalog, defaults } = fixture();
  const r = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list']]]),
    toolCalls: new Map([['x_read', calls(['GET'], ['x.route.list', 'x.route_other.list'], ['GET api:path'])]]),
    catalog,
    defaults,
    allowlists: { under: { x_read: { roles: ['viewer'], reason: 'route has a stricter check' } }, over: {}, write: {} },
  });
  assert.deepEqual(r.unmappedCalls, [{ tool: 'x_read', ids: ['x.route_other.list'] }]);
  assert.deepEqual(r.unresolvedCalls, [{ tool: 'x_read', calls: ['GET api:path'] }]);
  assert.deepEqual(errorLines(r), []);
});
