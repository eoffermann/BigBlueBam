import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { bulwarkExtractionChunkCount } from '@bigbluebam/shared';
import { fakeLeaseDb, type FakeLeaseDb } from './fake-lease-db.js';

// #426: a worker call to run-extraction that timed out kept running in bulwark-api, and every
// BullMQ retry started another full extraction of the same contract from chunk 0. The engine now
// claims the contract row; a retry that finds the claim answers in_progress and starts nothing.
// These tests run the REAL runExtraction and the REAL claim statements against an in-memory model
// (fake-lease-db.ts); the claim statements run against Postgres in extraction-claim.db.test.ts.

const dialect = new PgDialect();

const h = vi.hoisted(() => ({
  fake: null as unknown as FakeLeaseDb,
  runsInserted: 0,
  runUpdates: [] as Array<Record<string, unknown>>,
  contractUpdates: [] as Array<Record<string, unknown>>,
  llm: vi.fn(),
  logs: [] as Array<{ level: string; obj: Record<string, unknown>; msg: string }>,
  selectRows: [] as unknown[],
}));

// A drizzle builder stand-in that applies each select/insert/update to the fake, rendering the
// WHERE with the real dialect so the claim-token guard on the final contract write is honoured.
function builder(kind: 'select' | 'insert' | 'update', initialTable?: unknown) {
  const st: { table?: unknown; set?: Record<string, unknown>; where?: SQL; values?: Record<string, unknown> } = {
    table: initialTable,
  };
  const resolve = async (): Promise<unknown[]> => {
    const name: string = st.table ? getTableName(st.table as Parameters<typeof getTableName>[0]) : '';
    if (kind === 'select') return h.selectRows; // the prior runs (none unless a test sets them)
    if (kind === 'insert' && name === 'bulwark_extraction_runs') {
      h.runsInserted++;
      return [{ id: `run-${h.runsInserted}` }];
    }
    if (kind === 'insert') return []; // obligations
    if (kind === 'update' && name === 'bulwark_extraction_runs') {
      h.runUpdates.push(st.set ?? {});
      return [];
    }
    if (kind === 'update' && name === 'bulwark_contracts') {
      h.contractUpdates.push(st.set ?? {});
      const params = st.where ? dialect.sqlToQuery(st.where).params : [];
      const contractId = params[0] as string;
      const cur = h.fake.claims.get(contractId);
      if (!cur || !params.includes(cur.token)) return []; // claim guard
      if (st.set && 'extraction_claim_token' in st.set) h.fake.claims.set(contractId, { token: null, claimedAt: null });
      return [{ id: contractId }];
    }
    return [];
  };
  const api: Record<string, unknown> = {};
  for (const m of ['innerJoin', 'orderBy', 'limit', 'returning', 'onConflictDoNothing']) api[m] = () => api;
  api.from = (t: unknown) => {
    st.table = t;
    return api;
  };
  api.where = (w: SQL) => {
    st.where = w;
    return api;
  };
  api.set = (s: Record<string, unknown>) => {
    st.set = s;
    return api;
  };
  api.values = (v: Record<string, unknown>) => {
    st.values = v;
    return api;
  };
  // biome-ignore lint/suspicious/noThenProperty: a thenable stand-in for a drizzle query builder
  api.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => resolve().then(res, rej);
  api.catch = (rej: (e: unknown) => unknown) => resolve().catch(rej);
  return api;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    execute: (q: unknown) => h.fake.execute(q as never),
    select: () => builder('select'),
    insert: (t: unknown) => builder('insert', t),
    update: (t: unknown) => builder('update', t),
  },
}));
vi.mock('@bigbluebam/logging', () => ({
  createLogger: () => {
    const at = (level: string) => (obj: Record<string, unknown>, msg: string) => h.logs.push({ level, obj, msg });
    return { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
  },
}));
vi.mock('../src/services/settings.service.js', () => ({ getSettings: async () => ({ llm_provider_id: 'prov-1' }) }));
vi.mock('../src/services/gate.service.js', () => ({ addBinding: async () => undefined }));
vi.mock('../src/lib/internal-llm.client.js', () => ({ internalLlmChat: h.llm }));
vi.mock('@bigbluebam/shared', async (orig) => ({
  ...(await orig<typeof import('@bigbluebam/shared')>()),
  publishBoltEvent: async () => undefined,
}));

const { runExtraction, beginExtraction, chunkText } = await import('../src/services/extraction.service.js');
const { EXTRACTION_CLAIM_LEASE_MS } = await import('../src/lib/extraction-claim.js');

const ORG = '11111111-1111-4111-8111-111111111111';
const CONTRACT = '22222222-2222-4222-8222-222222222222';
const TEXT = 'Section 12.3 Notice. Subcontractor shall give written notice within 7 days. '.repeat(200); // ~3 chunks
const args = { orgId: ORG, contractId: CONTRACT, sourceText: TEXT, sourceDocHash: 'a'.repeat(64) };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  h.fake = fakeLeaseDb();
  h.fake.claims.set(CONTRACT, { token: null, claimedAt: null });
  h.runsInserted = 0;
  h.runUpdates = [];
  h.contractUpdates = [];
  h.logs = [];
  h.selectRows = [];
  h.llm.mockReset();
  h.llm.mockImplementation(async () => ({ content: '[]' }));
});

describe('bulwark extraction claim (#426)', () => {
  it('a retry while the first extraction is still running starts no second run', async () => {
    const gate = deferred<{ content: string }>();
    h.llm.mockImplementationOnce(() => gate.promise); // attempt 1 stalls on chunk 0 (the worker gave up)

    const first = runExtraction(args);
    await vi.waitFor(() => expect(h.llm).toHaveBeenCalledTimes(1));

    const retry = await runExtraction(args); // BullMQ attempt 2
    expect(retry.status).toBe('in_progress');
    expect(h.runsInserted).toBe(1); // no second run row
    expect(h.llm).toHaveBeenCalledTimes(1); // no second chunk-0 LLM call
    expect(h.logs.some((l) => l.level === 'warn' && l.msg.includes('in progress'))).toBe(true);

    gate.resolve({ content: '[]' });
    const done = await first;
    expect(done.status).toBe('succeeded');
    expect(h.llm).toHaveBeenCalledTimes(chunkText(TEXT).length);
    // The claim is released, so a genuine re-extract can claim again.
    expect(h.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('heartbeats the claim after each chunk', async () => {
    await runExtraction(args);
    const beats = h.fake.statements.filter((s) => s.includes('SET extraction_claimed_at = now()'));
    expect(beats).toHaveLength(chunkText(TEXT).length);
  });

  it('a claim whose holder died is taken over once it is stale, and the abandoned run is closed', async () => {
    h.fake.claims.set(CONTRACT, { token: 'dead-holder', claimedAt: h.fake.now() });
    expect((await runExtraction(args)).status).toBe('in_progress');

    h.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    const r = await runExtraction(args);
    expect(r.status).toBe('succeeded');
    expect(h.runUpdates[0]).toMatchObject({ status: 'failed' }); // the stale 'running' row closed
  });

  it('a run that loses its claim mid-way stops and does not write the contract status', async () => {
    h.llm.mockImplementationOnce(async () => {
      // While chunk 0 is in flight the claim goes stale and another call takes it.
      h.fake.claims.set(CONTRACT, { token: 'successor', claimedAt: h.fake.now() });
      return { content: '[]' };
    });
    const r = await runExtraction(args);
    expect(r.status).toBe('failed');
    expect(h.llm).toHaveBeenCalledTimes(1);
    expect(h.fake.claims.get(CONTRACT)?.token).toBe('successor');
    expect(h.contractUpdates.some((u) => u.extraction_status === 'extracted')).toBe(false);
  });

  it('answers not_found for an unknown contract', async () => {
    h.fake.claims.delete(CONTRACT);
    expect((await runExtraction(args)).status).toBe('not_found');
    expect(h.runsInserted).toBe(0);
  });

  it('a thrown error releases the claim and marks the run failed', async () => {
    h.llm.mockImplementationOnce(async () => {
      throw new Error('boom'); // extractChunk propagates; the chunk loop records failed
    });
    const r = await runExtraction(args);
    expect(['failed', 'partial']).toContain(r.status);
    expect(h.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#428: logs a start line with the chunk count, a line per chunk, and a completion line', async () => {
    const n = chunkText(TEXT).length;
    await runExtraction(args);
    const start = h.logs.find((l) => l.msg.startsWith('bulwark-extract: starting extraction'));
    expect(start?.obj).toMatchObject({ contractId: CONTRACT, chunks: n });
    const perChunk = h.logs.filter((l) => /^bulwark-extract: chunk \d+\/\d+ done$/.test(l.msg));
    expect(perChunk.map((l) => l.obj.chunk)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(perChunk[0]?.obj.elapsedMs).toEqual(expect.any(Number));
    const done = h.logs.at(-1);
    expect(done?.msg).toMatch(/^bulwark-extract: extraction succeeded/);
    expect(done?.obj).toMatchObject({ status: 'succeeded', elapsedMs: expect.any(Number) });
  });

  it('#428: a chunk whose AI call failed is logged with its kind and the run ends partial', async () => {
    h.llm.mockImplementationOnce(async (a: { onFailure?: (k: string) => void }) => {
      a.onFailure?.('timeout');
      return null;
    });
    const r = await runExtraction(args);
    expect(r.status).toBe('partial');
    const warn = h.logs.find((l) => l.level === 'warn' && l.msg.includes('AI call failed'));
    expect(warn?.obj).toMatchObject({ chunk: 1, llmFailure: 'timeout' });
  });

  it('#434: begin answers with the run id before any AI call; finish runs the chunks and releases the claim', async () => {
    const begun = await beginExtraction(args);
    expect(begun.started).toBe(true);
    if (!begun.started) throw new Error('expected a started run');
    expect(begun.runId).toBe('run-1');
    expect(h.llm).not.toHaveBeenCalled();
    expect(h.fake.claims.get(CONTRACT)?.token).not.toBeNull(); // held while the run is pending

    // A duplicate start while it runs starts nothing.
    expect((await beginExtraction(args)).started).toBe(false);

    const r = await begun.finish();
    expect(r.status).toBe('succeeded');
    expect(h.llm).toHaveBeenCalledTimes(chunkText(TEXT).length);
    expect(h.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#437: a run of the same document that ended after the request answers it; no second extraction', async () => {
    const requestedAt = new Date('2026-11-29T10:00:00Z');
    h.selectRows = [
      {
        id: 'run-old',
        status: 'partial',
        source_doc_hash: args.sourceDocHash,
        started_at: new Date('2026-11-29T10:00:05Z'),
        obligations_extracted: 2,
        low_confidence_count: 1,
      },
    ];
    const r = await runExtraction({ ...args, requestedAt });
    expect(r).toMatchObject({ status: 'already_ran', run_id: 'run-old', obligations_extracted: 2 });
    expect(h.runsInserted).toBe(0);
    expect(h.llm).not.toHaveBeenCalled();
    expect(h.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#437: a partial run from before the request (a genuine re-extract) runs again', async () => {
    h.selectRows = [
      {
        id: 'run-old',
        status: 'partial',
        source_doc_hash: args.sourceDocHash,
        started_at: new Date('2026-11-29T09:00:00Z'),
        obligations_extracted: 2,
        low_confidence_count: 0,
      },
    ];
    const r = await runExtraction({ ...args, requestedAt: new Date('2026-11-29T10:00:00Z') });
    expect(r.status).toBe('succeeded');
    expect(h.runsInserted).toBe(1);
  });

  it('#436: a claim held for another version of the document answers busy, not in_progress, and starts nothing', async () => {
    h.fake.claims.set(CONTRACT, { token: 'v1-run', claimedAt: h.fake.now(), docHash: 'b'.repeat(64) });
    const r = await runExtraction(args); // args carries the v2 hash 'a' * 64
    expect(r.status).toBe('busy');
    expect(h.runsInserted).toBe(0);
    expect(h.llm).not.toHaveBeenCalled();
    expect(h.fake.claims.get(CONTRACT)?.token).toBe('v1-run'); // the v1 run keeps its claim

    // Once the v1 run releases the claim, the retry claims it for v2 and extracts.
    h.fake.claims.set(CONTRACT, { token: null, claimedAt: null });
    const retry = await runExtraction(args);
    expect(retry.status).toBe('succeeded');
    expect(h.contractUpdates.some((u) => u.source_doc_hash === args.sourceDocHash && u.extraction_status === 'extracted')).toBe(true);
  });

  it('#436: a claim held for the same document is still a duplicate (in_progress)', async () => {
    h.fake.claims.set(CONTRACT, { token: 'same-run', claimedAt: h.fake.now(), docHash: args.sourceDocHash });
    expect((await runExtraction(args)).status).toBe('in_progress');
  });

  it('#436: the claim records the hash of the document being extracted', async () => {
    const begun = await beginExtraction(args);
    expect(begun.started).toBe(true);
    expect(h.fake.claims.get(CONTRACT)?.docHash).toBe(args.sourceDocHash);
    if (begun.started) await begun.finish();
  });

  it('the worker and the engine count the same chunks', () => {
    for (const n of [0, 1, 5999, 6000, 6001, 11_200, 11_201, 100_000, 1_234_567]) {
      expect(bulwarkExtractionChunkCount(n)).toBe(chunkText('x'.repeat(n)).length);
    }
  });
});
