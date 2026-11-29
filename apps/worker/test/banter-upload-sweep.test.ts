import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createInMemoryStorageDriver, type InMemoryStorageDriver } from '@bigbluebam/storage';

// #501: abandoned Banter uploads (banter/staging/ and never-posted banter/uploads/) were never
// deleted. The sweep removes exactly the objects no post can still attach or serve; a referenced
// object is never deleted.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));

const { getDb } = await import('../src/utils/db.js');
const storage = await import('../src/utils/storage.js');
const sweep = await import('../src/jobs/banter-upload-sweep.job.js');

const dialect = new PgDialect();
const NOW = new Date('2026-11-29T12:00:00Z').getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = (data: Record<string, unknown> = {}) =>
  ({ id: 'sweep-1', name: 'daily-upload-sweep', data: { now: new Date(NOW).toISOString(), start_after: '8', ...data } }) as unknown as Job<
    import('../src/jobs/banter-upload-sweep.job.js').BanterUploadSweepJobData
  >;

let store: InMemoryStorageDriver;
let liveGrants: Set<string>;
let attachmentKeys: Set<string>;
let thumbnailKeys: Set<string>;
let systemErrors: unknown[][];

function put(key: string, ageMs: number) {
  store.objects.set(key, { body: Buffer.from(key), contentType: 'application/pdf', modifiedAt: new Date(NOW - ageMs) });
}

beforeEach(() => {
  store = createInMemoryStorageDriver();
  storage.__setWorkerStorageDriverForTests(store);
  liveGrants = new Set();
  attachmentKeys = new Set();
  thumbnailKeys = new Set();
  systemErrors = [];
  vi.mocked(getDb).mockReturnValue({
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const keys = params.map(String);
      if (/INSERT INTO system_errors/i.test(text)) {
        systemErrors.push(params);
        return [];
      }
      if (/FROM banter_upload_grants/i.test(text)) {
        // The rule: only an unexpired (or leased) grant keeps an object.
        expect(text).toMatch(/expires_at > now\(\) OR materialize_lease_until > now\(\)/);
        return keys.filter((k) => liveGrants.has(k)).map((key) => ({ key }));
      }
      if (/FROM banter_message_attachments/i.test(text)) {
        expect(text).toMatch(/thumbnail_key IN/);
        return keys.filter((k) => attachmentKeys.has(k) || thumbnailKeys.has(k)).map((key) => ({ key }));
      }
      return [];
    }),
  } as never);
});

describe('banter-upload-sweep (#501)', () => {
  it('deletes abandoned staging objects and keeps the ones a live grant can still promote', async () => {
    put('banter/staging/aaaa-abandoned.pdf', 2 * HOUR);
    put('banter/staging/bbbb-awaiting-post.pdf', 3 * DAY);
    liveGrants.add('banter/uploads/bbbb-awaiting-post.pdf');
    put('banter/staging/cccc-just-uploaded.pdf', 10 * 60 * 1000);

    const r = await sweep.processBanterUploadSweepJob(job(), logger);

    expect(store.objects.has('banter/staging/aaaa-abandoned.pdf')).toBe(false);
    expect(store.objects.has('banter/staging/bbbb-awaiting-post.pdf')).toBe(true);
    expect(store.objects.has('banter/staging/cccc-just-uploaded.pdf')).toBe(true);
    expect(r).toMatchObject({ deleted: 1, kept_referenced: 1, failed: 0 });
  });

  it('deletes a never-posted upload past the grant TTL, and never a referenced or still-attachable one', async () => {
    const old = sweep.UPLOAD_GRACE_MS + HOUR;
    put('banter/uploads/1111-never-posted.pdf', old);
    put('banter/uploads/2222-posted.pdf', old);
    attachmentKeys.add('banter/uploads/2222-posted.pdf');
    put('banter/uploads/3333-thumbnail.png', old);
    thumbnailKeys.add('banter/uploads/3333-thumbnail.png');
    put('banter/uploads/4444-leased.pdf', old);
    liveGrants.add('banter/uploads/4444-leased.pdf');
    put('banter/uploads/5555-five-days-old.pdf', 5 * DAY);
    put('banter/uploads/nested/6666-not-ours.pdf', old);

    const r = await sweep.processBanterUploadSweepJob(job(), logger);

    expect(store.objects.has('banter/uploads/1111-never-posted.pdf')).toBe(false);
    for (const kept of [
      'banter/uploads/2222-posted.pdf',
      'banter/uploads/3333-thumbnail.png',
      'banter/uploads/4444-leased.pdf',
      'banter/uploads/5555-five-days-old.pdf',
      'banter/uploads/nested/6666-not-ours.pdf',
    ]) {
      expect(store.objects.has(kept), kept).toBe(true);
    }
    expect(r).toMatchObject({ deleted: 1, kept_referenced: 3 });
  });

  it('the wrap-around listing visits every key exactly once wherever it starts', async () => {
    const old = sweep.UPLOAD_GRACE_MS + HOUR;
    for (const p of ['0', '5', '9', 'f']) put(`banter/uploads/${p}000-orphan.pdf`, old);
    const r = await sweep.processBanterUploadSweepJob(job({ start_after: '7' }), logger);
    expect(r.scanned).toBe(4);
    expect(r.deleted).toBe(4);
    expect([...store.objects.keys()]).toEqual([]);
  });

  it('a storage outage stops the sweep, records it on the System Console and fails the job', async () => {
    put('banter/staging/aaaa-abandoned.pdf', 2 * HOUR);
    store.list = async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    };
    await expect(sweep.processBanterUploadSweepJob(job(), logger)).rejects.toThrow('ECONNREFUSED');
    expect(systemErrors).toHaveLength(1);
    expect(JSON.stringify(systemErrors[0])).toContain('BANTER_UPLOAD_SWEEP_FAILED');
    expect(store.objects.has('banter/staging/aaaa-abandoned.pdf')).toBe(true);
  });

  it('does nothing when storage is not configured', async () => {
    storage.__setWorkerStorageDriverForTests(null);
    expect(await sweep.processBanterUploadSweepJob(job(), logger)).toMatchObject({ scanned: 0, deleted: 0 });
  });

  it('its prefixes and grant TTL match banter-api (the worker cannot import an app)', () => {
    const banter = join(import.meta.dirname, '..', '..', 'banter-api', 'src', 'lib');
    const read = (f: string) => readFileSync(join(banter, f), 'utf8');
    expect(read('staged-uploads.ts')).toContain(`BANTER_STAGING_PREFIX = '${sweep.BANTER_STAGING_PREFIX}'`);
    expect(read('attachment-download.ts')).toContain(`BANTER_UPLOAD_PREFIX = '${sweep.BANTER_UPLOAD_PREFIX}'`);
    expect(read('upload-grants.ts')).toContain('UPLOAD_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000');
    expect(sweep.UPLOAD_GRANT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});
