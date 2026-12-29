import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// users.org_id is a user's home org, not membership. Org membership is an
// organization_memberships row (apps/api/src/services/org-membership.ts,
// orgMemberCondition / isOrgMember in @bigbluebam/db-stubs). This guard
// fails when service code reads users.org_id anywhere it has not been
// reviewed, so a new "is this user in the org" check cannot quietly use the
// home org again.
//
// What counts as a read:
//   - users.org_id in Drizzle code (filters, selects, and so any later
//     comparison on a selected value);
//   - "FROM users WHERE org_id" and "SELECT org_id FROM users" in raw SQL;
//   - u.org_id in raw SQL in a file that aliases users as u.
//
// Each reviewed file lists how many reads it has. A new read in a listed
// file also fails until it is reviewed and the count is raised; a removed
// read fails until the count is lowered, so the list stays exact.

const REPO = resolve(__dirname, '..', '..', '..');

// Auth plugins, device-token auth and WebSocket identity load the user row,
// home org included, and resolve the active org from memberships.
const LOADS_USER_ROW = 'loads the user row; org context comes from memberships';

const REVIEWED: Record<string, { count: number; reason: string }> = {
  'apps/api/src/routes/service-account.routes.ts': {
    count: 4,
    reason:
      'service account owner org (lists, delete, the per-org active account cap); rotate also requires membership',
  },
  'apps/api/src/services/role-resolver.ts': { count: 1, reason: 'home org repoint on removal' },
  'apps/api/src/services/agent-policy.service.ts': {
    count: 1,
    reason: 'agent owner org; also requires membership',
  },
  'apps/api/src/services/service-account-projects.ts': {
    count: 1,
    reason: 'service account owner org; also requires membership',
  },
  'apps/api/src/services/visibility.service.ts': {
    count: 1,
    reason: 'labels an entity with no org of its own; never membership',
  },
  'apps/api/src/plugins/auth.ts': { count: 2, reason: LOADS_USER_ROW },
  // The API key lookup moved out of plugins/auth.ts with the shared key rules.
  'apps/api/src/lib/api-key-lookup.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/api/src/plugins/websocket.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/api/src/services/device-session.service.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/api/src/services/org.service.ts': { count: 1, reason: 'user profile column list' },
  'apps/api/src/routes/platform.routes.ts': {
    count: 1,
    reason: 'SuperUser user listing shows the home org',
  },
  'apps/board-api/src/routes/internal.routes.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/brief-api/src/routes/internal.routes.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/helpdesk-api/src/lib/bam-session.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/banter-api/src/ws/handler.ts': { count: 1, reason: LOADS_USER_ROW },
  'apps/book-api/src/services/external-sync.service.ts': {
    count: 1,
    reason: 'calendar sync files imported events under the connection owner home org',
  },
};

// Every satellite has the same auth plugin and device-auth helper.
const SATELLITE_AUTH_READS: Record<string, number> = {
  'banter-api': 3,
  'bay-api': 3,
  'beacon-api': 3,
  'bearing-api': 3,
  'bench-api': 3,
  'bill-api': 2,
  'bin-api': 3,
  'blank-api': 3,
  'blast-api': 2,
  'blip-api': 3,
  'blueprint-api': 3,
  'board-api': 3,
  'bolt-api': 3,
  'bond-api': 3,
  'book-api': 2,
  'brief-api': 3,
  'bureau-api': 3,
};
for (const [app, count] of Object.entries(SATELLITE_AUTH_READS)) {
  REVIEWED[`apps/${app}/src/plugins/auth.ts`] = { count, reason: LOADS_USER_ROW };
  REVIEWED[`apps/${app}/src/lib/device-auth.ts`] = { count: 1, reason: LOADS_USER_ROW };
}
for (const app of ['beacon-api', 'board-api', 'brief-api', 'bureau-api']) {
  REVIEWED[`apps/${app}/src/lib/socket-identity.ts`] = { count: 1, reason: LOADS_USER_ROW };
}

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'test') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* sourceFiles(p);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) yield p;
  }
}

const DRIZZLE_READ = /\busers\.org_id\b/;
const RAW_READ = /FROM users WHERE org_id\b|SELECT org_id FROM users\b/;
const ALIAS_READ = /\bu\.org_id\b/;
const ALIASES_USERS_AS_U = /(?<![\w.])users\s+u\b/;

function readsIn(text: string): string[] {
  const aliased = ALIASES_USERS_AS_U.test(text);
  const out: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*') || t.startsWith('--')) return;
    if (DRIZZLE_READ.test(line) || RAW_READ.test(line) || (aliased && ALIAS_READ.test(line))) {
      out.push(`${i + 1}: ${t}`);
    }
  });
  return out;
}

describe('home org is never used as org membership', () => {
  it('reads users.org_id only where reviewed, and exactly as often as reviewed', () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    const appsDir = join(REPO, 'apps');
    for (const app of readdirSync(appsDir)) {
      const src = join(appsDir, app, 'src');
      try {
        if (!statSync(src).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const file of sourceFiles(src)) {
        const rel = relative(REPO, file).split('\\').join('/');
        if (rel.includes('/db/schema/')) continue;
        const reads = readsIn(readFileSync(file, 'utf8'));
        const reviewed = REVIEWED[rel];
        if (reads.length === 0 && !reviewed) continue;
        seen.add(rel);
        const expected = reviewed?.count ?? 0;
        if (reads.length !== expected) {
          problems.push(
            `${rel}: ${reads.length} read(s) of the home org, ${expected} reviewed\n    ${reads.join('\n    ')}`,
          );
        }
      }
    }
    for (const rel of Object.keys(REVIEWED)) {
      if (!seen.has(rel)) problems.push(`${rel}: listed as reviewed but has no reads (remove it)`);
    }
    expect(problems).toEqual([]);
  });

  it('flags the shapes it is meant to catch', () => {
    expect(readsIn('  .where(eq(users.org_id, orgId))')).toHaveLength(1);
    expect(readsIn('  .select({ org_id: users.org_id })')).toHaveLength(1);
    expect(readsIn('  sql`SELECT org_id FROM users WHERE id = ${id}`')).toHaveLength(1);
    expect(readsIn('LEFT JOIN users u ON u.id = x\n  u.org_id AS user_org_id,')).toHaveLength(1);
    // A u alias for another table is not users.
    expect(readsIn('FROM helpdesk_users u\n  u.org_id AS org_id,')).toHaveLength(0);
    expect(readsIn('// users.org_id is the home org')).toHaveLength(0);
  });
});
