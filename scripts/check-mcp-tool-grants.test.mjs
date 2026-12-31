// Tests for scripts/check-mcp-tool-grants.mjs.
// Run: node --test scripts/check-mcp-tool-grants.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALLOWLIST, checkMcpToolGrants, evaluateMcpToolGrants, loadToolRestIds } from './check-mcp-tool-grants.mjs';
import { ROLES } from './lib/permission-grants-model.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIX = '0423_permissions_read_only_mcp_tools_match_their_routes.sql';

test('the committed tree passes', () => {
  const { findings, stale, problems, checked } = checkMcpToolGrants(ROOT);
  assert.deepEqual(problems, []);
  assert.deepEqual(findings, []);
  assert.deepEqual(stale, []);
  assert.ok(checked > 100, `expected many read-only tools to be checked, got ${checked}`);
});

test(`without ${FIX} the check fails on the tools it fixes`, () => {
  const { findings } = checkMcpToolGrants(ROOT, { exclude: [FIX] });
  const got = new Set(findings.map((f) => `${f.tool}:${f.role}`));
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
    'list_members:viewer',
    'list_members:member',
    'bam_list_phases:guest',
    'list_sprints:guest',
  ]) {
    assert.ok(got.has(key), `expected a finding for ${key}`);
  }
  assert.equal(findings.length, 29);
});

test('the REST id map is read from the generated file', () => {
  const rest = loadToolRestIds(ROOT);
  assert.deepEqual(rest.get('bearing_periods'), ['bearing.period.list']);
  assert.deepEqual([...rest.get('bolt_events')].sort(), ['bolt.event.get', 'bolt.event.list']);
});

test('every allowlist entry names roles and a reason', () => {
  for (const [tool, entry] of Object.entries(ALLOWLIST)) {
    assert.ok(Array.isArray(entry.roles) && entry.roles.length > 0, tool);
    for (const r of entry.roles) assert.ok(ROLES.includes(r), `${tool}: ${r}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.length > 20, tool);
  }
});

// Synthetic fixtures for the rule itself.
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
  for (const id of ['x.tool.read', 'x.tool.write', 'helpdesk.tool.count', 'x.su_tool.list', 'x.tool.delete']) {
    defaults.viewer.set(id, false);
  }
  return { catalog, defaults };
}

test('a read-only tool that denies a role all its routes allow is a finding', () => {
  const { catalog, defaults } = fixture();
  const { findings } = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list', 'x.route_other.list']]]),
    catalog,
    defaults,
    allowlist: {},
  });
  assert.deepEqual(findings.map((f) => `${f.tool}:${f.role}`), ['x_read:viewer']);
});

test('no finding when one route also denies the role', () => {
  const { catalog, defaults } = fixture();
  defaults.viewer.set('x.route_other.list', false);
  const { findings } = evaluateMcpToolGrants({
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list', 'x.route_other.list']]]),
    catalog,
    defaults,
    allowlist: {},
  });
  assert.deepEqual(findings, []);
});

test('write tools, helpdesk ids, SuperUser ids, destructive ids and unmapped tools are out of scope', () => {
  const { catalog, defaults } = fixture();
  const { findings, checked } = evaluateMcpToolGrants({
    toolToPermission: new Map([
      ['x_write', 'x.tool.write'],
      ['helpdesk_count', 'helpdesk.tool.count'],
      ['x_su', 'x.su_tool.list'],
      ['x_delete', 'x.tool.delete'],
      ['x_unmapped', 'x.tool.read'],
    ]),
    toolToRest: new Map([
      ['x_write', ['x.route.create']],
      ['helpdesk_count', ['helpdesk.route.list']],
      ['x_su', ['x.route.list']],
      ['x_delete', ['x.route.list']],
    ]),
    catalog,
    defaults,
    allowlist: {},
  });
  assert.deepEqual(findings, []);
  assert.equal(checked, 0);
});

test('an allowlisted role is reported as allowed, and a stale entry fails', () => {
  const { catalog, defaults } = fixture();
  const args = {
    toolToPermission: new Map([['x_read', 'x.tool.read']]),
    toolToRest: new Map([['x_read', ['x.route.list']]]),
    catalog,
    defaults,
    allowlist: { x_read: { roles: ['viewer'], reason: 'route has a stricter check' }, x_gone: { roles: ['viewer'], reason: 'r' } },
  };
  const { findings, allowed, stale } = evaluateMcpToolGrants(args);
  assert.deepEqual(findings, []);
  assert.deepEqual(allowed.map((a) => `${a.tool}:${a.role}`), ['x_read:viewer']);
  assert.deepEqual(stale, [{ tool: 'x_gone', role: 'viewer' }]);
});
