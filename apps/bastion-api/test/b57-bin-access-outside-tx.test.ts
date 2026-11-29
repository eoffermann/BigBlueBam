import { describe, expect, it, vi } from 'vitest';
import type { EngineDeps } from '../src/engine/context.js';
import type { BinAssetRow, BinCanAccess, BinLookups } from '../src/lib/bin-asset-access.js';
import { ConflictError, UnavailableError } from '../src/lib/errors.js';
import type { Viewer } from '../src/services/types.js';

// #446 (the #293 rule, as #441): no can_access wait while a transaction is open. Questionnaire
// create and manual-evidence create both attached a Bin file through resolveBinAssetForEvidence
// inside orgTx, so the bin.asset can_access round-trip (up to 5 s) ran with a transaction open.
// Both now read the Bin rows in a transaction, commit, ask can_access, and re-read the asset in
// the write transaction, refusing with 409 BIN_ASSET_CHANGED if it moved in between. A check that
// did not answer is a 503 BIN_ACCESS_UNCONFIRMED and nothing is written (#438). The fake engine
// counts every can_access call made while its transaction is open; it must stay at zero.

vi.mock('../src/env.js', () => ({ env: {} }));
vi.mock('../src/db/index.js', () => ({ db: {}, engineConnection: {}, engineReadConnection: {} }));
vi.mock('../src/lib/queue.js', () => ({ enqueueEvaluationRun: vi.fn() }));
vi.mock('@bigbluebam/storage', () => ({ withStorageTimeout: vi.fn() }));
vi.mock('../src/engine/outbox.js', () => ({ enqueueBastionEvent: vi.fn(async () => undefined) }));
vi.mock('../src/services/ledger-batch.js', () => ({ beginLedgerBatch: async () => null, mapAppendError: (err: unknown) => err }));

const { createQuestionnaire } = await import('../src/services/questionnaires.service.js');
const { createManualEvidence } = await import('../src/services/manual-evidence.service.js');

const ORG = 'org-1';
const ASSET = 'asset-rescue-plan';
const VERSION = 'v1';
const skipper: Viewer = { id: 'u-skipper', org_id: ORG, role: 'owner', is_superuser: false, auth_method: 'session', impersonator_id: null };
const CSV = 'Question,Answer\nDo you keep the radio charged?,\n';

/** An orgTx-compatible fake that knows when its transaction is open and records every statement. */
function fakeWorld(opts: { scan?: string; canAccess?: BinCanAccess } = {}) {
  const state = { inTx: false, txCount: 0, canAccessInTx: 0, canAccessCalls: 0, statements: [] as string[], assetReads: 0 };
  const asset: BinAssetRow = { id: ASSET, org_id: ORG, scan_status: opts.scan ?? 'clean', current_version_id: VERSION };
  const answer = (q: string): unknown[] => {
    state.statements.push(q);
    if (q.includes('INSERT INTO bastion_questionnaires')) return [{ id: 'q-1' }];
    if (q.includes('FROM users u')) return [{ display_name: 'Jonas Grumby' }];
    return [];
  };
  const tx = Object.assign(
    // Called as a tagged template (a statement) or as tx(rows, ...columns) (a bulk-insert helper).
    async (strings: unknown) => (Array.isArray(strings) && 'raw' in strings ? answer(strings.join('?')) : []),
    {
      unsafe: async (text: string) => {
        state.statements.push(text);
        if (text.includes('FROM bastion_questionnaires q')) return [{ id: 'q-1', title: 'Rescue readiness', status: 'mapping', column_map: null, row_count: 1 }];
        if (text.includes('FROM bastion_manual_evidence e')) {
          return [{ id: 'me-1', kind: 'file', title: 'Rescue plan', status: 'pending_scan', sensitivity: 'internal', created_at: '2026-11-29T12:00:00Z', attempts: 0 }];
        }
        return [];
      },
      json: (v: unknown) => v,
    },
  );
  const sql = {
    begin: async (fn: (t: unknown) => Promise<unknown>) => {
      state.inTx = true;
      state.txCount += 1;
      try {
        return await fn(tx);
      } finally {
        state.inTx = false;
      }
    },
  };
  const engine = {
    sql,
    log: { info() {}, warn: vi.fn(), error() {} },
    now: () => new Date('2026-11-29T12:00:00Z'),
    pdHmac: () => 'hmac',
    pdKeyId: 'k1',
  } as unknown as EngineDeps;
  const bin: BinLookups = {
    async loadAsset() {
      if (!state.inTx) throw new Error('Bin rows are read inside a transaction');
      state.assetReads += 1;
      return { ...asset };
    },
    async loadVersion(id) {
      // The current version carries the asset's verdict (migration 0382's trigger, #493).
      return { id, asset_id: ASSET, object_key: 'bin/rescue-plan.csv', size: CSV.length, content_type: 'text/csv', scan_status: asset.scan_status };
    },
  };
  const answerAccess: BinCanAccess = opts.canAccess ?? (async () => true);
  const canAccess: BinCanAccess = vi.fn(async (u: string, t: string, id: string, onDegraded?: () => void) => {
    state.canAccessCalls += 1;
    if (state.inTx) state.canAccessInTx += 1;
    return answerAccess(u, t, id, onDegraded);
  });
  const binStorage = {
    async getStream() {
      return {
        stream: (async function* () {
          yield Buffer.from(CSV);
        })(),
      };
    },
  };
  return { state, asset, engine, bin, canAccess, binStorage };
}

type World = ReturnType<typeof fakeWorld>;

const questionnaireDeps = (w: World) =>
  ({ engine: w.engine, canAccess: w.canAccess, binStorage: w.binStorage, bin: () => w.bin, enqueueAutofill: async () => true }) as never;

const evidenceDeps = (w: World) =>
  ({ engine: w.engine, canAccess: w.canAccess, binStorage: w.binStorage, bin: () => w.bin, enqueueRuns: async () => {}, enqueueIngest: async () => {} }) as never;

const questionnaireBody = { title: 'Rescue readiness', source: { kind: 'bin_asset', bin_asset_id: ASSET } } as never;
const evidenceBody = {
  kind: 'file',
  bin_asset_id: ASSET,
  title: 'Rescue plan',
  source_system: 'Bin',
  owner_user_id: 'u-skipper',
  produced_on: '2026-11-28',
  valid_until: '2027-11-28',
  sensitivity: 'internal',
} as never;

const wrote = (w: World, table: string) => w.state.statements.some((s) => s.includes(`INSERT INTO ${table}`));

/** A can_access that times out: false, reported as not a real answer. */
const timesOut: BinCanAccess = async (_u, _t, _i, onDegraded) => {
  onDegraded?.();
  return false;
};

describe('questionnaire create asks can_access for its Bin file with no transaction open (#446)', () => {
  it('reads in a transaction, checks after commit, re-reads in the write transaction', async () => {
    const w = fakeWorld();
    await createQuestionnaire(questionnaireDeps(w), skipper, questionnaireBody);
    expect(w.state.canAccessCalls).toBe(1);
    expect(w.state.canAccessInTx).toBe(0);
    expect(w.state.assetReads).toBe(2);
    expect(wrote(w, 'bastion_questionnaires')).toBe(true);
  });

  it('refuses with 409 BIN_ASSET_CHANGED when Bin moved to a new version after the check', async () => {
    const w = fakeWorld();
    const swap = w.bin.loadAsset;
    w.bin.loadAsset = async (id) => {
      const a = await swap(id);
      return a && w.state.assetReads > 1 ? { ...a, current_version_id: 'v2' } : a;
    };
    const err = await createQuestionnaire(questionnaireDeps(w), skipper, questionnaireBody).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('BIN_ASSET_CHANGED');
    expect(w.state.canAccessInTx).toBe(0);
    expect(wrote(w, 'bastion_questionnaires')).toBe(false);
  });

  it('a can_access that did not answer is 503 BIN_ACCESS_UNCONFIRMED and writes nothing (#438)', async () => {
    const w = fakeWorld({ canAccess: timesOut });
    const err = await createQuestionnaire(questionnaireDeps(w), skipper, questionnaireBody).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnavailableError);
    expect((err as UnavailableError).code).toBe('BIN_ACCESS_UNCONFIRMED');
    expect(w.state.canAccessInTx).toBe(0);
    expect(wrote(w, 'bastion_questionnaires')).toBe(false);
  });

  it('a refusal stays the plain 404', async () => {
    const w = fakeWorld({ canAccess: async () => false });
    await expect(createQuestionnaire(questionnaireDeps(w), skipper, questionnaireBody)).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(wrote(w, 'bastion_questionnaires')).toBe(false);
  });
});

describe('manual-evidence create asks can_access for its Bin file with no transaction open (#446)', () => {
  it('reads in a transaction, checks after commit, re-reads in the write transaction', async () => {
    const w = fakeWorld({ scan: 'pending' });
    const out = await createManualEvidence(evidenceDeps(w), skipper, evidenceBody);
    expect(out.data.id).toBe('me-1');
    expect(w.state.canAccessCalls).toBe(1);
    expect(w.state.canAccessInTx).toBe(0);
    expect(w.state.assetReads).toBe(2);
    expect(wrote(w, 'bastion_manual_evidence')).toBe(true);
  });

  it('refuses with 409 BIN_ASSET_CHANGED when the scan state changed after the check', async () => {
    const w = fakeWorld({ scan: 'pending' });
    const swap = w.bin.loadAsset;
    w.bin.loadAsset = async (id) => {
      const a = await swap(id);
      return a && w.state.assetReads > 1 ? { ...a, scan_status: 'infected' } : a;
    };
    const err = await createManualEvidence(evidenceDeps(w), skipper, evidenceBody).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('BIN_ASSET_CHANGED');
    expect(w.state.canAccessInTx).toBe(0);
    expect(wrote(w, 'bastion_manual_evidence')).toBe(false);
  });

  it('a can_access that did not answer is 503 BIN_ACCESS_UNCONFIRMED and writes nothing (#438)', async () => {
    const w = fakeWorld({ scan: 'pending', canAccess: timesOut });
    const err = await createManualEvidence(evidenceDeps(w), skipper, evidenceBody).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnavailableError);
    expect((err as UnavailableError).code).toBe('BIN_ACCESS_UNCONFIRMED');
    expect(w.state.canAccessInTx).toBe(0);
    expect(wrote(w, 'bastion_manual_evidence')).toBe(false);
  });
});
