import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';

// Every demo widget in scripts/seed-bench.sql must be a query the builder
// accepts: it may name only fields the data-source registry declares for its
// source. A widget that names any other column fails on every dashboard load.

vi.mock('../src/db/index.js', () => ({
  db: { execute: vi.fn() },
  readDb: { execute: vi.fn() },
  connection: { end: vi.fn() },
  readConnection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4011,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    QUERY_TIMEOUT_MS: 10000,
    CACHE_TTL_SECONDS: 60,
  },
}));

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const ADMIN = { userId: '00000000-0000-0000-0000-0000000000c1', role: 'admin', isSuperuser: false };

const here = path.dirname(fileURLToPath(import.meta.url));
const SEED_FILE = path.resolve(here, '..', '..', '..', 'scripts', 'seed-bench.sql');

interface SeedWidget {
  name: string;
  dataSource: string;
  entity: string;
  queryConfig: Record<string, unknown>;
}

function seededWidgets(): SeedWidget[] {
  const sql = readFileSync(SEED_FILE, 'utf8');
  const re =
    /INSERT INTO bench_widgets[^;]*?VALUES\s*\(\s*\w+,\s*'([^']*)',\s*'\w+',\s*'(\w+)',\s*'(\w+)',\s*'(\{[^']*\})'/g;
  const widgets: SeedWidget[] = [];
  for (const m of sql.matchAll(re)) {
    const [, name = '', dataSource = '', entity = '', config = '{}'] = m;
    widgets.push({
      name,
      dataSource,
      entity,
      queryConfig: JSON.parse(config) as Record<string, unknown>,
    });
  }
  return widgets;
}

describe('seeded bench widgets', () => {
  it('finds every widget in the seed file', () => {
    const sql = readFileSync(SEED_FILE, 'utf8');
    const inserts = sql.match(/INSERT INTO bench_widgets/g) ?? [];
    expect(inserts.length).toBeGreaterThan(0);
    expect(seededWidgets()).toHaveLength(inserts.length);
  });

  it('name only fields the registry declares for their source', async () => {
    const { buildQuery } = await import('../src/services/query.service.js');
    const refused: string[] = [];
    for (const w of seededWidgets()) {
      try {
        buildQuery(w.dataSource, w.entity, w.queryConfig as never, ORG_ID, ADMIN);
      } catch (err) {
        refused.push(`${w.name}: ${(err as Error).message}`);
      }
    }
    expect(refused).toEqual([]);
  });
});
