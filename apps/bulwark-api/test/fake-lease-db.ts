import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// An in-memory stand-in for Bulwark's row leases (#425 radar lease on bulwark_org_settings, #426
// extraction claim on bulwark_contracts). It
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
  /** extraction claim per contract (#426), with the hash of the document being extracted (#436). */
  claims: Map<string, { token: string | null; claimedAt: number | null; docHash?: string | null }>;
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
    claims: new Map(),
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

      // ── extraction claim (lib/extraction-claim.ts). A contract absent from `claims` does not exist. ──
      if (text.includes('UPDATE bulwark_contracts') && text.includes('SET extraction_claim_token = $1')) {
        const [token, docHash, contractId, , secs] = p as [string, string | null, string, string, number];
        const cur = self.claims.get(contractId);
        if (!cur) return [];
        if (cur.token === null || cur.claimedAt === null || cur.claimedAt < clock - Number(secs) * 1000) {
          self.claims.set(contractId, { token, claimedAt: clock, docHash });
          return [{ extraction_claim_token: token }];
        }
        return [];
      }
      if (text.includes('UPDATE bulwark_contracts SET extraction_claimed_at = now()')) {
        const [contractId, , token] = p as [string, string, string];
        const cur = self.claims.get(contractId);
        if (cur && cur.token === token) {
          cur.claimedAt = clock;
          return [{ id: contractId }];
        }
        return [];
      }
      if (text.includes('UPDATE bulwark_contracts') && text.includes('SET extraction_claim_token = NULL')) {
        const [contractId, , token] = p as [string, string, string];
        const cur = self.claims.get(contractId);
        if (cur && cur.token === token) {
          self.claims.set(contractId, { token: null, claimedAt: null });
          return [{ id: contractId }];
        }
        return [];
      }
      if (text.includes('SELECT extraction_claim_token, extraction_claimed_at')) {
        const cur = self.claims.get(p[0] as string);
        return cur
          ? [
              {
                extraction_claim_token: cur.token,
                extraction_claimed_at: cur.claimedAt ? new Date(cur.claimedAt) : null,
                extraction_claim_doc_hash: cur.docHash ?? null,
              },
            ]
          : [];
      }

      return self.other(text, p);
    },
  };
  return self;
}
