// The worker blank-file-process job stats and presigns submission
// attachments in the shared uploads bucket. Only keys under the submission's
// own form prefix `blank/<org>/<form>/` (the prefix the upload endpoint uses
// via buildBlankStorageKey) are processed.
//
// Correct behavior: a submission attachment whose key is outside its own
// form's upload prefix is rejected; it is never presigned or marked clean.

import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';

const ORG_B = '00000000-0000-4000-8000-00000000000b';
const FORM_B = '00000000-0000-4000-8000-0000000011b1';
const SUBMISSION = '00000000-0000-4000-8000-0000000011b2';
// An object that belongs to someone else (here a platform backup archive).
const FOREIGN_KEY = 'backups/platform/2026-12-01T03-00-00-000Z-0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f.dump';

const h = vi.hoisted(() => ({
  executed: [] as string[],
  presigned: [] as string[],
}));

function sqlToText(q: any): string {
  const chunks = q?.queryChunks;
  if (!Array.isArray(chunks)) return String(q ?? '');
  return chunks
    .map((c: any) => {
      if (c && Array.isArray(c.value)) return c.value.join('');
      if (c && typeof c === 'object' && 'queryChunks' in c) return sqlToText(c);
      return '?';
    })
    .join('');
}

vi.mock('../../src/utils/db.js', () => ({
  getDb: () => ({
    execute: vi.fn(async (q: any) => {
      const text = sqlToText(q);
      h.executed.push(text);
      if (/SELECT[\s\S]*FROM blank_submissions/i.test(text)) {
        return [
          {
            id: SUBMISSION,
            form_id: FORM_B,
            organization_id: ORG_B,
            org_id: ORG_B,
            attachments: [
              { filename: 'a.pdf', content_type: 'application/pdf', storage_key: FOREIGN_KEY },
            ],
          },
        ];
      }
      if (/FROM blank_forms/i.test(text)) {
        return [{ id: FORM_B, organization_id: ORG_B }];
      }
      return [];
    }),
  }),
}));

vi.mock('../../src/utils/storage.js', () => ({
  statObject: vi.fn(async () => ({ size: 4096, contentType: 'application/pdf' })),
  presignedGetUrl: vi.fn(async (key: string) => {
    h.presigned.push(key);
    return `http://minio/${key}?sig=x`;
  }),
}));

import { processBlankFileProcessJob } from '../../src/jobs/blank-file-process.job.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

describe('blank file processing only accepts keys under the form\'s own prefix', () => {
  it('never presigns or marks clean a storage key outside blank/<org>/<form>/', async () => {
    await processBlankFileProcessJob(
      { id: 'job-1', data: { submission_id: SUBMISSION } } as any,
      logger,
    );

    expect(h.presigned).not.toContain(FOREIGN_KEY);
    const update = h.executed.find((t) => /UPDATE blank_submissions/i.test(t)) ?? '';
    expect(update).not.toContain("file_processing_status = 'completed'");
  });
});
