import { describe, expect, it } from 'vitest';
import {
  bulwarkExtractionBusyDetailSchema,
  bulwarkExtractionRedriveResultSchema,
  bulwarkExtractionRunProgressSchema,
  bulwarkRunExtractionRequestSchema,
  bulwarkRunExtractionResultSchema,
  bulwarkSweepRequestSchema,
} from './bulwark-internal.js';

// #456: the worker-to-bulwark-api extraction contract, shared by the routes (request validation)
// and the worker (response parsing).

const ORG = '11111111-1111-4111-8111-111111111111';
const CONTRACT = '22222222-2222-4222-8222-222222222222';
const RUN = '33333333-3333-4333-8333-333333333333';

describe('bulwark internal extraction contract (#456)', () => {
  it('accepts a well-formed start and refuses a malformed org id or hash', () => {
    const ok = { org_id: ORG, contract_id: CONTRACT, source_text: 'x', source_doc_hash: 'a'.repeat(64), requested_at: '2026-11-29T10:00:00.000Z' };
    expect(bulwarkRunExtractionRequestSchema.safeParse(ok).success).toBe(true);
    expect(bulwarkRunExtractionRequestSchema.safeParse({ ...ok, org_id: 'not-a-uuid' }).success).toBe(false);
    expect(bulwarkRunExtractionRequestSchema.safeParse({ ...ok, source_doc_hash: 'h' }).success).toBe(false);
    expect(bulwarkRunExtractionRequestSchema.safeParse({ ...ok, source_text: undefined }).success).toBe(false);
  });

  it('parses each run-extraction result by status, and refuses an unknown status', () => {
    const base = { obligations_extracted: 0, low_confidence_count: 0 };
    expect(bulwarkRunExtractionResultSchema.parse({ status: 'started', run_id: RUN, ...base }).status).toBe('started');
    expect(bulwarkRunExtractionResultSchema.parse({ status: 'in_progress', run_id: null, ...base }).run_id).toBeNull();
    expect(bulwarkRunExtractionResultSchema.safeParse({ status: 'started', run_id: null, ...base }).success).toBe(false);
    expect(bulwarkRunExtractionResultSchema.safeParse({ status: 'finished', run_id: RUN, ...base }).success).toBe(false);
  });

  it('parses a run status and a busy detail', () => {
    const s = {
      run_id: RUN,
      status: 'running',
      chunk_count: 3,
      last_processed_chunk: -1,
      obligations_extracted: 0,
      low_confidence_count: 0,
      error: null,
      live: true,
    };
    expect(bulwarkExtractionRunProgressSchema.parse(s).live).toBe(true);
    expect(bulwarkExtractionRunProgressSchema.safeParse({ ...s, live: undefined }).success).toBe(false);
    expect(
      bulwarkExtractionBusyDetailSchema.parse({ run_id: RUN, chunk_count: 120, last_processed_chunk: 19, remaining_chunks: 100 }),
    ).toMatchObject({ remaining_chunks: 100 });
  });

  it('sweep bodies take an optional org id, and the re-drive answer carries the reason', () => {
    expect(bulwarkSweepRequestSchema.safeParse({}).success).toBe(true);
    expect(bulwarkSweepRequestSchema.safeParse({ organization_id: 'nope' }).success).toBe(false);
    const r = bulwarkExtractionRedriveResultSchema.parse({
      contracts: [{ org_id: ORG, contract_id: CONTRACT, claimed_at: '2026-11-29T10:00:00.000Z', reason: 'pending_version' }],
    });
    expect(r.contracts[0]?.reason).toBe('pending_version');
  });
});
