import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// An in-memory stand-in for Bulwark's row leases (#425 radar lease on bulwark_org_settings, #426
// extraction claim on bulwark_contracts). It
// renders each drizzle `sql` statement with the real PgDialect and applies the same predicate the
// SQL encodes, with a controllable clock, so the unit tests exercise the real lease statements and
// the real services that call them. The *.db.test.ts suites run the same statements against Postgres in CI.

const dialect = new PgDialect();

/**
 * One contract's extraction claim, the hash of the document being extracted (#436), and the newer
 * version waiting for it (#451). Release keeps the waiting version.
 */
export interface FakeClaim {
  token: string | null;
  claimedAt: number | null;
  docHash?: string | null;
  pendingHash?: string;
  pendingAt?: number;
  /** Consecutive abandoned runs and the parked reason (#452). Kept across claims. */
  abandonCount?: number;
  parkedReason?: string;
  /** Confined to running alone after a death that could not be pinned on it (#463). Kept across claims. */
  runAlone?: boolean;
}

/** The claim with its holder cleared and any waiting version kept. */
export function releasedClaim(cur: FakeClaim | undefined): FakeClaim {
  const out: FakeClaim = { token: null, claimedAt: null };
  if (cur?.pendingHash !== undefined) {
    out.pendingHash = cur.pendingHash;
    out.pendingAt = cur.pendingAt;
  }
  if (cur?.abandonCount !== undefined) out.abandonCount = cur.abandonCount;
  if (cur?.parkedReason !== undefined) out.parkedReason = cur.parkedReason;
  if (cur?.runAlone !== undefined) out.runAlone = cur.runAlone;
  return out;
}

export interface FakeLeaseDb {
  execute(q: SQL): Promise<unknown[]>;
  /** Every rendered statement, in order. */
  statements: string[];
  /** radar lease per org. */
  radar: Map<string, { token: string | null; expiresAt: number | null }>;
  /** extraction claim per contract (#426), with the hash of the document being extracted (#436). */
  claims: Map<string, FakeClaim>;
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
          self.claims.set(contractId, { ...releasedClaim(cur), token, claimedAt: clock, docHash });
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
          self.claims.set(contractId, releasedClaim(cur));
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

      // ── dead runs (#452, #463: counted only when the contract was confined to running alone) ──
      if (text.includes('SET extraction_abandon_count = c.extraction_abandon_count + CASE WHEN was.extraction_run_alone')) {
        const [n, contractId] = p as [number, string];
        const cur = self.claims.get(contractId);
        if (!cur) return [];
        const attributed = cur.runAlone === true;
        const count = (cur.abandonCount ?? 0) + (attributed ? Number(n) : 0);
        self.claims.set(contractId, { ...cur, abandonCount: count, runAlone: true });
        return [{ extraction_abandon_count: count, attributed }];
      }
      if (text.includes('SELECT extraction_run_alone FROM bulwark_contracts')) {
        const cur = self.claims.get(p[0] as string);
        return cur ? [{ extraction_run_alone: cur.runAlone === true }] : [];
      }
      // A graceful stop expires the claim (#463): backdated past the lease, holder unchanged.
      if (text.includes('SET extraction_claimed_at = now() - (')) {
        const [secs, contractId, , token] = p as [number, string, string, string];
        const cur = self.claims.get(contractId);
        if (!cur || cur.token !== token) return [];
        cur.claimedAt = clock - Number(secs) * 1000;
        return [{ id: contractId }];
      }
      if (text.includes("SET extraction_status = 'failed', extraction_error = $1")) {
        const [reason, contractId, , token] = p as [string, string, string, string];
        const cur = self.claims.get(contractId);
        if (!cur || cur.token !== token) return [];
        self.claims.set(contractId, { ...cur, parkedReason: reason });
        return [{ id: contractId }];
      }

      // ── the waiting version (#451) ──
      if (text.includes('SET extraction_pending_doc_hash = $1, extraction_pending_at = now()')) {
        const [docHash, contractId] = p as [string, string];
        const cur = self.claims.get(contractId);
        if (cur) self.claims.set(contractId, { ...cur, pendingHash: docHash, pendingAt: clock });
        return [];
      }
      if (text.includes('SET extraction_pending_doc_hash = NULL')) {
        const [contractId, , docHash, requested] = p as [string, string, string, string | null];
        const cur = self.claims.get(contractId);
        if (!cur || cur.pendingHash === undefined) return [];
        const covered =
          cur.pendingHash === docHash || (requested !== null && (cur.pendingAt ?? 0) <= Date.parse(requested));
        if (!covered) return [];
        const { pendingHash: _h, pendingAt: _a, ...rest } = cur;
        self.claims.set(contractId, rest);
        return [{ id: contractId }];
      }
      if (text.includes('SELECT id, extraction_pending_doc_hash, extraction_pending_at')) {
        const byId = text.includes('WHERE id = $1');
        const out: unknown[] = [];
        for (const [id, c] of self.claims) {
          if (byId && id !== p[0]) continue;
          if (c.pendingHash === undefined || c.token !== null) continue;
          out.push({ id, extraction_pending_doc_hash: c.pendingHash, extraction_pending_at: new Date(c.pendingAt ?? clock) });
        }
        return out;
      }

      return self.other(text, p);
    },
  };
  return self;
}
