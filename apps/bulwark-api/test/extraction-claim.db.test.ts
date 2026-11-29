import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import {
  EXTRACTION_PARKED_REASON,
  claimExtraction,
  clearPendingExtraction,
  extractionNotStartedText,
  expireExtractionClaim,
  extractionRunsAlone,
  listStaleExtractionClaims,
  parkExtraction,
  recordExtractionNotStarted,
  recordDeadRuns,
  extractionClaimState,
  heartbeatExtractionClaim,
  listPendingExtractions,
  listStrandedExtractions,
  orgsWithPendingExtractions,
  orgsWithStrandedExtractions,
  pendingExtraction,
  recordPendingExtraction,
  releaseExtractionClaim,
} from '../src/lib/extraction-claim.js';

/**
 * #426 against real Postgres: the extraction claim statements, issued through two separate
 * clients (as two worker attempts would reach two bulwark-api requests). A second claim while the
 * first is live fails; after release or staleness it succeeds; a stale token can neither heartbeat
 * nor release the successor.
 *
 * CI provides a migrated DATABASE_URL. Locally, point it at a throwaway migrated Postgres. Skips
 * without one; fails in CI.
 */

const URL = process.env.DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable = !!URL && !URL.includes('test:test@localhost:5432/test');

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a claim token');
  return v;
}

if (IN_CI && !usable) {
  describe('bulwark extraction claim on Postgres (#426)', () => {
    it('has a migrated DATABASE_URL in CI', () => {
      throw new Error('DATABASE_URL missing in CI');
    });
  });
}

(usable ? describe : describe.skip)('bulwark extraction claim on Postgres (#426)', () => {
  const a = postgres(URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const b = postgres(URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const connA = drizzle(a);
  const connB = drizzle(b);
  const tag = Date.now().toString(36);
  const org = randomUUID();
  const user = randomUUID();
  const contract = randomUUID();

  beforeAll(async () => {
    await a`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Travel Extraction Claim', ${`bulwark-claim-${tag}`})`;
    await a`INSERT INTO users (id, org_id, email, display_name, password_hash)
            VALUES (${user}, ${org}, ${`skipper-claim-${tag}@gilligantravel.example`}, 'Skipper', 'x')`;
    await a`INSERT INTO bulwark_contracts (id, organization_id, title, bin_asset_id, created_by)
            VALUES (${contract}, ${org}, 'Lagoon Hut Subcontract', ${randomUUID()}, ${user})`;
  });
  afterAll(async () => {
    await a`DELETE FROM bulwark_contracts WHERE id = ${contract}`.catch(() => {});
    await a`DELETE FROM users WHERE id = ${user}`.catch(() => {});
    await a`DELETE FROM organizations WHERE id = ${org}`.catch(() => {});
    await a.end();
    await b.end();
  });

  it('a second claim while the first is live fails; after release it succeeds', async () => {
    const t1 = must(await claimExtraction(connA, org, contract));
    expect(await claimExtraction(connB, org, contract)).toBeNull();
    expect((await extractionClaimState(connB, org, contract))?.held).toBe(true);
    expect(await heartbeatExtractionClaim(connB, org, contract, t1)).toBe(true);

    expect(await releaseExtractionClaim(connB, org, contract, t1)).toBe(true);
    const t2 = must(await claimExtraction(connB, org, contract));
    expect(await releaseExtractionClaim(connA, org, contract, t2)).toBe(true);
  });

  it('a stale claim is taken over and the old holder can no longer heartbeat or release', async () => {
    const t1 = must(await claimExtraction(connA, org, contract, 1000));
    await new Promise((r) => setTimeout(r, 1500));
    const t2 = must(await claimExtraction(connB, org, contract, 1000));
    expect(await heartbeatExtractionClaim(connA, org, contract, t1)).toBe(false);
    expect(await releaseExtractionClaim(connA, org, contract, t1)).toBe(false);
    expect(await releaseExtractionClaim(connB, org, contract, t2)).toBe(true);
  });

  it('#436: the claim records the document hash, and release clears it', async () => {
    const h1 = 'b'.repeat(64);
    const t1 = must(await claimExtraction(connA, org, contract, undefined, h1));
    expect(await extractionClaimState(connB, org, contract)).toMatchObject({ held: true, docHash: h1 });
    expect(await releaseExtractionClaim(connB, org, contract, t1)).toBe(true);
    expect(await extractionClaimState(connB, org, contract)).toMatchObject({ held: false, docHash: null });
  });

  it('#451: a refused version is recorded, listed once no claim is held, and cleared by the run that covers it', async () => {
    const v1 = 'b'.repeat(64);
    const v2 = 'c'.repeat(64);
    const t1 = must(await claimExtraction(connA, org, contract, undefined, v1));
    await recordPendingExtraction(connB, org, contract, v2);
    // Held: the holder re-checks when it ends, so nothing is listed yet.
    expect(await pendingExtraction(connB, org, contract)).toBeNull();
    expect(await listPendingExtractions(connB, org)).toEqual([]);
    expect(await releaseExtractionClaim(connA, org, contract, t1)).toBe(true);

    const pending = await pendingExtraction(connB, org, contract);
    expect(pending).toMatchObject({ contract_id: contract, doc_hash: v2 });
    expect((await listPendingExtractions(connB, org)).map((p) => p.contract_id)).toEqual([contract]);
    expect(await orgsWithPendingExtractions(connB)).toContain(org);

    // A job made before the refusal, for another document, does not cover it.
    const before = new Date(Date.parse(pending?.pending_at ?? '') - 60_000);
    expect(await clearPendingExtraction(connA, org, contract, v1, before)).toBe(false);
    // A job made after it does (it read the asset later), whatever its hash.
    const after = new Date(Date.parse(pending?.pending_at ?? '') + 1000);
    expect(await clearPendingExtraction(connA, org, contract, 'd'.repeat(64), after)).toBe(true);
    expect(await pendingExtraction(connB, org, contract)).toBeNull();

    // And the same document covers it with no request time.
    await recordPendingExtraction(connB, org, contract, v2);
    expect(await clearPendingExtraction(connA, org, contract, v2, null)).toBe(true);
    expect(await orgsWithPendingExtractions(connB)).not.toContain(org);
  });

  it('#452 / #463: a death confines the contract without counting; deaths while confined are counted; parking writes the reason only for the claim holder', async () => {
    await a`UPDATE bulwark_contracts SET extraction_abandon_count = 0, extraction_error = NULL, extraction_run_alone = false WHERE id = ${contract}`;
    expect(await extractionRunsAlone(connB, org, contract)).toBe(false);
    // Not confined: it may have shared its process with the run that killed it. Not counted.
    expect(await recordDeadRuns(connA, org, contract, 1)).toEqual({ count: 0, attributed: false });
    expect(await extractionRunsAlone(connB, org, contract)).toBe(true);
    // Confined: each death is its own.
    expect(await recordDeadRuns(connA, org, contract, 1)).toEqual({ count: 1, attributed: true });
    expect(await recordDeadRuns(connB, org, contract, 2)).toEqual({ count: 3, attributed: true });
    expect(await recordDeadRuns(connA, org, randomUUID(), 1)).toBeNull();
    expect(await extractionRunsAlone(connA, org, randomUUID())).toBe(false);

    const t1 = must(await claimExtraction(connA, org, contract));
    expect(await parkExtraction(connB, org, contract, randomUUID())).toBe(false); // not the holder
    expect(await parkExtraction(connB, org, contract, t1)).toBe(true);
    const [row] = await a`SELECT extraction_status, extraction_error, extraction_abandon_count FROM bulwark_contracts WHERE id = ${contract}`;
    expect(row).toMatchObject({ extraction_status: 'failed', extraction_error: EXTRACTION_PARKED_REASON, extraction_abandon_count: 3 });
    expect(await releaseExtractionClaim(connA, org, contract, t1)).toBe(true);
    await a`UPDATE bulwark_contracts SET extraction_abandon_count = 0, extraction_error = NULL, extraction_status = 'pending', extraction_run_alone = false WHERE id = ${contract}`;
  });

  it('#463: a graceful stop expires the claim for its holder only, so the re-drive lists it at once', async () => {
    const t1 = must(await claimExtraction(connA, org, contract));
    expect(await expireExtractionClaim(connB, org, contract, randomUUID())).toBe(false); // not the holder
    expect((await listStaleExtractionClaims(connB, org)).map((s) => s.contract_id)).not.toContain(contract);
    expect(await expireExtractionClaim(connB, org, contract, t1)).toBe(true);
    expect((await listStaleExtractionClaims(connB, org)).map((s) => s.contract_id)).toContain(contract);
    // The holder's token is kept (a successor takes it over as a stale claim).
    expect((await extractionClaimState(connA, org, contract))?.held).toBe(true);
    const t2 = must(await claimExtraction(connB, org, contract));
    expect(await releaseExtractionClaim(connB, org, contract, t2)).toBe(true);
  });

  it('#465: a job that could not start records the reason, fails a never-extracted contract and clears the version it covered', async () => {
    const reset = () =>
      a`UPDATE bulwark_contracts SET extraction_status = 'pending', extraction_error = NULL,
               extraction_pending_doc_hash = NULL, extraction_pending_at = NULL WHERE id = ${contract}`;
    await reset();
    // A waiting version recorded before the job: the job covered it, so it is cleared and the
    // re-drive no longer lists it.
    await recordPendingExtraction(connA, org, contract, 'e'.repeat(64));
    const later = new Date(Date.now() + 60_000);
    expect(await recordExtractionNotStarted(connB, org, contract, 'too_large', later)).toEqual({
      recorded: true,
      marked_failed: true,
      cleared_pending_version: true,
    });
    let [row] = await a`SELECT extraction_status, extraction_error, extraction_pending_doc_hash FROM bulwark_contracts WHERE id = ${contract}`;
    expect(row).toMatchObject({
      extraction_status: 'failed',
      extraction_error: extractionNotStartedText('too_large', true),
      extraction_pending_doc_hash: null,
    });
    expect(await listPendingExtractions(connB, org)).toEqual([]);

    // An already-extracted contract keeps its status (its obligations stand) and says the newest
    // version was not extracted. A version recorded after the job was created is kept: a later job
    // reads it.
    await a`UPDATE bulwark_contracts SET extraction_status = 'extracted', extraction_error = NULL WHERE id = ${contract}`;
    await recordPendingExtraction(connA, org, contract, 'f'.repeat(64));
    const earlier = new Date(Date.now() - 60_000);
    expect(await recordExtractionNotStarted(connB, org, contract, 'unreadable', earlier)).toEqual({
      recorded: true,
      marked_failed: false,
      cleared_pending_version: false,
    });
    [row] = await a`SELECT extraction_status, extraction_error, extraction_pending_doc_hash FROM bulwark_contracts WHERE id = ${contract}`;
    expect(row).toMatchObject({
      extraction_status: 'extracted',
      extraction_error: extractionNotStartedText('unreadable', false),
      extraction_pending_doc_hash: 'f'.repeat(64),
    });

    // While a run holds the claim, nothing is written: that run settles the contract.
    const t1 = must(await claimExtraction(connA, org, contract));
    expect((await recordExtractionNotStarted(connB, org, contract, 'no_file', later)).recorded).toBe(false);
    expect(await releaseExtractionClaim(connA, org, contract, t1)).toBe(true);
    expect((await recordExtractionNotStarted(connB, org, randomUUID(), 'rejected', later)).recorded).toBe(false);
    await reset();
  });

  it('#464: a never-extracted contract with no claim and no waiting version is listed once it has sat untouched', async () => {
    await a`UPDATE bulwark_contracts SET extraction_status = 'pending', extraction_error = NULL,
                   extraction_pending_doc_hash = NULL, extraction_pending_at = NULL,
                   updated_at = now() - interval '1 hour' WHERE id = ${contract}`;
    expect((await listStrandedExtractions(connB, org)).map((s) => s.contract_id)).toEqual([contract]);
    expect(await orgsWithStrandedExtractions(connB)).toContain(org);
    // Not yet past the threshold: not listed.
    expect(await listStrandedExtractions(connB, org, 2 * 60 * 60_000)).toEqual([]);
    // A held claim, a waiting version, or a status other than pending each take it off the list.
    const t1 = must(await claimExtraction(connA, org, contract));
    expect(await listStrandedExtractions(connB, org)).toEqual([]);
    expect(await releaseExtractionClaim(connA, org, contract, t1)).toBe(true);
    await a`UPDATE bulwark_contracts SET updated_at = now() - interval '1 hour' WHERE id = ${contract}`;
    await recordPendingExtraction(connA, org, contract, 'e'.repeat(64));
    await a`UPDATE bulwark_contracts SET updated_at = now() - interval '1 hour' WHERE id = ${contract}`;
    expect(await listStrandedExtractions(connB, org)).toEqual([]);
    await a`UPDATE bulwark_contracts SET extraction_pending_doc_hash = NULL, extraction_pending_at = NULL,
                   extraction_status = 'failed', updated_at = now() - interval '1 hour' WHERE id = ${contract}`;
    expect(await listStrandedExtractions(connB, org)).toEqual([]);
    expect(await orgsWithStrandedExtractions(connB)).not.toContain(org);
    await a`UPDATE bulwark_contracts SET extraction_status = 'pending', updated_at = now() WHERE id = ${contract}`;
  });

  it('an unknown contract has no claim state', async () => {
    expect(await claimExtraction(connA, org, randomUUID())).toBeNull();
    expect(await extractionClaimState(connA, org, randomUUID())).toBeNull();
  });

  it('concurrent claims: exactly one wins', async () => {
    const results = await Promise.all([claimExtraction(connA, org, contract), claimExtraction(connB, org, contract)]);
    const winners = results.filter((r): r is string => r !== null);
    expect(winners).toHaveLength(1);
    await releaseExtractionClaim(connA, org, contract, must(winners[0]));
  });
});
