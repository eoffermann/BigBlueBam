import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeLeaseDb, type FakeLeaseDb } from './fake-lease-db.js';

// #425: the radar sweep's per-org guard was a session advisory lock taken and released as two
// pooled statements, so the unlock missed and every later sweep for the org was silently skipped.
// It is now a row lease (lib/sweep-lease.ts). These tests run the REAL radarSweep and the REAL
// lease statements against an in-memory model of the row (fake-lease-db.ts); the same statements
// run against Postgres in sweep-lease.db.test.ts.

const h = vi.hoisted(() => ({
  fake: null as unknown as FakeLeaseDb,
  selectResults: [] as unknown[][],
  logs: [] as Array<{ level: string; obj: Record<string, unknown>; msg: string }>,
  drain: vi.fn(async () => ({ processed: true })),
}));

function chain(): unknown {
  // A drizzle select/update/insert builder stand-in: every call chains, awaiting resolves to the
  // next queued result (or []).
  const target = () => undefined;
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === 'then') {
        const v = h.selectResults.shift() ?? [];
        return (res: (x: unknown) => unknown) => res(v);
      }
      return () => chain();
    },
    apply() {
      return chain();
    },
  });
}

vi.mock('../src/db/index.js', () => ({
  db: {
    execute: (q: unknown) => h.fake.execute(q as never),
    select: () => chain(),
    update: () => chain(),
    insert: () => chain(),
  },
}));
vi.mock('@bigbluebam/logging', () => ({
  createLogger: () => {
    const at = (level: string) => (obj: Record<string, unknown>, msg: string) => h.logs.push({ level, obj, msg });
    return { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
  },
}));
vi.mock('../src/services/settings.service.js', () => ({
  getSettings: async () => ({
    radar_lead_times: { critical_hours: 24, high_hours: 72, medium_hours: 168 },
    auto_draft_notices: false,
    auto_draft_max_per_sweep: 0,
    notice_llm_daily_cap: 0,
    coi_expiry_lead_days: 30,
  }),
}));
vi.mock('../src/services/firing.service.js', () => ({ drainIngestEvent: h.drain }));
vi.mock('../src/services/send.service.js', () => ({ draftNotice: async () => ({ drafted: false }) }));
vi.mock('../src/services/arming.service.js', () => ({ armDeadline: async () => ({ armed: false }) }));
vi.mock('../src/services/gate.service.js', () => ({ rebuildGate: async () => 0 }));
vi.mock('../src/lib/realtime.js', () => ({ publishBulwarkFrame: async () => undefined }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: async () => undefined,
}));

const { radarSweep } = await import('../src/services/sweeps.service.js');
const lease = await import('../src/lib/sweep-lease.js');

const ORG = '11111111-1111-4111-8111-111111111111';

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a lease token');
  return v;
}

beforeEach(() => {
  h.fake = fakeLeaseDb();
  h.selectResults = [];
  h.logs = [];
  h.drain.mockReset();
  h.drain.mockImplementation(async () => ({ processed: true }));
});

describe('bulwark radar sweep lease (#425)', () => {
  it('releases the lease when the sweep finishes, so the next sweep for the org acquires it and runs', async () => {
    await radarSweep(ORG);
    expect(h.fake.radar.get(ORG)).toEqual({ token: null, expiresAt: null });

    // The second sweep must actually run: it advances last_radar_sweep_at (the success marker).
    const before = h.fake.statements.length;
    await radarSweep(ORG);
    const second = h.fake.statements.slice(before);
    expect(second.some((s) => s.includes('last_radar_sweep_at = now()'))).toBe(true);
    expect(h.logs.filter((l) => l.msg.includes('sweep skipped'))).toHaveLength(0);
  });

  it('releases the lease when the sweep body throws', async () => {
    h.selectResults = [[{ id: 'ev-1' }]]; // one pending inbox row
    h.drain.mockImplementation(async () => ({ processed: true }));
    h.fake.other = (text) => {
      if (text.includes('last_radar_sweep_at')) throw new Error('db blip');
      return [];
    };
    await expect(radarSweep(ORG)).rejects.toThrow('db blip');
    expect(h.fake.radar.get(ORG)?.token).toBeNull();
    expect(await lease.acquireRadarLease(h.fake, ORG)).not.toBeNull();
  });

  it('skips with a warn line (not silently) while another sweep holds the lease', async () => {
    const holder = await lease.acquireRadarLease(h.fake, ORG);
    expect(holder).not.toBeNull();

    const r = await radarSweep(ORG);
    expect(r).toEqual({ drained: 0, risks: 0, drafted: 0, missed: 0, calendar_armed: 0, compliance_expiring: 0 });
    const skip = h.logs.find((l) => l.level === 'warn' && l.msg.includes('sweep skipped'));
    expect(skip?.obj.orgId).toBe(ORG);
    expect(skip?.obj.leaseExpiresAt).toEqual(expect.any(String));
    // The skipped sweep did not touch the holder's lease.
    expect(h.fake.radar.get(ORG)?.token).toBe(holder);
  });

  it('a crashed holder frees the org once its lease expires', async () => {
    await lease.acquireRadarLease(h.fake, ORG); // never released
    h.fake.advance(lease.RADAR_LEASE_MS + 1000);
    const before = h.fake.statements.length;
    await radarSweep(ORG);
    expect(h.fake.statements.slice(before).some((s) => s.includes('last_radar_sweep_at = now()'))).toBe(true);
  });

  it('release with a stale token never frees the successor', async () => {
    const first = must(await lease.acquireRadarLease(h.fake, ORG));
    h.fake.advance(lease.RADAR_LEASE_MS + 1000);
    const second = must(await lease.acquireRadarLease(h.fake, ORG));
    expect(await lease.releaseRadarLease(h.fake, ORG, first)).toBe(false);
    expect(h.fake.radar.get(ORG)?.token).toBe(second);
    expect(await lease.renewRadarLease(h.fake, ORG, first)).toBe(false);
  });

  it('a sweep that runs past a third of the lease renews it, and stops when it was taken', async () => {
    // Two pending rows; the clock jumps past the lease while draining the first.
    h.selectResults = [[{ id: 'ev-1' }, { id: 'ev-2' }]];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(h.fake.now());
    h.drain.mockImplementationOnce(async () => {
      h.fake.advance(lease.RADAR_LEASE_MS + 1000);
      vi.setSystemTime(h.fake.now());
      // Another sweep takes the lapsed lease.
      await lease.acquireRadarLease(h.fake, ORG);
      return { processed: true };
    });
    const before = h.fake.statements.length;
    const r = await radarSweep(ORG).finally(() => vi.useRealTimers());
    expect(r.drained).toBe(1);
    expect(h.logs.some((l) => l.level === 'warn' && l.msg.includes('lease lost'))).toBe(true);
    expect(h.fake.statements.slice(before).some((s) => s.includes('last_radar_sweep_at = now()'))).toBe(false);
  });

  it('#428: logs a start line, progress through the deadline scan, and a completion line with elapsed time', async () => {
    const future = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const deadlines = Array.from({ length: 250 }, (_, i) => ({
      d: { id: `d-${i}`, due_at: future, notice_status: 'none' },
      c: { id: 'c-1', project_id: null },
      o: { id: `o-${i}`, obligation_type: 'other' },
    }));
    h.selectResults = [[], [], deadlines, []]; // pending, calendar, open deadlines, compliance
    await radarSweep(ORG);
    const msgs = h.logs.map((l) => l.msg);
    expect(msgs[0]).toBe('bulwark-radar: sweep starting');
    expect(msgs).toContain('bulwark-radar: scanning open deadlines');
    const progress = h.logs.filter((l) => l.msg === 'bulwark-radar: deadline scan progress');
    expect(progress.map((l) => l.obj.scanned)).toEqual([100, 200]);
    const done = h.logs.find((l) => l.msg === 'bulwark-radar: sweep complete');
    expect(done?.obj).toMatchObject({ orgId: ORG, elapsedMs: expect.any(Number) });
  });

  it('#428: stateReconcile logs start, progress, and completion', async () => {
    const { stateReconcile } = await import('../src/services/sweeps.service.js');
    const obligations = Array.from({ length: 450 }, (_, i) => ({ o: { id: `o-${i}`, event_binding: null }, c: { id: 'c-1' } }));
    h.selectResults = [obligations];
    await stateReconcile(ORG);
    const msgs = h.logs.map((l) => l.msg);
    expect(msgs[0]).toBe('bulwark-state-reconcile: starting');
    expect(h.logs.filter((l) => l.msg === 'bulwark-state-reconcile: progress').map((l) => l.obj.checked)).toEqual([200, 400]);
    expect(h.logs.at(-1)?.msg).toBe('bulwark-state-reconcile: complete');
    expect(h.logs.at(-1)?.obj.elapsedMs).toEqual(expect.any(Number));
  });

  it('every lease step is ONE statement (nothing to split across pooled connections)', async () => {
    const before = h.fake.statements.length;
    const t = must(await lease.acquireRadarLease(h.fake, ORG));
    await lease.renewRadarLease(h.fake, ORG, t);
    await lease.releaseRadarLease(h.fake, ORG, t);
    const stmts = h.fake.statements.slice(before);
    expect(stmts).toHaveLength(3);
    expect(stmts.join('\n')).not.toMatch(/advisory/);
  });
});
