// Allowed path for the Blank file-process job: an attachment the upload route
// stored for this form (blank/<org>/<form>/<file>) with its declared type is
// stat'ed, presigned and marked clean. A descriptor without a content type, or
// whose stored type disagrees with its extension, is rejected.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const FORM = '00000000-0000-4000-8000-0000000000f1';
const SUBMISSION = '00000000-0000-4000-8000-0000000000s1';
const OWN_KEY = `blank/${ORG}/${FORM}/11111111-1111-4111-8111-111111111111-receipt.pdf`;

const h = vi.hoisted(() => ({
  attachments: [] as Record<string, unknown>[],
  storedType: 'application/pdf' as string | null,
  writes: [] as string[],
}));

function sqlText(q: any): string {
  const chunks = q?.queryChunks;
  if (!Array.isArray(chunks)) return String(q ?? '');
  return chunks
    .map((c: any) => {
      if (c && Array.isArray(c.value)) return c.value.join('');
      if (typeof c === 'string') return c;
      return '';
    })
    .join('');
}

vi.mock('../../src/utils/db.js', () => ({
  getDb: () => ({
    execute: vi.fn(async (q: any) => {
      const text = sqlText(q);
      if (/SELECT[\s\S]*FROM blank_submissions/i.test(text)) {
        return [{ id: SUBMISSION, form_id: FORM, organization_id: ORG, attachments: h.attachments }];
      }
      h.writes.push(text);
      return [];
    }),
  }),
}));

const { statObject, presignedGetUrl } = vi.hoisted(() => ({
  statObject: vi.fn(async () => ({ size: 2048, contentType: h.storedType })),
  presignedGetUrl: vi.fn(async (key: string) => `http://minio/${key}?sig=x`),
}));
vi.mock('../../src/utils/storage.js', () => ({ statObject, presignedGetUrl }));

import { processBlankFileProcessJob } from '../../src/jobs/blank-file-process.job.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const run = () =>
  processBlankFileProcessJob({ id: 'j', data: { submission_id: SUBMISSION } } as unknown as Job, logger);

describe("Blank file processing of the form's own uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.writes = [];
    h.storedType = 'application/pdf';
  });

  it('presigns and marks clean a file uploaded to this form', async () => {
    h.attachments = [{ filename: 'receipt.pdf', content_type: 'application/pdf', storage_key: OWN_KEY }];
    await run();
    expect(presignedGetUrl).toHaveBeenCalledWith(OWN_KEY);
    const update = h.writes.find((t) => /UPDATE blank_submissions/i.test(t)) ?? '';
    expect(update).toContain("file_processing_status = 'completed'");
  });

  it('rejects an attachment without a content type', async () => {
    h.attachments = [{ filename: 'receipt.pdf', storage_key: OWN_KEY }];
    await run();
    expect(presignedGetUrl).not.toHaveBeenCalled();
    const update = h.writes.find((t) => /UPDATE blank_submissions/i.test(t)) ?? '';
    expect(update).toContain("file_processing_status = 'failed'");
  });

  it('rejects a file whose stored type disagrees with its extension', async () => {
    h.attachments = [{ filename: 'receipt.pdf', content_type: 'application/pdf', storage_key: OWN_KEY }];
    h.storedType = 'text/html';
    await run();
    expect(presignedGetUrl).not.toHaveBeenCalled();
  });

  it("rejects a file uploaded to another form of the same org without reading it", async () => {
    h.attachments = [
      {
        filename: 'receipt.pdf',
        content_type: 'application/pdf',
        storage_key: `blank/${ORG}/00000000-0000-4000-8000-0000000000f2/x-receipt.pdf`,
      },
    ];
    await run();
    expect(statObject).not.toHaveBeenCalled();
    expect(presignedGetUrl).not.toHaveBeenCalled();
  });
});
