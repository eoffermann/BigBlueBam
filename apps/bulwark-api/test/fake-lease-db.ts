import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// An in-memory stand-in for Bulwark's row leases (#425 radar lease on bulwark_org_settings). It
// renders each drizzle `sql` statement with the real PgDialect and applies the same predicate the
// SQL encodes, with a controllable clock, so the unit tests exercise the real lease statements and
// the real services that call them. The *.db.test.ts suites run the same statements against Postgres in CI.

const dialect = new PgDialect();

export interface FakeLeaseDb {
  execute(q: SQL): Promise<unknown[]>;
  /** Every rendered statement, in order. */
  statements: string[];
  /** radar lease per org. */
  radar: Map<string, { token: string | null; expiresAt: number | null }>;
  now(): number;
  advance(ms: number): void;
  /** Fallback for any statement the fake does not model. */
  other: (text: string, params: unknown[]) => unknown[];
}

export function fakeLeaseDb(): FakeLeaseDb {
  let clock = Date.parse('2026-11-28T12:00:00Z');
  const self: FakeLeaseDb = {
    statements: [],
    radar: new Map(),
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    other: () => [],
    async execute(q: SQL) {
      const { sql: text, params } = dialect.sqlToQuery(q);
      self.statements.push(text);
      const p = params as unknown[];

      // ── radar lease (lib/sweep-lease.ts) ──
      if (text.includes('INSERT INTO bulwark_org_settings') && text.includes('radar_lease_token')) {
        const [org, token, secs] = p as [string, string, number];
        const cur = self.radar.get(org);
        if (!cur || cur.token === null || cur.expiresAt === null || cur.expiresAt < clock) {
          self.radar.set(org, { token, expiresAt: clock + Number(secs) * 1000 });
          return [{ radar_lease_token: token }];
        }
        return [];
      }
      if (text.includes('UPDATE bulwark_org_settings') && text.includes('SET radar_lease_expires_at = now()')) {
        const [secs, org, token] = p as [number, string, string];
        const cur = self.radar.get(org);
        if (cur && cur.token === token) {
          cur.expiresAt = clock + Number(secs) * 1000;
          return [{ organization_id: org }];
        }
        return [];
      }
      if (text.includes('UPDATE bulwark_org_settings') && text.includes('SET radar_lease_token = NULL')) {
        const [org, token] = p as [string, string];
        const cur = self.radar.get(org);
        if (cur && cur.token === token) {
          self.radar.set(org, { token: null, expiresAt: null });
          return [{ organization_id: org }];
        }
        return [];
      }
      if (text.includes('SELECT radar_lease_expires_at')) {
        const cur = self.radar.get(p[0] as string);
        return cur ? [{ radar_lease_expires_at: cur.expiresAt ? new Date(cur.expiresAt) : null }] : [];
      }

      return self.other(text, p);
    },
  };
  return self;
}
