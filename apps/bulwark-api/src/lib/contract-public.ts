import type { bulwarkContracts } from '../db/schema/index.js';

type ContractRow = typeof bulwarkContracts.$inferSelect;

/**
 * bulwark_contracts columns that are engine state, not contract data, and never leave bulwark-api
 * (#432): the extraction claim's fencing token and heartbeat. Every contract the REST surface
 * answers with (and so every MCP tool, which proxies REST) goes through toPublicContract, so a new
 * internal column is hidden by adding it here, in one place.
 */
export const CONTRACT_INTERNAL_COLUMNS = [
  'extraction_claim_token',
  'extraction_claimed_at',
  'extraction_claim_doc_hash',
  'extraction_pending_doc_hash',
  'extraction_pending_at',
  'extraction_abandon_count',
  'extraction_run_alone',
] as const;

export type PublicContract = Omit<ContractRow, (typeof CONTRACT_INTERNAL_COLUMNS)[number]>;

export function toPublicContract(row: ContractRow): PublicContract {
  const out: Record<string, unknown> = { ...row };
  for (const k of CONTRACT_INTERNAL_COLUMNS) delete out[k];
  return out as PublicContract;
}
