import { describe, it, expect, vi } from 'vitest';

// Bench queries expose only the columns the data-source registry declares,
// and only the rows the viewer could open in the owning app:
//  - bam.tasks / helpdesk.tickets: org owners/admins see all; others only
//    rows in projects they are members of.
//  - bond.deals / bond.contacts: org owners/admins see all; others only rows
//    they own.
//  - beacon.articles: the beacon read rule (Private: owner or creator; Project:
//    owner, creator, no project, or project member).
//  - guests cannot run Bench queries at all.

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
const USER_ID = '00000000-0000-0000-0000-0000000000c1';

const OWNER = { userId: USER_ID, role: 'owner', isSuperuser: false };
const ADMIN = { userId: USER_ID, role: 'admin', isSuperuser: false };
const MEMBER = { userId: USER_ID, role: 'member', isSuperuser: false };
const VIEWER = { userId: USER_ID, role: 'viewer', isSuperuser: false };
const GUEST = { userId: USER_ID, role: 'guest', isSuperuser: false };
const SUPERUSER = { userId: USER_ID, role: 'member', isSuperuser: true };

const COUNT = { measures: [{ field: 'id', agg: 'count' as const }] };

async function load() {
  return import('../src/services/query.service.js');
}

describe('bench query column allow-list', () => {
  it('rejects an undeclared dimension (tasks.description) on bam.tasks', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery(
        'bam',
        'tasks',
        { ...COUNT, dimensions: [{ field: 'title' }, { field: 'description' }] },
        ORG_ID,
        ADMIN,
      ),
    ).toThrow(/Field not available on bam\.tasks/);
  });

  it('rejects an undeclared dimension (body_markdown) on beacon.articles', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery(
        'beacon',
        'articles',
        { ...COUNT, dimensions: [{ field: 'body_markdown' }, { field: 'visibility' }] },
        ORG_ID,
        OWNER,
      ),
    ).toThrow(/Field not available/);
  });

  it('rejects an undeclared measure field', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery('bam', 'tasks', { measures: [{ field: 'title', agg: 'max' }] }, ORG_ID, ADMIN),
    ).toThrow(/Field not available/);
  });

  it('rejects a filter on an undeclared column', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery(
        'helpdesk',
        'tickets',
        { ...COUNT, filters: [{ field: 'subject', op: 'like', value: 'refund' }] },
        ORG_ID,
        ADMIN,
      ),
    ).toThrow(/Field not available/);
  });

  it('rejects a time dimension on an undeclared column', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery(
        'bond',
        'contacts',
        { ...COUNT, time_dimension: { field: 'last_contacted_at', granularity: 'day' } },
        ORG_ID,
        ADMIN,
      ),
    ).toThrow(/Field not available/);
  });

  it('rejects a sort on an undeclared column', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery('bam', 'tasks', { ...COUNT, sort: [{ field: 'title', dir: 'asc' }] }, ORG_ID, ADMIN),
    ).toThrow(/Field not available/);
  });

  it('rejects selecting a whole JSONB column without a path', async () => {
    const { buildQuery } = await load();
    expect(() =>
      buildQuery('blip', 'entries', { ...COUNT, dimensions: [{ field: 'payload' }] }, ORG_ID, ADMIN),
    ).toThrow(/Field not available/);
  });

  it('accepts declared fields in every role, and sorting by an output alias', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery(
      'bam',
      'tasks',
      {
        measures: [{ field: 'story_points', agg: 'sum', alias: 'points' }],
        dimensions: [{ field: 'priority' }, { field: 'sprint_id', alias: 'sprint' }],
        filters: [{ field: 'state_id', op: 'eq', value: 'x' }],
        time_dimension: { field: 'created_at', granularity: 'week' },
        sort: [{ field: 'points', dir: 'desc' }, { field: 'sprint', dir: 'asc' }],
      },
      ORG_ID,
      ADMIN,
    );
    expect(pq.text).toContain('SUM(story_points) AS points');
    expect(pq.text).toContain('sprint_id AS sprint');
    expect(pq.text).toContain('ORDER BY points DESC, sprint ASC');
  });

  it('still accepts JSONB paths on an allow-listed JSONB column', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery(
      'blip',
      'entries',
      { ...COUNT, dimensions: [{ field: 'payload', path: ['device', 'device_model'], alias: 'model' }] },
      ORG_ID,
      MEMBER,
    );
    expect(pq.text).toContain('payload #>>');
  });
});

// PostgreSQL resolves a GROUP BY name that matches both an output alias and an
// input column to the input column. Grouping must therefore never depend on an
// alias name: it uses the positions of the time bucket and dimensions in the
// SELECT list, so a dimension alias cannot bring an undeclared column into the
// grouping.
describe('bench query grouping uses select-list positions', () => {
  function groupByClause(text: string): string {
    const m = text.match(/ GROUP BY (.+?)(?: ORDER BY | LIMIT )/);
    return m?.[1] ?? '';
  }

  it('does not group by an undeclared column named as a dimension alias', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery(
      'bam',
      'tasks',
      { ...COUNT, dimensions: [{ field: 'state_id', alias: 'title' }, { field: 'state_id' }] },
      ORG_ID,
      ADMIN,
    );
    const groupBy = groupByClause(pq.text);
    expect(groupBy).toBe('1, 2');
    expect(groupBy).not.toContain('title');
  });

  it('groups only by ordinal positions, with the time bucket first', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery(
      'bam',
      'tasks',
      {
        ...COUNT,
        time_dimension: { field: 'created_at', granularity: 'day' },
        dimensions: [{ field: 'priority', alias: 'description' }, { field: 'sprint_id' }],
        sort: [{ field: 'description', dir: 'asc' }],
      },
      ORG_ID,
      ADMIN,
    );
    const groupBy = groupByClause(pq.text);
    expect(groupBy).toBe('1, 2, 3');
    expect(pq.text).toMatch(/^SELECT date_trunc\('day', created_at\) AS time_bucket, priority AS description, sprint_id, /);
  });

  it('never names an identifier in GROUP BY, for any dimension shape', async () => {
    const { buildQuery } = await load();
    const configs = [
      { source: ['bam', 'tasks'], dims: [{ field: 'priority' }] },
      { source: ['bam', 'tasks'], dims: [{ field: 'priority', alias: 'id' }] },
      {
        source: ['blip', 'entries'],
        dims: [{ field: 'payload', path: ['device', 'device_model'], alias: 'message', null_label: 'Unknown' }],
      },
    ] as const;
    for (const c of configs) {
      const pq = buildQuery(c.source[0], c.source[1], { ...COUNT, dimensions: [...c.dims] }, ORG_ID, ADMIN);
      expect(groupByClause(pq.text)).toMatch(/^\d+(, \d+)*$/);
    }
  });

  it('adds no GROUP BY when there are only measures', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery('bam', 'tasks', COUNT, ORG_ID, ADMIN);
    expect(pq.text).not.toContain('GROUP BY');
  });
});

describe('bench query row visibility', () => {
  it('refuses guests', async () => {
    const { buildQuery } = await load();
    expect(() => buildQuery('bearing', 'goals', COUNT, ORG_ID, GUEST)).toThrow(/Guests cannot/);
  });

  it('refuses a call without a viewer', async () => {
    const { buildQuery } = await load();
    expect(() => buildQuery('bearing', 'goals', COUNT, ORG_ID, undefined as never)).toThrow();
  });

  it('limits bam.tasks to member projects for a member', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery('bam', 'tasks', COUNT, ORG_ID, MEMBER);
    expect(pq.text).toMatch(
      /org_id = \$1 AND project_id IN \(SELECT pm\.project_id FROM project_memberships pm WHERE pm\.user_id = \$2\)/,
    );
    expect(pq.params).toEqual([ORG_ID, USER_ID]);
  });

  it('limits bam.tasks to member projects for a viewer', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery('bam', 'tasks', COUNT, ORG_ID, VIEWER);
    expect(pq.text).toContain('project_memberships');
  });

  it('shows org owners, admins and SuperUsers every task in the org', async () => {
    const { buildQuery } = await load();
    for (const viewer of [OWNER, ADMIN, SUPERUSER]) {
      const pq = buildQuery('bam', 'tasks', COUNT, ORG_ID, viewer);
      expect(pq.text).toContain('WHERE org_id = $1');
      expect(pq.text).not.toContain('project_memberships');
      expect(pq.params).toEqual([ORG_ID]);
    }
  });

  it('scopes helpdesk tickets to the org through their project, then to member projects', async () => {
    const { buildQuery } = await load();
    const admin = buildQuery('helpdesk', 'tickets', COUNT, ORG_ID, ADMIN);
    expect(admin.text).toContain('project_id IN (SELECT p.id FROM projects p WHERE p.org_id = $1)');
    expect(admin.text).not.toContain('organization_id');
    expect(admin.text).not.toContain('project_memberships');

    const member = buildQuery('helpdesk', 'tickets', COUNT, ORG_ID, MEMBER);
    expect(member.text).toContain('p.org_id = $1');
    expect(member.text).toContain('pm.user_id = $2');
  });

  it('limits bond deals and contacts to owned rows for members and viewers', async () => {
    const { buildQuery } = await load();
    for (const entity of ['deals', 'contacts']) {
      for (const viewer of [MEMBER, VIEWER]) {
        const pq = buildQuery('bond', entity, COUNT, ORG_ID, viewer);
        expect(pq.text).toContain('organization_id = $1 AND owner_id = $2');
        expect(pq.params).toEqual([ORG_ID, USER_ID]);
      }
      const admin = buildQuery('bond', entity, COUNT, ORG_ID, ADMIN);
      expect(admin.text).not.toContain('owner_id =');
    }
  });

  it('applies the beacon read rule to everyone but SuperUsers', async () => {
    const { buildQuery } = await load();
    for (const viewer of [MEMBER, ADMIN, OWNER]) {
      const pq = buildQuery('beacon', 'articles', COUNT, ORG_ID, viewer);
      expect(pq.text).toContain("visibility IN ('Public', 'Organization')");
      expect(pq.text).toContain("visibility = 'Private' AND (owned_by = $2 OR created_by = $2)");
      expect(pq.text).toContain("visibility = 'Project' AND ((owned_by = $2 OR created_by = $2) OR project_id IN (");
      expect(pq.text).not.toContain('project_id IS NULL');
    }
    const su = buildQuery('beacon', 'articles', COUNT, ORG_ID, SUPERUSER);
    expect(su.text).not.toContain('visibility');
  });

  it('keeps org-wide sources org-wide for members', async () => {
    const { buildQuery } = await load();
    const pq = buildQuery('bearing', 'goals', COUNT, ORG_ID, MEMBER);
    expect(pq.text).toContain('WHERE organization_id = $1');
    expect(pq.params).toEqual([ORG_ID]);
  });

  it('puts row-rule viewers in a per-user cache scope and everyone else in the org scope', async () => {
    const { cacheScopeFor } = await load();
    expect(cacheScopeFor('bam', 'tasks', MEMBER)).toBe(`u:${USER_ID}`);
    expect(cacheScopeFor('bam', 'tasks', ADMIN)).toBe('org');
    expect(cacheScopeFor('beacon', 'articles', ADMIN)).toBe(`u:${USER_ID}`);
    expect(cacheScopeFor('bearing', 'goals', MEMBER)).toBe('org');
    expect(() => cacheScopeFor('bearing', 'goals', GUEST)).toThrow(/Guests cannot/);
  });
});
