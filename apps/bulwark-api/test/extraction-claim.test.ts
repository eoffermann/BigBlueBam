import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bulwarkExtractionChunkCount } from '@bigbluebam/shared';
import { createFakeExtractionDb, type FakeExtractionDb } from './fake-extraction-db.js';

// #426: a worker call to run-extraction that timed out kept running in bulwark-api, and every
// BullMQ retry started another full extraction of the same contract from chunk 0. The engine now
// claims the contract row; a retry that finds the claim answers in_progress and starts nothing.
// These tests run the REAL runExtraction and the REAL claim statements against an in-memory model
// (fake-lease-db.ts, through fake-extraction-db.ts); the claim statements run against Postgres in
// extraction-claim.db.test.ts.

const h = vi.hoisted(() => ({
  x: null as unknown as FakeExtractionDb,
  llm: vi.fn(),
  logs: [] as Array<{ level: string; obj: Record<string, unknown>; msg: string }>,
  /** How many org scopes are open right now (#450). */
  scopeDepth: 0,
  /** Waiting versions the engine re-queued (#451). */
  requeued: [] as Array<{ data: unknown; pendingAt: string }>,
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    execute: (q: unknown) => h.x.db.execute(q),
    select: () => h.x.db.select(),
    insert: (t: unknown) => h.x.db.insert(t),
    update: (t: unknown) => h.x.db.update(t),
  },
}));
// The real scope reserves an org-bound connection (only under BBB_RLS_ENFORCE); this one counts the
// scopes open, so a test can check what runs inside one and what runs outside (#450).
vi.mock('../src/db/org-scope.js', () => ({
  withOrgScope: async (_orgId: string, fn: () => Promise<unknown>) => {
    h.scopeDepth++;
    try {
      return await fn();
    } finally {
      h.scopeDepth--;
    }
  },
}));
vi.mock('../src/lib/queue.js', () => ({
  enqueuePendingExtraction: (data: unknown, pendingAt: string) => {
    h.requeued.push({ data, pendingAt });
    return Promise.resolve(true);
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
const { EXTRACTION_CLAIM_LEASE_MS, BULWARK_EXTRACTION_MAX_ABANDONS, EXTRACTION_PARKED_REASON } = await import(
  '../src/lib/extraction-claim.js'
);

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
  h.x = createFakeExtractionDb();
  h.x.fake.claims.set(CONTRACT, { token: null, claimedAt: null });
  h.logs = [];
  h.scopeDepth = 0;
  h.requeued = [];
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
    expect(h.x.runsInserted).toBe(1); // no second run row
    expect(h.llm).toHaveBeenCalledTimes(1); // no second chunk-0 LLM call
    expect(h.logs.some((l) => l.level === 'warn' && l.msg.includes('in progress'))).toBe(true);

    gate.resolve({ content: '[]' });
    const done = await first;
    expect(done.status).toBe('succeeded');
    expect(h.llm).toHaveBeenCalledTimes(chunkText(TEXT).length);
    // The claim is released, so a genuine re-extract can claim again.
    expect(h.x.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('heartbeats the claim after each chunk', async () => {
    await runExtraction(args);
    const beats = h.x.fake.statements.filter((s) => s.includes('SET extraction_claimed_at = now()'));
    expect(beats).toHaveLength(chunkText(TEXT).length);
  });

  it('a claim whose holder died is taken over once it is stale, and the abandoned run is closed', async () => {
    h.x.fake.claims.set(CONTRACT, { token: 'dead-holder', claimedAt: h.x.fake.now() });
    expect((await runExtraction(args)).status).toBe('in_progress');

    h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    const r = await runExtraction(args);
    expect(r.status).toBe('succeeded');
    expect(h.x.runUpdates[0]).toMatchObject({ status: 'failed' }); // the stale 'running' row closed
  });

  it('a run that loses its claim mid-way stops and does not write the contract status', async () => {
    h.llm.mockImplementationOnce(async () => {
      // While chunk 0 is in flight the claim goes stale and another call takes it.
      h.x.fake.claims.set(CONTRACT, { token: 'successor', claimedAt: h.x.fake.now() });
      return { content: '[]' };
    });
    const r = await runExtraction(args);
    expect(r.status).toBe('failed');
    expect(h.llm).toHaveBeenCalledTimes(1);
    expect(h.x.fake.claims.get(CONTRACT)?.token).toBe('successor');
    expect(h.x.contractUpdates.some((u) => u.extraction_status === 'extracted')).toBe(false);
  });

  it('answers not_found for an unknown contract', async () => {
    h.x.fake.claims.delete(CONTRACT);
    expect((await runExtraction(args)).status).toBe('not_found');
    expect(h.x.runsInserted).toBe(0);
  });

  it('a thrown error releases the claim and marks the run failed', async () => {
    h.llm.mockImplementationOnce(async () => {
      throw new Error('boom'); // extractChunk propagates; the chunk loop records failed
    });
    const r = await runExtraction(args);
    expect(['failed', 'partial']).toContain(r.status);
    expect(h.x.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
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
    expect(h.x.fake.claims.get(CONTRACT)?.token).not.toBeNull(); // held while the run is pending

    // A duplicate start while it runs starts nothing.
    expect((await beginExtraction(args)).started).toBe(false);

    const r = await begun.finish();
    expect(r.status).toBe('succeeded');
    expect(h.llm).toHaveBeenCalledTimes(chunkText(TEXT).length);
    expect(h.x.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#437: a run of the same document that ended after the request answers it; no second extraction', async () => {
    const requestedAt = new Date('2026-11-29T10:00:00Z');
    h.x.selectRows = [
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
    expect(h.x.runsInserted).toBe(0);
    expect(h.llm).not.toHaveBeenCalled();
    expect(h.x.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#437: a partial run from before the request (a genuine re-extract) runs again', async () => {
    h.x.selectRows = [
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
    expect(h.x.runsInserted).toBe(1);
  });

  it('#436: a claim held for another version of the document answers busy, not in_progress, and starts nothing', async () => {
    h.x.fake.claims.set(CONTRACT, { token: 'v1-run', claimedAt: h.x.fake.now(), docHash: 'b'.repeat(64) });
    const r = await runExtraction(args); // args carries the v2 hash 'a' * 64
    expect(r.status).toBe('busy');
    expect(h.x.runsInserted).toBe(0);
    expect(h.llm).not.toHaveBeenCalled();
    expect(h.x.fake.claims.get(CONTRACT)?.token).toBe('v1-run'); // the v1 run keeps its claim

    // Once the v1 run releases the claim, the retry claims it for v2 and extracts.
    h.x.fake.claims.set(CONTRACT, { token: null, claimedAt: null });
    const retry = await runExtraction(args);
    expect(retry.status).toBe('succeeded');
    expect(h.x.contractUpdates.some((u) => u.source_doc_hash === args.sourceDocHash && u.extraction_status === 'extracted')).toBe(true);
  });

  it('#436: a claim held for the same document is still a duplicate (in_progress)', async () => {
    h.x.fake.claims.set(CONTRACT, { token: 'same-run', claimedAt: h.x.fake.now(), docHash: args.sourceDocHash });
    expect((await runExtraction(args)).status).toBe('in_progress');
  });

  it('#436: the claim records the hash of the document being extracted', async () => {
    const begun = await beginExtraction(args);
    expect(begun.started).toBe(true);
    expect(h.x.fake.claims.get(CONTRACT)?.docHash).toBe(args.sourceDocHash);
    if (begun.started) await begun.finish();
  });

  it('#450: finish holds no org scope while it waits on the AI, and runs every DB step inside one', async () => {
    // The route begins inside the request's scope, then runs finish outside any scope.
    h.scopeDepth = 1;
    const begun = await beginExtraction(args);
    h.scopeDepth = 0;
    if (!begun.started) throw new Error('expected a started run');

    const unscopedStatements: string[] = [];
    h.x.onStatement = (kind) => {
      if (h.scopeDepth === 0) unscopedStatements.push(kind);
    };
    const depthAtAiCall: number[] = [];
    h.llm.mockImplementation(async () => {
      depthAtAiCall.push(h.scopeDepth);
      return {
        content: JSON.stringify([
          { obligation_type: 'notice', title: 'Written notice', clause_ref: '12.3', quote: 'Subcontractor shall give written notice within 7 days' },
        ]),
      };
    });

    const r = await begun.finish();
    expect(r.status).toBe('succeeded');
    expect(depthAtAiCall).toHaveLength(chunkText(TEXT).length);
    expect(depthAtAiCall.every((d) => d === 0)).toBe(true); // no connection held across an AI call
    expect(unscopedStatements).toEqual([]); // every checkpoint, ledger write, finalize and release is bound
    expect(h.x.fake.claims.get(CONTRACT)).toEqual({ token: null, claimedAt: null });
  });

  it('#451: V1 long, V2 short: the refused V2 is recorded, V1 re-queues it when it ends, and the follow-up extracts V2', async () => {
    const V1 = 'b'.repeat(64);
    const V2 = args.sourceDocHash;
    // V1 starts a long run (its first chunk stalls on the AI).
    const gate = deferred<{ content: string }>();
    h.llm.mockImplementationOnce(() => gate.promise);
    const v1 = await beginExtraction({ ...args, sourceDocHash: V1 });
    if (!v1.started) throw new Error('expected V1 to start');
    const v1Done = v1.finish();
    await vi.waitFor(() => expect(h.llm).toHaveBeenCalledTimes(1));

    // V2 arrives while V1 is live (inside its lease) and is refused, with V1's progress for the
    // worker to size its wait.
    h.x.fake.advance(2 * 60_000);
    h.x.selectRows = [{ id: 'run-1', chunk_count: 120, last_processed_chunk: 19 }];
    const refused = await runExtraction({ ...args, requestedAt: new Date(h.x.fake.now() - 1000) });
    h.x.selectRows = [];
    expect(refused).toMatchObject({ status: 'busy', run_id: 'run-1', holder: { chunk_count: 120, last_processed_chunk: 19 } });
    expect(h.x.fake.claims.get(CONTRACT)?.pendingHash).toBe(V2);
    expect(h.requeued).toEqual([]); // V1 still holds the claim

    // Long after V2's own job has given up, V1 finishes and re-queues V2.
    h.x.fake.advance(60 * 60_000);
    gate.resolve({ content: '[]' });
    expect((await v1Done).status).toBe('succeeded');
    const pendingAt = new Date(h.x.fake.claims.get(CONTRACT)?.pendingAt ?? 0).toISOString();
    expect(h.requeued).toEqual([{ data: { org_id: ORG, contract_id: CONTRACT }, pendingAt }]);

    // The re-queued job (created now, after the refusal) extracts V2 and clears the waiting version.
    const v2 = await runExtraction({ ...args, requestedAt: new Date(h.x.fake.now()) });
    expect(v2.status).toBe('succeeded');
    expect(h.x.fake.claims.get(CONTRACT)?.pendingHash).toBeUndefined();
    expect(h.x.contractUpdates.at(-1)).toMatchObject({ source_doc_hash: V2, extraction_status: 'extracted' });
    expect(h.requeued).toHaveLength(1); // nothing left waiting, nothing queued again
  });

  it('#451: a run of an older job for a different document does not clear a newer waiting version', async () => {
    h.x.fake.claims.set(CONTRACT, { token: null, claimedAt: null, pendingHash: 'c'.repeat(64), pendingAt: h.x.fake.now() });
    // A job created before the refusal, extracting another document: the waiting version stays,
    // and is re-queued when this run ends.
    const r = await runExtraction({ ...args, requestedAt: new Date(h.x.fake.now() - 60_000) });
    expect(r.status).toBe('succeeded');
    expect(h.x.fake.claims.get(CONTRACT)?.pendingHash).toBe('c'.repeat(64));
    expect(h.requeued).toHaveLength(1);
  });

  it('#452 / #463: after three runs in a row die mid-way while running alone the contract is parked with a reason, and nothing more runs', async () => {
    // #463: the contract is already confined to running alone, so each death is its own and counts.
    h.x.fake.claims.set(CONTRACT, { token: null, claimedAt: null, runAlone: true });
    // Run 1 starts and its process dies (finish never runs; the claim goes stale).
    const first = await beginExtraction(args);
    expect(first.started).toBe(true);
    for (let cycle = 1; cycle <= 2; cycle++) {
      h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
      h.x.deadRunningRows = 1; // the dead run's row is still 'running'
      const next = await beginExtraction(args); // the re-drive's job
      expect(next.started).toBe(true);
      expect(h.x.fake.claims.get(CONTRACT)?.abandonCount).toBe(cycle);
    }
    // The third run dies too; the fourth start parks the contract instead of running.
    h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    h.x.deadRunningRows = 1;
    const parked = await beginExtraction(args);
    expect(parked.started).toBe(false);
    if (parked.started) throw new Error('expected parked');
    expect(parked.result.status).toBe('parked');
    expect(h.x.runsInserted).toBe(3); // no fourth run row
    expect(h.llm).not.toHaveBeenCalled(); // no AI spent on it
    const claim = h.x.fake.claims.get(CONTRACT);
    expect(claim?.abandonCount).toBe(BULWARK_EXTRACTION_MAX_ABANDONS);
    expect(claim?.parkedReason).toBe(EXTRACTION_PARKED_REASON);
    expect(claim?.token).toBeNull(); // released, so the re-drive tick no longer sees a stale claim
    expect(EXTRACTION_PARKED_REASON).not.toMatch(/[–—]/);
    expect(h.logs.some((l) => l.level === 'warn' && l.msg.includes('parking this contract'))).toBe(true);
  });

  it('#452: a run that reaches its end resets the abandoned-run streak, the confinement and the reason', async () => {
    h.x.fake.claims.set(CONTRACT, { token: 'dead', claimedAt: h.x.fake.now(), abandonCount: 1, runAlone: true });
    h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    h.x.deadRunningRows = 1;
    const begun = await beginExtraction(args);
    expect(h.x.fake.claims.get(CONTRACT)?.abandonCount).toBe(2); // counted once, as it was closed
    if (!begun.started) throw new Error('expected a start');
    expect((await begun.finish()).status).toBe('succeeded');
    expect(h.x.contractUpdates.at(-1)).toMatchObject({ extraction_abandon_count: 0, extraction_error: null, extraction_run_alone: false });
    expect(h.x.fake.claims.get(CONTRACT)).toMatchObject({ abandonCount: 0, runAlone: false });
  });

  it('#463: a graceful stop mid-run marks the run interrupted and never counts it, however often it happens', async () => {
    for (let restart = 1; restart <= 5; restart++) {
      const gate = deferred<{ content: string }>();
      h.llm.mockImplementationOnce(() => gate.promise); // the run is mid-chunk when SIGTERM lands
      const begun = await beginExtraction(args);
      if (!begun.started) throw new Error(`restart ${restart}: expected a start, got ${begun.result.status}`);
      const finished = begun.finish();
      await vi.waitFor(() => expect(h.llm).toHaveBeenCalledTimes(restart));
      expect(await begun.interrupt()).toBe(true);
      const beatsBefore = h.x.fake.statements.filter((s) => s.includes('SET extraction_claimed_at = now()')).length;
      expect(h.x.runUpdates.at(-1)).toMatchObject({ status: 'interrupted' });
      // The claim is expired, not released: the stale-claim re-drive restarts the contract at its
      // next tick, without waiting out the lease.
      const claim = h.x.fake.claims.get(CONTRACT);
      expect(claim?.token).not.toBeNull();
      expect(h.x.fake.now() - (claim?.claimedAt ?? 0)).toBeGreaterThan(EXTRACTION_CLAIM_LEASE_MS);

      gate.resolve({ content: '[]' }); // the AI answers after the interrupt
      expect((await finished).status).toBe('interrupted');
      // Nothing more was written: no checkpoint, no heartbeat renewing the expired claim, no release.
      const beatsAfter = h.x.fake.statements.filter((s) => s.includes('SET extraction_claimed_at = now()')).length;
      expect(beatsAfter).toBe(beatsBefore);
      expect(h.x.fake.claims.get(CONTRACT)?.token).toBe(claim?.token);
      // The successor finds no 'running' row (it is interrupted), so nothing is closed or counted.
      h.x.deadRunningRows = 0;
    }
    expect(h.x.fake.claims.get(CONTRACT)?.abandonCount ?? 0).toBe(0);
    expect(h.x.fake.claims.get(CONTRACT)?.runAlone ?? false).toBe(false);
    expect(h.x.fake.claims.get(CONTRACT)?.parkedReason).toBeUndefined();
  });

  it('#463: a death that cannot be pinned on the contract counts nothing and confines it; three deaths alone then park it', async () => {
    // Run 1 dies while the contract was not confined: the process may have been killed by another
    // document it was sharing with.
    expect((await beginExtraction(args)).started).toBe(true);
    h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    h.x.deadRunningRows = 1;
    expect((await beginExtraction(args)).started).toBe(true);
    expect(h.x.fake.claims.get(CONTRACT)).toMatchObject({ abandonCount: 0, runAlone: true });
    expect(h.logs.some((l) => l.level === 'warn' && l.msg.includes('not counted'))).toBe(true);

    // Runs 2, 3 and 4 die while running alone: each counts, and the third parks it.
    for (const expected of [1, 2]) {
      h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
      h.x.deadRunningRows = 1;
      expect((await beginExtraction(args)).started).toBe(true);
      expect(h.x.fake.claims.get(CONTRACT)?.abandonCount).toBe(expected);
    }
    h.x.fake.advance(EXTRACTION_CLAIM_LEASE_MS + 1000);
    h.x.deadRunningRows = 1;
    const parked = await beginExtraction(args);
    expect(parked.started).toBe(false);
    if (parked.started) throw new Error('expected parked');
    expect(parked.result.status).toBe('parked');
    expect(h.x.fake.claims.get(CONTRACT)).toMatchObject({ abandonCount: BULWARK_EXTRACTION_MAX_ABANDONS, parkedReason: EXTRACTION_PARKED_REASON });
  });

  it('#507: a document file over the worker size cap has plain words for a first and a newer version', async () => {
    const { extractionNotStartedText } = await import('../src/lib/extraction-claim.js');
    const { BulwarkExtractionNotStartedReason } = await import('@bigbluebam/shared');
    expect(BulwarkExtractionNotStartedReason.options).toContain('file_too_large');
    expect(extractionNotStartedText('file_too_large', true)).toMatch(/^Extraction could not start: the document file is too large to read .*50 MiB.*then click Extract\.$/);
    expect(extractionNotStartedText('file_too_large', false)).toMatch(/^The newest version of the document was not extracted: the document file is too large/);
  });

  it('the worker and the engine count the same chunks', () => {
    for (const n of [0, 1, 5999, 6000, 6001, 11_200, 11_201, 100_000, 1_234_567]) {
      expect(bulwarkExtractionChunkCount(n)).toBe(chunkText('x'.repeat(n)).length);
    }
  });
});
