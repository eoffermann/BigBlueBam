import { describe, expect, it } from 'vitest';
import { CONTRACT_INTERNAL_COLUMNS, toPublicContract } from '../src/lib/contract-public.js';
import type { bulwarkContracts } from '../src/db/schema/index.js';

// #432: contract REST responses (and the MCP tools that proxy them) returned the whole
// bulwark_contracts row, including the extraction claim's fencing token and heartbeat.

const row: typeof bulwarkContracts.$inferSelect = {
  id: '11111111-1111-4111-8111-111111111111',
  organization_id: '22222222-2222-4222-8222-222222222222',
  project_id: null,
  title: 'Lagoon Hut Subcontract',
  contract_kind: 'subcontract',
  supersedes_contract_id: null,
  timezone: 'Pacific/Honolulu',
  jurisdiction: null,
  bin_asset_id: '33333333-3333-4333-8333-333333333333',
  counterparty_type: null,
  counterparty_id: null,
  effective_date: null,
  expiry_date: null,
  status: 'active',
  extraction_status: 'running',
  extracted_at: null,
  source_doc_hash: null,
  extraction_claim_token: '44444444-4444-4444-8444-444444444444',
  extraction_claimed_at: new Date('2026-11-29T10:00:00Z'),
  extraction_claim_doc_hash: 'a'.repeat(64),
  extraction_pending_doc_hash: 'b'.repeat(64),
  extraction_pending_at: new Date('2026-11-29T10:05:00Z'),
  extraction_abandon_count: 2,
  extraction_error: null,
  extraction_run_alone: true,
  created_by: '55555555-5555-4555-8555-555555555555',
  created_at: new Date('2026-11-29T09:00:00Z'),
  updated_at: new Date('2026-11-29T10:00:00Z'),
};

describe('toPublicContract (#432)', () => {
  it('drops every internal claim column and keeps the contract data', () => {
    const pub = toPublicContract(row) as Record<string, unknown>;
    for (const k of CONTRACT_INTERNAL_COLUMNS) expect(pub).not.toHaveProperty(k);
    expect(pub).not.toHaveProperty('extraction_claim_token');
    expect(pub).not.toHaveProperty('extraction_claimed_at');
    expect(pub).not.toHaveProperty('extraction_claim_doc_hash');
    expect(pub).not.toHaveProperty('extraction_pending_doc_hash');
    expect(pub).not.toHaveProperty('extraction_abandon_count');
    expect(pub).not.toHaveProperty('extraction_run_alone'); // #463: engine state
    // #452: the parked reason is for people, so it stays on the public contract.
    expect(pub).toHaveProperty('extraction_error', null);
    expect(pub.id).toBe(row.id);
    expect(pub.extraction_status).toBe('running');
    expect(pub.bin_asset_id).toBe(row.bin_asset_id);
  });

  it('does not modify the row it was given', () => {
    toPublicContract(row);
    expect(row.extraction_claim_token).toBe('44444444-4444-4444-8444-444444444444');
  });
});
