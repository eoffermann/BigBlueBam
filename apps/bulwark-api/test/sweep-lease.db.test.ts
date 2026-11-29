import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import { acquireRadarLease, radarLeaseExpiry, releaseRadarLease, renewRadarLease } from '../src/lib/sweep-lease.js';

/**
 * #425 against real Postgres: the radar lease statements, each issued through a DIFFERENT client
 * (separate connections, the case the old session advisory lock got wrong). Acquire on one
 * connection and release on another must leave the org free for the next sweep.
 *
 * CI provides a migrated DATABASE_URL. Locally, point it at a throwaway migrated Postgres. Skips
 * without one; fails in CI.
 */

const URL = process.env.DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable = !!URL && !URL.includes('test:test@localhost:5432/test');

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a lease token');
  return v;
}

if (IN_CI && !usable) {
  describe('bulwark radar lease on Postgres (#425)', () => {
    it('has a migrated DATABASE_URL in CI', () => {
      throw new Error('DATABASE_URL missing in CI');
    });
  });
}

(usable ? describe : describe.skip)('bulwark radar lease on Postgres (#425)', () => {
  const a = postgres(URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const b = postgres(URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const connA = drizzle(a);
  const connB = drizzle(b);
  const org = randomUUID();

  beforeAll(async () => {
    await a`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'Gilligan Travel Radar Lease', ${`bulwark-lease-${Date.now().toString(36)}`})`;
  });
  afterAll(async () => {
    await a`DELETE FROM bulwark_org_settings WHERE organization_id = ${org}`.catch(() => {});
    await a`DELETE FROM organizations WHERE id = ${org}`.catch(() => {});
    await a.end();
    await b.end();
  });

  it('acquire on one connection, release on another, then a second sweep acquires', async () => {
    const t1 = must(await acquireRadarLease(connA, org));
    expect(await acquireRadarLease(connB, org)).toBeNull();
    expect(await radarLeaseExpiry(connB, org)).toEqual(expect.any(String));

    expect(await releaseRadarLease(connB, org, t1)).toBe(true);
    const t2 = must(await acquireRadarLease(connB, org));
    expect(t2).not.toBe(t1);
    expect(await releaseRadarLease(connA, org, t2)).toBe(true);
  });

  it('a stale token cannot renew or release the successor; an expired lease is reclaimable', async () => {
    const t1 = must(await acquireRadarLease(connA, org, 1000));
    await new Promise((r) => setTimeout(r, 1500));
    const t2 = must(await acquireRadarLease(connB, org));
    expect(await renewRadarLease(connA, org, t1)).toBe(false);
    expect(await releaseRadarLease(connA, org, t1)).toBe(false);
    expect(await renewRadarLease(connB, org, t2)).toBe(true);
    expect(await releaseRadarLease(connB, org, t2)).toBe(true);
    expect(await radarLeaseExpiry(connA, org)).toBeNull();
  });

  it('concurrent acquires: exactly one wins', async () => {
    const results = await Promise.all([acquireRadarLease(connA, org), acquireRadarLease(connB, org)]);
    const winners = results.filter((r): r is string => r !== null);
    expect(winners).toHaveLength(1);
    await releaseRadarLease(connA, org, must(winners[0]));
  });
});
