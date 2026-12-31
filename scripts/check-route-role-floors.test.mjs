// Tests for check-route-role-floors.mjs. Run: node --test scripts/check-route-role-floors.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSource, scanRepo, evaluate, loadAllowlist, routeKey, ROLE_GUARDS } from './check-route-role-floors.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const wrap = (body) => `export default async function r(fastify) {\n${body}\n}\n`;

function only(src) {
  const routes = scanSource(src);
  assert.equal(routes.length, 1, `expected one route, got ${JSON.stringify(routes)}`);
  return routes[0];
}

test('a write gated only by requireCan fails', () => {
  const r = only(wrap(`  fastify.post('/items', { preHandler: [requireAuth, fastify.requireCan('bin.asset.create')] }, h);`));
  assert.equal(r.method, 'POST');
  assert.equal(r.path, '/items');
  assert.equal(r.guard, null);
});

test('a write gated only by requireScope, or by shadowOnly and requireScope, fails', () => {
  assert.equal(only(wrap(`  fastify.patch('/x/:id', { preHandler: [requireAuth, requireScope('read_write')] }, h);`)).guard, null);
  assert.equal(
    only(wrap(`  fastify.delete('/x/:id', { preHandler: [requireAuth, shadowOnly('a.b.delete'), requireScope('read_write')] }, h);`)).guard,
    null,
  );
});

test('requireOrgRole at viewer or higher next to requireCan passes', () => {
  for (const role of ['viewer', 'member', 'admin', 'owner']) {
    const r = only(
      wrap(`  fastify.put('/x', { preHandler: [requireAuth, requireOrgRole('${role}'), fastify.requireCan('a.b.update')] }, h);`),
    );
    assert.equal(r.guard, 'role', role);
  }
});

test("requireOrgRole('guest') is not a floor", () => {
  const r = only(wrap(`  fastify.post('/x', { preHandler: [requireAuth, requireOrgRole('guest'), fastify.requireCan('a.b.c')] }, h);`));
  assert.equal(r.guard, null);
});

test('a listed role guard passes, called or passed by name', () => {
  assert.ok(ROLE_GUARDS.requireBoardEditAccess);
  assert.equal(
    only(wrap(`  fastify.patch('/b/:id', { preHandler: [requireAuth, requireBoardEditAccess(), shadowOnly('board.board.update')] }, h);`)).guard,
    'role',
  );
  assert.equal(
    only(wrap(`  fastify.post('/c/:id/pins', { preHandler: [requireAuth, requireScope('read_write'), requireChannelAdmin] }, h);`)).guard,
    'role',
  );
});

test('a resource lookup guard that checks only the org is not a role guard', () => {
  const r = only(wrap(`  fastify.post('/g/:id/w', { preHandler: [requireAuth, fastify.requireCan('x.y.create'), requireGoalAccess()] }, h);`));
  assert.equal(r.guard, null);
});

test('a role check in the handler passes', () => {
  const cases = [
    `if (!isOrgAdminOrOwner(request.user)) return reply.status(403).send({});`,
    `if (!hasOrgRole(request.user, 'member')) return reply.status(403).send({});`,
    `if (request.user.role !== 'admin') return reply.status(403).send({});`,
    `if (!['owner', 'admin'].includes(user.role)) return reply.status(403).send({});`,
    `if (!request.user.is_superuser) return reply.status(403).send({});`,
  ];
  for (const check of cases) {
    const r = only(
      wrap(`  fastify.post('/x', { preHandler: [requireAuth, requireScope('admin')] }, async (request, reply) => {\n    ${check}\n  });`),
    );
    assert.equal(r.guard, 'handler', check);
  }
});

test('a role check in a same-file helper the handler calls passes', () => {
  const src = `function canManage(u) { return u.role === 'admin' || u.role === 'owner'; }
${wrap(`  fastify.delete('/x/:id', { preHandler: [requireAuth, requireScope('read_write')] }, async (request, reply) => {
    if (!canManage(request.user)) return reply.status(403).send({});
  });`)}`;
  assert.equal(only(src).guard, 'handler');
});

test("a channel membership's role is not the caller's org role", () => {
  const r = only(
    wrap(`  fastify.post('/x', { preHandler: [requireAuth, requireScope('read_write')] }, async (request, reply) => {
    if (membership.role === 'owner') return reply.send({});
  });`),
  );
  assert.equal(r.guard, null);
});

test('requireInternalSecret passes (a peer service is the caller)', () => {
  const r = only(wrap(`  fastify.post('/internal/x', { preHandler: [requireInternalSecret, requireScope('admin')] }, h);`));
  assert.equal(r.guard, 'internal');
});

test('GET routes, writes with no permission gate, and WebSocket routes are not checked', () => {
  const src = wrap(`
  fastify.get('/x', { preHandler: [requireAuth, fastify.requireCan('a.b.list')] }, h);
  fastify.post('/y', { preHandler: [requireAuth] }, h);
  fastify.get('/ws', { websocket: true, preHandler: [requireAuth] }, (s) => {});`);
  assert.deepEqual(scanSource(src), []);
});

test('a covering addHook with a role floor passes', () => {
  const src = wrap(`  fastify.addHook('preHandler', requireOrgRole('member'));
  fastify.post('/x', { preHandler: [fastify.requireCan('a.b.create')] }, h);`);
  assert.equal(only(src).guard, 'role');
});

test('text in comments is not taken for a floor', () => {
  const src = wrap(`  // requireOrgRole('admin')
  fastify.post('/x', { preHandler: [requireAuth, /* requireOrgRole('admin') */ fastify.requireCan('a.b.c')] }, async () => {
    // if (!isOrgAdminOrOwner(request.user)) return;
    return {};
  });`);
  assert.equal(only(src).guard, null);
});
test('evaluate: allowlisted routes pass, stale and unexplained entries are reported', () => {
  const routes = [
    { app: 'a-api', file: 'f.ts', method: 'POST', path: '/x', line: 1, guard: null },
    { app: 'a-api', file: 'f.ts', method: 'POST', path: '/y', line: 2, guard: null },
    { app: 'a-api', file: 'f.ts', method: 'POST', path: '/z', line: 3, guard: 'role' },
  ];
  const res = evaluate(routes, {
    entries: [
      { file: 'f.ts', method: 'POST', path: '/x', reason: 'deferred' },
      { file: 'f.ts', method: 'POST', path: '/z', reason: 'now has a floor' },
      { file: 'f.ts', method: 'POST', path: '/y', reason: ' ' },
    ],
  });
  assert.deepEqual(res.failing.map(routeKey), []);
  assert.deepEqual(res.stale.map(routeKey), ['f.ts POST /z']);
  assert.deepEqual(res.unexplained.map(routeKey), ['f.ts POST /y']);
});

test('scope: every *-api routes file, not apps/api or tests', () => {
  const route = wrap(`  fastify.post('/x', { preHandler: [requireAuth, fastify.requireCan('a.b.c')] }, h);`);
  const root = mkdtempSync(join(tmpdir(), 'role-floors-'));
  try {
    for (const rel of [
      'apps/bin-api/src/routes/a.routes.ts',
      'apps/helpdesk-api/src/routes/b.routes.ts',
      'apps/api/src/routes/c.routes.ts',
      'apps/bin-api/src/routes/a.routes.test.ts',
      'apps/bin-api/test/d.routes.ts',
    ]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), route);
    }
    const files = scanRepo(root).map((r) => r.file).sort();
    assert.deepEqual(files, ['apps/bin-api/src/routes/a.routes.ts', 'apps/helpdesk-api/src/routes/b.routes.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('this repo: every checked write has a role check or a reasoned allowlist entry, and no entry is stale', () => {
  const res = evaluate(scanRepo(REPO), loadAllowlist(REPO));
  assert.deepEqual(res.failing.map(routeKey), []);
  assert.deepEqual(res.stale.map(routeKey), []);
  assert.deepEqual(res.unexplained.map(routeKey), []);
});

test('this repo: every Bin, Blip and Bench write and the Bearing key-result writes have a role floor', () => {
  const routes = scanRepo(REPO).filter(
    (r) => ['bin-api', 'blip-api', 'bench-api'].includes(r.app) || r.file === 'apps/bearing-api/src/routes/key-results.ts',
  );
  assert.ok(routes.length >= 40, `expected the Bin, Blip, Bench and key-result writes, got ${routes.length}`);
  for (const r of routes) assert.equal(r.guard, 'role', `${routeKey(r)} has ${r.guard}`);
});
