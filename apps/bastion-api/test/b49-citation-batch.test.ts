import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from '../src/engine/context.js';
import { readersMayMany } from '../src/lib/asker.js';
import type { DecisionDeps } from '../src/services/decisions.service.js';
import { listExceptions } from '../src/services/exceptions.service.js';
import { listFixDrafts } from '../src/services/fixes.service.js';
import type { Viewer } from '../src/services/types.js';

// #423: GET /exceptions and GET /fix-drafts used to run can_access one row at a time (and twice
// per citation with asker_user_id), each call bounded only by its own 5 s timeout. A slow api
// stalled a 100-row list for minutes. Both lists now collect every citation first and resolve
// them in one batched, deduped, deadline-bounded pass; what is not confirmed in time is hidden.

const skipper: Viewer = { id: 'u-skipper', org_id: 'org-1', role: 'owner', is_superuser: false, auth_method: 'api_key', impersonator_id: null };
const forGilligan: Viewer = { ...skipper, asker_id: 'u-gilligan' };

/** An orgTx-compatible fake: the set_config call answers [], tx.unsafe answers `rows`. */
function engineWith(rows: Record<string, unknown>[]): EngineDeps {
  const tx = Object.assign(async () => [], { unsafe: async () => rows, json: (v: unknown) => v });
  const sql = { begin: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) };
  const log = { info() {}, warn: vi.fn(), error() {} };
  return { sql, log, now: () => new Date('2026-11-28T12:00:00Z') } as unknown as EngineDeps;
}

function exceptionRow(i: number, cited: [string, string] | null, frozen: Array<{ entity_type: string; entity_id: string }> | null) {
  return {
    id: `ex-${i}`,
    control_id: 'c-1',
    scope: cited ? 'entity' : 'assertion',
    cited_entity_type: cited?.[0] ?? null,
    cited_entity_id: cited?.[1] ?? null,
    frozen_refs: frozen,
    status: 'active',
    small_team_self_approval: false,
    ledger_seq: '7',
    expires_at: '2026-12-28T12:00:00Z',
  };
}

function draftRow(i: number, refs: Array<{ entity_type: string; entity_id: string }>) {
  return { id: `fx-${i}`, template: 'bam_task', gap_kind: null, cited_refs: refs, dropped_citation_count: 1 };
}

const never = (_user: string, _type: string, _id: string) => new Promise<boolean>(() => {});

describe('a hung can_access cannot stall the list past the batch deadline (#423)', () => {
  it('GET /exceptions: 100 rows read for an asker return within the deadline, every citation hidden', async () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      i % 2 === 0
        ? exceptionRow(i, ['api_key', `key-${i}`], null)
        : exceptionRow(i, null, [
            { entity_type: 'github_pr_event', entity_id: `pr-${i}` },
            { entity_type: 'user', entity_id: `u-${i}` },
          ]),
    );
    const canAccess = vi.fn(never);
    const engine = engineWith(rows);
    const started = Date.now();
    const out = await listExceptions(engine, forGilligan, { limit: 100 } as never, canAccess, { batchDeadlineMs: 150 });
    const took = Date.now() - started;

    expect(took).toBeLessThan(2000);
    expect(out.data).toHaveLength(100);
    for (const [i, e] of out.data.entries()) {
      expect(e.cited_entity_type).toBeNull();
      expect(e.cited_entity_id).toBeNull();
      if (i % 2 === 0) {
        expect(e.frozen_refs).toBeNull();
        expect(e.hidden_citation_count).toBe(1);
      } else {
        expect(e.frozen_refs).toEqual([]);
        expect(e.hidden_citation_count).toBe(2);
      }
    }
    // Bounded fan-out: the hung first batch was abandoned, nothing past it was even asked.
    expect(canAccess.mock.calls.length).toBeLessThanOrEqual(8);
    // The asker is never asked about what the caller was not confirmed to see.
    expect(canAccess.mock.calls.every(([user]) => user === 'u-skipper')).toBe(true);
    expect(engine.log.warn).toHaveBeenCalled();
  });

  it('GET /fix-drafts: 100 rows return within the deadline, every citation hidden and counted', async () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      draftRow(i, [
        { entity_type: 'github_pr_event', entity_id: `pr-${i}` },
        { entity_type: 'api_key', entity_id: `key-${i}` },
      ]),
    );
    const canAccess = vi.fn(never);
    const d = { engine: engineWith(rows), canAccess } as unknown as DecisionDeps;
    const started = Date.now();
    const out = await listFixDrafts(d, forGilligan, { limit: 100 } as never, { batchDeadlineMs: 150 });

    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.data).toHaveLength(100);
    for (const f of out.data) {
      expect(f.cited_refs).toEqual([]);
      // Two hidden at read plus the one dropped at write.
      expect(f.hidden_citation_count).toBe(3);
    }
  });
});

describe('one batched pass per page, narrowed for the asker (#423)', () => {
  /** Skipper sees everything; Gilligan never sees anything of the Howells'. */
  const canAccessFor = () => vi.fn(async (user: string, _type: string, id: string) => user === 'u-skipper' || !id.startsWith('howell'));

  it('the same item cited by ten exceptions is checked once per reader', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => exceptionRow(i, ['api_key', 'howell-key'], null));
    const canAccess = canAccessFor();
    const out = await listExceptions(engineWith(rows), forGilligan, { limit: 10 } as never, canAccess);
    expect(canAccess).toHaveBeenCalledTimes(2);
    // The fourth argument is the degraded-answer hook readersMayMany passes (#438).
    expect(canAccess).toHaveBeenCalledWith('u-skipper', 'bam.api_key', 'howell-key', expect.any(Function));
    expect(canAccess).toHaveBeenCalledWith('u-gilligan', 'bam.api_key', 'howell-key', expect.any(Function));
    expect(out.data.every((e) => e.cited_entity_id === null && e.hidden_citation_count === 1)).toBe(true);
  });

  it('keeps order and shows what both readers may see; without an asker it is the caller alone', async () => {
    const refs = [
      { entity_type: 'github_pr_event', entity_id: 'radio-pr' },
      { entity_type: 'github_pr_event', entity_id: 'howell-pr' },
      { entity_type: 'mystery', entity_id: 'x' },
      { entity_type: 'user', entity_id: 'u-gilligan' },
    ];
    const rows = [draftRow(0, refs), draftRow(1, [refs[1], refs[0]] as typeof refs)];
    const canAccess = canAccessFor();

    const asked = await listFixDrafts({ engine: engineWith(rows), canAccess } as unknown as DecisionDeps, forGilligan, { limit: 10 } as never);
    const [first, second] = asked.data;
    expect(first?.cited_refs.map((r) => r.entity_id)).toEqual(['radio-pr', 'u-gilligan']);
    expect(first?.hidden_citation_count).toBe(2 + 1);
    expect(second?.cited_refs.map((r) => r.entity_id)).toEqual(['radio-pr']);

    const own = await listFixDrafts({ engine: engineWith(rows), canAccess: canAccessFor() } as unknown as DecisionDeps, skipper, { limit: 10 } as never);
    // A ref type with no visibility rule is refused even for the caller.
    expect(own.data[0]?.cited_refs.map((r) => r.entity_id)).toEqual(['radio-pr', 'howell-pr', 'u-gilligan']);
  });

  it('readersMayMany fails closed on a throwing check and never widens past the caller', async () => {
    const throwing = vi.fn(async () => {
      throw new Error('api down');
    });
    const may = await readersMayMany(throwing, skipper, [{ entity_type: 'api_key', entity_id: 'k1' }]);
    expect(may({ entity_type: 'api_key', entity_id: 'k1' })).toBe(false);

    const onlyAsker = vi.fn(async (user: string) => user === 'u-gilligan');
    const narrowed = await readersMayMany(onlyAsker, forGilligan, [{ entity_type: 'user', entity_id: 'u1' }]);
    expect(narrowed({ entity_type: 'user', entity_id: 'u1' })).toBe(false);
  });
});
