import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';

// The worker's processAttachment records a download_url for each submission
// attachment, which GET /v1/submissions/:id/files/:idx then streams to the
// form's org. Correct behavior: a storage_key outside the blank/<org>/<form>/
// prefix that the upload route issues is rejected and never presigned.

vi.mock('../../src/utils/db.js', () => ({
  getDb: vi.fn(),
}));

const { statObject, presignedGetUrl } = vi.hoisted(() => ({
  statObject: vi.fn(async () => ({ size: 1234, contentType: 'application/zip' })),
  presignedGetUrl: vi.fn(
    async (key: string) => `http://minio:9000/bigbluebam-uploads/${key}?X-Amz-Signature=abc`,
  ),
}));

vi.mock('../../src/utils/storage.js', () => ({
  statObject,
  presignedGetUrl,
}));

import { processBlankFileProcessJob } from '../../src/jobs/blank-file-process.job.js';
import { getDb } from '../../src/utils/db.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

/** Collect every primitive string reachable from a drizzle sql`` object. */
function collectStrings(value: unknown, seen = new Set<unknown>(), out: string[] = []): string[] {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  for (const key of Object.keys(value as object)) {
    collectStrings((value as Record<string, unknown>)[key], seen, out);
  }
  return out;
}

const FOREIGN_KEY = 'uploads/00000000-0000-0000-0000-0000000000aa/contract-final.zip';

describe('blank file processing only accepts its own storage keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a submission pointing at another org object is not marked clean or presigned', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: '00000000-0000-0000-0000-0000000000s1',
          attachments: [{ filename: 'a.zip', storage_key: FOREIGN_KEY }],
          // Present for a fix that needs the form/org to build the prefix.
          form_id: '00000000-0000-0000-0000-0000000000f1',
          organization_id: '00000000-0000-0000-0000-0000000000bb',
        },
      ])
      .mockResolvedValue([]);
    vi.mocked(getDb).mockReturnValue({ execute } as any);

    await processBlankFileProcessJob(
      { id: 'job-1', data: { submission_id: '00000000-0000-0000-0000-0000000000s1' } } as unknown as Job,
      logger,
    );

    expect(presignedGetUrl).not.toHaveBeenCalledWith(FOREIGN_KEY);

    const writes = execute.mock.calls.slice(1).map((c) => collectStrings(c[0]).join(' '));
    const processedJson = writes.find((s) => s.includes('scan_result')) ?? '';
    expect(processedJson).not.toContain('"scan_result":"clean"');
  });
});
