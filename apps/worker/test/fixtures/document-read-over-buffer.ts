// A readBinDocument stand-in over a whole-buffer fake (#507), for the job tests written before the
// bounded read: their `getObjectBuffer` mock answers the bytes (or null for a missing object), and
// this maps it to the helper's answer. The size cap itself is tested against a real driver in
// document-size-cap.test.ts.
import type { BinDocumentRead } from '../../src/utils/document-read.js';

export function readBinDocumentOver(
  get: (key: string) => Promise<Buffer | null>,
): (key: string) => Promise<BinDocumentRead> {
  return async (key) => {
    const buffer = await get(key);
    return buffer ? { outcome: 'read', buffer } : { outcome: 'missing' };
  };
}
