// The one bounded read of a Bin document for the extraction jobs (#507): bulwark-extract,
// burn-extract-deliverables, bursar-parse-offer and bursar-derive-scope. Each feeds a document's
// text to an engine, so it needs the bytes whole; before this each called getObjectBuffer with no
// cap, and a member who registered a multi-GB "contract" made the shared worker allocate all of it,
// which can take every queue for every org down, again on each retry or re-drive.
//
// readBinDocument stats the object first and refuses one over the cap without reading a byte, then
// reads through streamObject with the same cap, so a size the storage reports wrongly still cannot
// overrun: the read stops at the first chunk past the limit. The cap is WORKER_DOCUMENT_MAX_BYTES
// (env.ts, default 50 MiB), optionally lowered per call for a job whose engine has a smaller
// ceiling. A refusal is permanent for that version: each job records a reason the person sees and
// does not retry it.
//
// scripts/lib/worker-document-read-single-source.test.mjs fails if one of these jobs reads a Bin
// object any other way.

import { documentReadEnvSchema } from '../env.js';
import { statObject, streamObject, type StorageReadOptions } from './storage.js';

let maxBytesOverride: number | undefined;
let parsedMaxBytes: number | null = null;

/** WORKER_DOCUMENT_MAX_BYTES, parsed once from process.env with the env.ts rule. */
export function workerDocumentMaxBytes(): number {
  if (maxBytesOverride !== undefined) return maxBytesOverride;
  if (parsedMaxBytes === null) parsedMaxBytes = documentReadEnvSchema.parse(process.env).WORKER_DOCUMENT_MAX_BYTES;
  return parsedMaxBytes;
}

/** Test hook: set the cap, or undefined to re-read env. */
export function __setWorkerDocumentMaxBytesForTests(bytes: number | undefined): void {
  maxBytesOverride = bytes;
  parsedMaxBytes = null;
}

export type BinDocumentRead =
  | { outcome: 'read'; buffer: Buffer }
  /** Storage answered that the object does not exist. */
  | { outcome: 'missing' }
  /** Over the cap: refused by its stat before any byte was read, or stopped while reading. */
  | { outcome: 'too_large'; size: number; maxBytes: number };

export interface BinDocumentReadOptions extends StorageReadOptions {
  /** A lower cap for this read (the smaller of this and WORKER_DOCUMENT_MAX_BYTES applies). */
  maxBytes?: number;
}

/**
 * Read a Bin document whole, refusing one larger than the cap. Storage trouble and missing storage
 * configuration are thrown, as by every worker read (#469), so a job retries an outage and never
 * reports it as a deleted or oversized file.
 */
export async function readBinDocument(key: string, opts: BinDocumentReadOptions = {}): Promise<BinDocumentRead> {
  // A per-call cap that is not a positive number (a NaN from a malformed env value) is ignored, so
  // it can never switch the limit off: Math.min with NaN is NaN, and every size compares false.
  const lower = opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : Infinity;
  const maxBytes = Math.min(lower, workerDocumentMaxBytes());
  const read: StorageReadOptions = opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs };
  const stat = await statObject(key, read);
  if (!stat) return { outcome: 'missing' };
  if (stat.size > maxBytes) return { outcome: 'too_large', size: stat.size, maxBytes };

  const chunks: Buffer[] = [];
  const result = await streamObject(
    key,
    (chunk) => {
      chunks.push(chunk);
    },
    { ...read, maxBytes },
  );
  if (!result) return { outcome: 'missing' };
  if (result.outcome === 'too_large') return { outcome: 'too_large', size: result.size, maxBytes };
  return { outcome: 'read', buffer: Buffer.concat(chunks) };
}

/** A byte count in MiB for a person to read, e.g. "50 MiB" or "1.5 MiB". */
export function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const rounded = mib >= 10 ? Math.round(mib) : Math.round(mib * 10) / 10;
  return `${rounded} MiB`;
}
