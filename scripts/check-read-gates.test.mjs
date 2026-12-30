// Tests for check-read-gates.mjs. Run: node --test scripts/check-read-gates.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scanSource,
  scanRepo,
  findRouteFiles,
  evaluate,
  loadAllowlist,
  routeKey,
} from './check-read-gates.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function only(src) {
  const routes = scanSource(src);
  assert.equal(routes.length, 1, `expected one route, got ${JSON.stringify(routes)}`);
  return routes[0];
}

const wrap = (body) => `export default async function r(fastify) {\n${body}\n}\n`;

test('a read route that only checks login is ungated', () => {
  const r = only(wrap(`  fastify.get('/invoices', { preHandler: [requireAuth] }, async () => ({}));`));
  assert.equal(r.method, 'GET');
  assert.equal(r.path, '/invoices');
  assert.equal(r.gate, null);
});

test('a read route with no options at all is ungated', () => {
  assert.equal(only(wrap(`  fastify.get('/x', async () => ({}));`)).gate, null);
});

test('shadowOnly logs and never blocks, so it is not a gate', () => {
  const r = only(wrap(`  fastify.get('/x', { preHandler: [requireAuth, shadowOnly('bill.invoice.list')] }, h);`));
  assert.equal(r.gate, null);
});

test('requireCan with shadowOnly: true is not a gate', () => {
  const r = only(
    wrap(`  fastify.get('/x', { preHandler: [requireAuth, fastify.requireCan('a.b.c', { shadowOnly: true })] }, h);`),
  );
  assert.equal(r.gate, null);
});

test('an enforced requireCan gates the route', () => {
  const r = only(wrap(`  fastify.get('/x', { preHandler: [requireAuth, fastify.requireCan('bill.invoice.list')] }, h);`));
  assert.equal(r.gate, 'requireCan');
});

test('requireOrgRole gates the route', () => {
  const r = only(wrap(`  fastify.get('/x', { preHandler: [requireAuth, requireOrgRole('viewer')] }, h);`));
  assert.equal(r.gate, 'role');
});

test('a gate reached through a same-file preHandler helper counts', () => {
  const src = wrap(`
  const adminPreHandler = (permission: string) => [
    requireAuth,
    requireOrgRole('admin'),
    fastify.requireCan(permission),
  ];
  const settingsPreHandler = adminPreHandler;
  fastify.get('/settings', { preHandler: settingsPreHandler('x.setting.list') }, h);`);
  // The role gate is reported: it holds whatever the enforcement mode.
  assert.equal(only(src).gate, 'role');
});

test('requireCan alone is reported as requireCan, so the enforce-mode dependency is counted', () => {
  const src = wrap(`
  fastify.get('/a', { preHandler: [requireAuth, fastify.requireCan('a.b.list')] }, h);
  fastify.get('/b', { preHandler: [requireAuth, requireOrgRole('viewer'), fastify.requireCan('a.b.list')] }, h);`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate]),
    [['/a', 'requireCan'], ['/b', 'role']],
  );
});

test('generic type arguments with semicolons and a multi-line call are parsed', () => {
  const src = wrap(`
  fastify.get<{ Params: { ref: string }; Querystring: { thumb?: string } }>(
    '/captures/:ref/url',
    { preHandler: [requireAuth, fastify.requireCan('blip.entry.read')] },
    async (request, reply) => {
      const m = /\\)(/.test('x');
      return reply.send({ m });
    },
  );`);
  const r = only(src);
  assert.equal(r.path, '/captures/:ref/url');
  assert.equal(r.gate, 'requireCan');
});

test('route() with a GET method is scanned; writes are not', () => {
  const src = wrap(`
  fastify.route({ method: ['GET', 'HEAD'], url: '/feed', preHandler: [requireAuth], handler: h });
  fastify.route({ method: 'POST', url: '/feed', preHandler: [requireAuth], handler: h });
  fastify.post('/items', { preHandler: [requireAuth] }, h);
  fastify.delete('/items/:id', { preHandler: [requireAuth] }, h);`);
  const routes = scanSource(src);
  assert.deepEqual(
    routes.map((r) => [r.method, r.path, r.gate]),
    [['GET', '/feed', null]],
  );
});

test('a public or self annotation directly above the route counts, with its reason', () => {
  const src = wrap(`
  // GET /public/review/:token
  // read-gate: public the path token is the credential
  fastify.get('/public/review/:token', h);
  // read-gate: self returns only the caller's own preferences
  fastify.get('/me/preferences', { preHandler: [requireAuth] }, h);`);
  const [a, b] = scanSource(src);
  assert.equal(a.gate, 'annotated:public');
  assert.equal(a.annotation.reason, 'the path token is the credential');
  assert.equal(b.gate, 'annotated:self');
});

test('an annotation with no reason, or one separated by code, does not count', () => {
  const src = wrap(`
  // read-gate: public
  fastify.get('/a', h);
  // read-gate: public token route
  const x = 1;
  fastify.get('/b', h);`);
  const [a, b] = scanSource(src);
  assert.equal(a.gate, null);
  assert.equal(a.annotation.invalid, 'annotation has no reason');
  assert.equal(b.gate, null);
  assert.equal(b.annotation, null);
});

test('text in comments and strings is not taken for a gate or a route', () => {
  const src = wrap(`
  const doc = "fastify.get('/fake', h)";
  fastify.get(
    '/x',
    { preHandler: [requireAuth /* fastify.requireCan('a.b.c') */] },
    h,
  );`);
  const r = only(src);
  assert.equal(r.path, '/x');
  assert.equal(r.gate, null);
});

test('a role gate whose lowest role is guest is not a read gate', () => {
  const r = only(wrap(`  fastify.get('/x', { preHandler: [requireAuth, requireOrgRole('guest')] }, h);`));
  assert.equal(r.gate, null);
  // Guest alongside a stricter gate: the stricter one decides.
  const both = only(
    wrap(`  fastify.get('/x', { preHandler: [requireAuth, requireOrgRole('guest'), requireOrgRole('member')] }, h);`),
  );
  assert.equal(both.gate, 'role');
});

test('a role gate with a role the guard cannot read is not a read gate', () => {
  const r = only(wrap(`  fastify.get('/x', { preHandler: [requireAuth, requireOrgRole(minRole)] }, h);`));
  assert.equal(r.gate, null);
});

test('a gate named outside preHandler/onRequest/preValidation does not count', () => {
  const src = wrap(`
  const rateLimit = { max: 5, keyGenerator: requireOrgRole('member') };
  const schemaGate = fastify.requireCan('a.b.c');
  fastify.get('/x', { preHandler: [requireAuth], config: { rateLimit }, schema: { description: schemaGate } }, h);`);
  assert.equal(only(src).gate, null);
});

test('hook options held in a same-file constant or spread are read', () => {
  const src = wrap(`
  const readOpts = { preHandler: [requireAuth, requireOrgRole('viewer')] };
  const withCan = { onRequest: [fastify.requireCan('a.b.c')] };
  fastify.get('/a', readOpts, h);
  fastify.get('/b', { ...withCan, config: {} }, h);
  const preHandler = [requireAuth, requireOrgRole('viewer')];
  fastify.get('/c', { preHandler }, h);`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate]),
    [['/a', 'role'], ['/b', 'requireCan'], ['/c', 'role']],
  );
});

test('a path held in a same-file constant or template is resolved', () => {
  const src = wrap(`
  const BASE = '/v1/things';
  const ONE = \`\${BASE}/:id\`;
  fastify.get(BASE, { preHandler: [requireAuth] }, h);
  fastify.get(ONE, { preHandler: [requireAuth, requireOrgRole('viewer')] }, h);
  fastify.get('', { preHandler: [requireAuth] }, h);`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate, r.unrecognized ?? false]),
    [['/v1/things', null, false], ['/v1/things/:id', 'role', false], ['', null, false]],
  );
});

test('a read route whose path the guard cannot resolve is unrecognized, not skipped', () => {
  const src = wrap(`
  fastify.get(pathFromConfig(), { preHandler: [requireAuth] }, h);
  fastify.get(\`/x/\${dynamic}\`, { preHandler: [requireAuth] }, h);
  fastify.route({ method: 'GET', url: computeUrl(), preHandler: [requireAuth], handler: h });
  fastify.route({ method: verbs, url: '/y', preHandler: [requireAuth], handler: h });
  fastify.route({ method: 'POST', url: computeUrl(), handler: h });
  fastify.post(pathFromConfig(), { preHandler: [requireAuth] }, h);
  cache.get(key, fallback);
  request.headers.get('x-id');`);
  const routes = scanSource(src);
  assert.deepEqual(
    routes.map((r) => [r.method, r.unrecognized ?? false]),
    [['GET', true], ['GET', true], ['ROUTE', true], ['ROUTE', true]],
  );
  const res = evaluate(
    routes.map((r) => ({ app: 'x-api', file: 'f.ts', ...r })),
    { entries: routes.map((r) => ({ file: 'f.ts', method: r.method, path: r.path, reason: 'pending' })) },
  );
  assert.equal(res.unresolved.length, 4, 'the allowlist never admits an unrecognized route');
  assert.equal(res.failing.length, 0);
});

test('a hook on the plugin instance covers that function\'s routes on that instance', () => {
  const src = wrap(`
  fastify.addHook('preHandler', requireOrgRole('viewer'));
  fastify.get('/a', { preHandler: [requireAuth] }, h);`);
  assert.equal(only(src).gate, 'file-hook');
});

test('a hook in a nested register scope does not cover routes outside it', () => {
  const src = wrap(`
  fastify.register(async (scoped) => {
    scoped.addHook('preHandler', requireOrgRole('member'));
    scoped.get('/a', { preHandler: [requireAuth] }, h);
  });
  fastify.get('/b', { preHandler: [requireAuth] }, h);`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate]),
    [['/a', 'file-hook'], ['/b', null]],
  );
});

test('a hook with a guest gate, or on another instance, covers nothing', () => {
  const src = wrap(`
  fastify.addHook('preHandler', requireOrgRole('guest'));
  other.addHook('preHandler', requireOrgRole('member'));
  fastify.get('/a', { preHandler: [requireAuth] }, h);`);
  assert.equal(only(src).gate, null);
});

test('a service-to-service route checked by the internal secret is gated', () => {
  const src = wrap(`
  fastify.get('/internal/a', { preHandler: [requireInternalSecret] }, h);
  fastify.get('/internal/b', async (request, reply) => {
    if (!(await requireInternalSecret(request, reply))) return;
    return reply.send({});
  });
  fastify.get('/internal/c', async (request, reply) => {
    const row = await load();
    if (!(await requireInternalSecret(request, reply))) return;
    return reply.send(row);
  });`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate]),
    [['/internal/a', 'internal'], ['/internal/b', 'internal'], ['/internal/c', null]],
  );
});

test('a WebSocket route needs a role or permission check that closes with 4003', () => {
  const open = wrap(`  fastify.get('/ws', { websocket: true, preHandler: [requireAuth] }, (socket, request) => {
    socket.on('message', () => {});
  });`);
  const r = only(open);
  assert.equal(r.method, 'WS');
  assert.equal(r.gate, null);

  const gated = wrap(`  fastify.get('/ws', { websocket: true, preHandler: [requireAuth] }, (socket, request) => {
    if (!hasOrgRole(request.user, 'viewer')) {
      socket.close(WS_CLOSE.NOT_A_MEMBER, WS_REASON_NOT_A_MEMBER);
      return;
    }
  });`);
  assert.equal(only(gated).gate, 'ws-handler');

  // A check that never closes with the contract code does not count.
  const noClose = wrap(`  fastify.get('/ws', { websocket: true }, (socket, request) => {
    if (!hasOrgRole(request.user, 'viewer')) socket.close(1008);
  });`);
  assert.equal(only(noClose).gate, null);

  // A guest-level role check refuses nobody, so it does not count.
  const guestCheck = wrap(`  fastify.get('/ws', { websocket: true }, (socket, request) => {
    if (!hasOrgRole(request.user, 'guest')) socket.close(4003, 'nope');
  });`);
  assert.equal(only(guestCheck).gate, null);
});

test('a WebSocket route gated by the shared socket permission helpers counts', () => {
  // socketPermitted checks the permission and closes 4003 itself.
  const permitted = wrap(`  fastify.get('/ws', { websocket: true }, async (socket, request) => {
    const ok = await socketPermitted(socket, cfg, { user_id: request.user.id, permission_id: 'brief.document.get' });
    if (!ok) return;
  });`);
  assert.equal(only(permitted).gate, 'ws-handler');

  // A checkPermission decision closed through wsRefusalForPermissionCheck.
  const refusal = wrap(`  fastify.get('/ws', { websocket: true }, (socket, request) => {
    void fastify.checkPermission(request, 'bin.asset.list').then((check) => {
      const refused = wsRefusalForPermissionCheck(check);
      if (refused) socket.close(refused.code, refused.reason);
    });
  });`);
  assert.equal(only(refusal).gate, 'ws-handler');

  // A checkPermission whose answer never closes the socket does not count.
  const unused = wrap(`  fastify.get('/ws', { websocket: true }, async (socket, request) => {
    await fastify.checkPermission(request, 'bin.asset.list');
  });`);
  assert.equal(only(unused).gate, null);
});

test('a WebSocket handler passed by name is read from its same-file definition', () => {
  const src = wrap(`  const connectionHandler = async (socket, request) => {
    if (!(await socketPermitted(socket, cfg, check))) return;
  };
  const openHandler = async (socket) => {
    socket.on('message', () => {});
  };
  fastify.get('/ws', { websocket: true }, connectionHandler);
  fastify.get('/ws/open', { websocket: true }, openHandler);`);
  assert.deepEqual(
    scanSource(src).map((r) => [r.path, r.gate]),
    [['/ws', 'ws-handler'], ['/ws/open', null]],
  );

  // Only the named definition is read: a helper it calls is not followed.
  const indirect = wrap(`  const gate = async (socket) => {
    if (!(await socketPermitted(socket, cfg, check))) return false;
    return true;
  };
  const connectionHandler = async (socket) => {
    await gate(socket);
  };
  fastify.get('/ws', { websocket: true }, connectionHandler);`);
  assert.equal(only(indirect).gate, null);
});

function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'read-gates-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

test('scope: satellite route files and WebSocket files; not Bam, helpdesk-api or tests', () => {
  const route = wrap(`  fastify.get('/x', { preHandler: [requireAuth] }, h);`);
  const ws = wrap(`  fastify.get('/ws', { websocket: true }, (s) => {});`);
  const root = fakeRepo({
    'apps/bill-api/src/routes/invoices.routes.ts': route,
    'apps/bill-api/src/routes/nested/deep.routes.ts': route,
    'apps/bill-api/src/routes/invoices.routes.test.ts': route,
    'apps/bill-api/src/services/invoice.service.ts': route,
    'apps/board-api/src/ws/handler.ts': ws,
    'apps/api/src/routes/tasks.routes.ts': route,
    'apps/helpdesk-api/src/routes/agent.routes.ts': route,
    'apps/frontend/src/routes/page.ts': route,
  });
  try {
    const files = findRouteFiles(root)
      .map((f) => f.file.slice(root.length + 1).replace(/\\/g, '/'))
      .sort();
    assert.deepEqual(files, [
      'apps/bill-api/src/routes/invoices.routes.ts',
      'apps/bill-api/src/routes/nested/deep.routes.ts',
      'apps/board-api/src/ws/handler.ts',
    ]);
    const routes = scanRepo(root);
    assert.deepEqual(
      routes.map((r) => `${r.app} ${r.method} ${r.path}`).sort(),
      ['bill-api GET /x', 'bill-api GET /x', 'board-api WS /ws'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the allowlist admits listed routes and reports stale and unexplained entries', () => {
  const routes = [
    { app: 'bill-api', file: 'apps/bill-api/src/routes/a.ts', method: 'GET', path: '/a', gate: null },
    { app: 'bill-api', file: 'apps/bill-api/src/routes/a.ts', method: 'GET', path: '/b', gate: null },
    { app: 'bill-api', file: 'apps/bill-api/src/routes/a.ts', method: 'GET', path: '/c', gate: 'requireCan' },
  ];
  const allowlist = {
    entries: [
      { file: 'apps/bill-api/src/routes/a.ts', method: 'GET', path: '/a', reason: 'pending read-gate batch' },
      // Now gated: stale.
      { file: 'apps/bill-api/src/routes/a.ts', method: 'GET', path: '/c', reason: 'pending read-gate batch' },
      { file: 'apps/bill-api/src/routes/gone.ts', method: 'GET', path: '/z', reason: '' },
    ],
  };
  const res = evaluate(routes, allowlist);
  assert.deepEqual(res.failing.map((r) => r.path), ['/b']);
  assert.deepEqual(res.stale.map((e) => e.path).sort(), ['/c', '/z']);
  assert.deepEqual(res.unexplained.map((e) => e.path), ['/z']);
});

test('this repo: every satellite read is gated, annotated or on the allowlist, and no entry is stale', () => {
  const routes = scanRepo(REPO);
  const res = evaluate(routes, loadAllowlist(REPO));
  assert.deepEqual(res.failing.map(routeKey), []);
  assert.deepEqual(res.stale.map(routeKey), []);
  assert.deepEqual(res.unexplained.map(routeKey), []);
  assert.deepEqual(res.invalidNotes.map(routeKey), []);
});

test('this repo: every Blueprint read and socket is gated by the org role', () => {
  const blueprint = scanRepo(REPO).filter((r) => r.app === 'blueprint-api');
  assert.ok(blueprint.length >= 10, `expected the Blueprint read routes, got ${blueprint.length}`);
  for (const r of blueprint) {
    assert.ok(r.gate === 'role' || r.gate === 'ws-handler', `${routeKey(r)} is gated by ${r.gate}`);
  }
});
