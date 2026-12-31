// Tests for check-internal-route-exposure.mjs.
// Run: node --test scripts/check-internal-route-exposure.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NGINX_CONFIGS,
  classifyRoutes,
  evaluateExposure,
  joinPath,
  parseNginx,
  samplePath,
  scanRoutes,
  selectLocation,
  serverLocations,
} from './check-internal-route-exposure.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'internal-exposure-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const route = (app, method, path, kind = 'internal') => ({ app, method, path, file: 'x.ts', line: 1, gate: null, kind });

function conf(locations) {
  return `server {\n    listen 80;\n${locations}\n}\n`;
}

const BOOK_PROXY = `
    location /book/api/ {
        proxy_pass http://book-api:4012/;
        proxy_set_header Host $host;
    }`;

// ─── Route scan ─────────────────────────────────────────────────────────

test('scanRoutes: paths, methods and internal-secret gates', () => {
  const src = [
    "import { requireAuth } from '../plugins/auth.js';",
    'export default async function r(fastify: FastifyInstance) {',
    "  fastify.post('/internal/a', { preHandler: [requireInternalSecret] }, async (req, reply) => {});",
    "  fastify.get(\n    '/internal/b/:id',\n    async (request, reply) => {\n      if (!(await requireInternalSecret(request, reply))) return;\n    },\n  );",
    "  fastify.post('/events/ingest', { config: {}, preHandler: [requireServiceAuth] }, handler);",
    "  fastify.get('/internal/c', { preHandler: [requireAuth] }, async () => ({}));",
    "  fastify.route({ method: ['GET', 'POST'], url: '/internal/d', preHandler: requireInternalAuth, handler });",
    '  // fastify.post(\'/internal/commented\', async () => {});',
    "  const r2 = await client.get('/internal/client-call', { headers });",
    "  const v = headers.get('x');",
    '}',
  ].join('\n');
  const got = scanRoutes(src).map((r) => `${r.method} ${r.path} ${r.gate ?? '-'}`);
  assert.deepEqual(got, [
    'POST /internal/a requireInternalSecret',
    'GET /internal/b/:id requireInternalSecret',
    'POST /events/ingest requireServiceAuth',
    'GET /internal/c -',
    'GET /internal/d requireInternalAuth',
    'POST /internal/d requireInternalAuth',
  ]);
});

test('scanRoutes: a file-level addHook gate covers every route in the file', () => {
  const src = [
    'export default async function r(app: FastifyInstance) {',
    "  app.addHook('onRequest', requireInternalSecret);",
    "  app.post('/sync', async () => ({}));",
    '}',
  ].join('\n');
  assert.deepEqual(scanRoutes(src).map((r) => r.gate), ['requireInternalSecret']);
});

test('joinPath and samplePath', () => {
  assert.equal(joinPath('/v1', '/internal/x'), '/v1/internal/x');
  assert.equal(joinPath('/internal/helpdesk', '/tasks'), '/internal/helpdesk/tasks');
  assert.equal(joinPath('', '/x'), '/x');
  assert.equal(samplePath('/v1/internal/events/:id/cancel'), '/v1/internal/events/x/cancel');
});

test('classifyRoutes: register prefixes, the public list, stale entries', () => {
  const root = fakeRepo({
    'apps/alpha-api/src/server.ts': [
      "import internalRoutes from './routes/internal.routes.js';",
      "import { pageRoutes } from './routes/pages.routes.js';",
      "await fastify.register(internalRoutes, { prefix: '/v1' });",
      'await fastify.register(pageRoutes);',
    ].join('\n'),
    'apps/alpha-api/src/routes/internal.routes.ts': [
      'export default async function r(fastify: FastifyInstance) {',
      "  fastify.post('/internal/sync', { preHandler: [requireInternalSecret] }, async () => ({}));",
      "  fastify.get('/internal/queue', { preHandler: [requireAuth] }, async () => ({}));",
      "  fastify.get('/tasks', { preHandler: [requireAuth] }, async () => ({}));",
      '}',
    ].join('\n'),
    'apps/alpha-api/src/routes/pages.routes.ts':
      "export async function pageRoutes(fastify) { fastify.post('/hook', { preHandler: [requireServiceAuth] }, h); }",
    'apps/alpha-api/src/routes/orphan.routes.ts':
      "export default async function o(fastify) { fastify.post('/internal/lost', async () => ({})); }",
    'apps/alpha/src/main.tsx': "fetch('/alpha/api/v1/internal/queue')",
  });
  try {
    const { routes, problems } = classifyRoutes(root, {
      publicRoutes: {
        'alpha-api GET /v1/internal/queue': 'SPA queue page; requireAuth',
        'alpha-api GET /v1/internal/gone': 'route removed',
      },
      declared: [],
    });
    const got = routes.map((r) => `${r.kind} ${r.method} ${r.path}`).sort();
    assert.deepEqual(got, [
      'internal POST /hook',
      'internal POST /v1/internal/sync',
      'public GET /v1/internal/queue',
    ]);
    assert.equal(problems.length, 2);
    assert.match(problems.join('\n'), /orphan\.routes\.ts:1: POST \/internal\/lost .*prefix is unknown/);
    assert.match(problems.join('\n'), /"alpha-api GET \/v1\/internal\/gone" matches no route/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classifyRoutes: a public entry whose route has the internal gate fails', () => {
  const root = fakeRepo({
    'apps/alpha-api/src/server.ts':
      "fastify.post('/internal/x', { preHandler: [requireInternalSecret] }, async () => ({}));",
  });
  try {
    const { problems } = classifyRoutes(root, { publicRoutes: { 'alpha-api POST /internal/x': 'r' }, declared: [] });
    assert.match(problems.join('\n'), /listed as public but is gated by requireInternalSecret/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classifyRoutes: a declared raw-http route must still match its file', () => {
  const root = fakeRepo({ 'apps/mcp-server/src/server.ts': "if (url.pathname === '/other') {}" });
  try {
    const { problems } = classifyRoutes(root, {
      publicRoutes: {},
      declared: [
        { app: 'mcp-server', method: 'POST', path: '/tools/call', file: 'apps/mcp-server/src/server.ts', marker: /'\/tools\/call'/ },
      ],
    });
    assert.match(problems.join('\n'), /no longer matches apps\/mcp-server\/src\/server\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── nginx ──────────────────────────────────────────────────────────────

test('parseNginx: comments with braces and semicolons, quoted values, CRLF', () => {
  const text = 'server {\r\n    # a { comment; }\r\n    location /a/ {\r\n        set $u "a-api.railway.internal";\r\n        proxy_pass http://$u:8080;\r\n    }\r\n}\r\n';
  const [server] = parseNginx(text);
  assert.equal(server.name, 'server');
  assert.equal(server.block.length, 1);
  assert.deepEqual(server.block[0].args, ['/a/']);
  assert.deepEqual(serverLocations(text)[0][0].upstream, { host: 'a-api', from: '/a/', to: '/a/' });
});

test('selectLocation follows nginx order: exact, ^~ prefix, regex, longest prefix', () => {
  const [locs] = serverLocations(
    conf(`
    location = /x/exact { return 404; }
    location /x/ { proxy_pass http://a:1/; }
    location ^~ /x/deny/ { return 404; }
    location /x/plain/ { proxy_pass http://a:1/plain/; }
    location ~* \\.png$ { root /srv; }`),
  );
  const pick = (u) => {
    const l = selectLocation(locs, u);
    return l ? `${l.kind}${l.pattern}` : null;
  };
  assert.equal(pick('/x/exact'), '=/x/exact');
  assert.equal(pick('/x/exact/more'), '/x/');
  assert.equal(pick('/x/deny/a.png'), '^~/x/deny/', '^~ stops before regex');
  assert.equal(pick('/x/plain/a.png'), '~*\\.png$', 'regex beats a plain prefix');
  assert.equal(pick('/x/plain/a'), '/x/plain/');
  assert.equal(pick('/y'), null);
});

test('the Railway rewrite form maps a public prefix to the upstream prefix', () => {
  const [locs] = serverLocations(
    conf(`
    location /helpdesk/api/ {
        set $rw_upstream_3 "helpdesk-api.railway.internal";
        rewrite ^/helpdesk/api/(.*)$ /helpdesk/$1 break;
        proxy_pass http://$rw_upstream_3:8080;
    }`),
  );
  assert.deepEqual(locs[0].upstream, { host: 'helpdesk-api', from: '/helpdesk/api/', to: '/helpdesk/' });
});

// ─── Exposure ───────────────────────────────────────────────────────────

test('an internal route behind a whole-service proxy is exposed until a deny block covers it', () => {
  const routes = [route('book-api', 'POST', '/v1/internal/connections/sync-due')];
  const open = evaluateExposure(routes, [{ name: 'c', text: conf(BOOK_PROXY) }]);
  assert.equal(open.problems.length, 1);
  assert.match(open.problems[0], /\/book\/api\/v1\/internal\/connections\/sync-due proxies the internal-only route/);

  const denied = evaluateExposure(routes, [
    { name: 'c', text: conf(`    location ^~ /book/api/v1/internal/ {\n        return 404;\n    }${BOOK_PROXY}`) },
  ]);
  assert.deepEqual(denied.problems, []);
});

test('a plain prefix deny also wins when it is the longest match', () => {
  const routes = [route('book-api', 'POST', '/v1/internal/events')];
  const text = conf(`    location /book/api/v1/internal/ {\n        return 404;\n    }${BOOK_PROXY}`);
  assert.deepEqual(evaluateExposure(routes, [{ name: 'c', text }]).problems, []);
});

test('a deny that stops past a path parameter covers only the sample value', () => {
  const routes = [route('book-api', 'GET', '/v1/internal/events/:id')];
  const text = conf(`    location ^~ /book/api/v1/internal/events/x {\n        return 404;\n    }${BOOK_PROXY}`);
  const { problems } = evaluateExposure(routes, [{ name: 'c', text }]);
  assert.match(problems.join('\n'), /not every value of the path parameters/);
});

test('an exact deny keeps the sibling browser route reachable; a prefix deny would block it', () => {
  const api = `
    location /b3/api/ {
        proxy_pass http://api:4000/;
    }`;
  const routes = [
    route('api', 'POST', '/internal/system-errors/record'),
    route('api', 'POST', '/internal/system-errors/record-browser', 'public'),
  ];
  const exact = conf(`    location = /b3/api/internal/system-errors/record {\n        return 404;\n    }${api}`);
  assert.deepEqual(evaluateExposure(routes, [{ name: 'c', text: exact }]).problems, []);

  const prefix = conf(`    location ^~ /b3/api/internal/system-errors/record {\n        return 404;\n    }${api}`);
  const { problems } = evaluateExposure(routes, [{ name: 'c', text: prefix }]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /public route api POST \/internal\/system-errors\/record-browser no longer reaches its service/);
});

test('a route reached through a second proxy location is checked there too', () => {
  const routes = [route('helpdesk-api', 'POST', '/helpdesk/internal/x')];
  const text = conf(`
    location ^~ /helpdesk/api/internal/ { return 404; }
    location /helpdesk/api/ { proxy_pass http://helpdesk-api:4001/helpdesk/; }
    location /helpdesk-api/ { proxy_pass http://helpdesk-api:4001/; }`);
  const { problems } = evaluateExposure(routes, [{ name: 'c', text }]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\/helpdesk-api\/helpdesk\/internal\/x proxies/);
});

// ─── The real repo ──────────────────────────────────────────────────────

function realConfigs() {
  return NGINX_CONFIGS.map((name) => ({ name, text: readFileSync(join(REPO, name), 'utf8') }));
}

test('the real services and nginx configs: every internal-only route is denied, every public one reachable', () => {
  const { routes, problems } = classifyRoutes(REPO);
  assert.deepEqual(problems, []);
  const keys = new Set(routes.map((r) => `${r.kind} ${r.app} ${r.method} ${r.path}`));
  for (const k of [
    'internal book-api POST /v1/internal/connections/sync-due',
    'internal banter-api POST /v1/internal/dm',
    'internal bolt-api POST /v1/events/ingest',
    'internal api POST /internal/bolt/run-credential',
    'internal api POST /internal/system-errors/record',
    'internal mcp-server POST /tools/call',
    'public api GET /internal/helpdesk/queue',
    'public api POST /internal/system-errors/record-browser',
  ]) {
    assert.ok(keys.has(k), `scanner sees ${k}`);
  }
  assert.deepEqual(evaluateExposure(routes, realConfigs()).problems, []);
});

test('the real configs without their deny blocks expose the internal routes', () => {
  const { routes } = classifyRoutes(REPO);
  const stripped = realConfigs().map(({ name, text }) => ({
    name,
    text: text.replace(/\n[ \t]*location (?:\^~|=) [^\s{]+ \{\s*return 404;\s*\}/g, ''),
  }));
  const { problems } = evaluateExposure(routes, stripped);
  for (const { name } of stripped) {
    assert.ok(
      problems.some((p) => p.startsWith(`${name}: /book/api/v1/internal/connections/sync-due proxies`)),
      `${name} would expose the Book sync sweep`,
    );
    assert.ok(problems.some((p) => p.startsWith(`${name}: /mcp/tools/call proxies`)), `${name} would expose /tools/call`);
  }
});

test('nginx.conf and nginx-with-site.conf deny the same paths, and Railway matches its source', () => {
  const denies = (name) =>
    serverLocations(readFileSync(join(REPO, name), 'utf8'))
      .flat()
      .filter((l) => l.denies)
      .map((l) => `${l.kind} ${l.pattern}`)
      .sort();
  const [plain, withSite, railway] = NGINX_CONFIGS.map(denies);
  assert.deepEqual(plain, withSite);
  assert.deepEqual(railway, withSite, 'run node scripts/gen-railway-configs.mjs');
});
