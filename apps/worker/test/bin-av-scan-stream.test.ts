import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createInMemoryStorageDriver, type StorageDriver } from '@bigbluebam/storage';

// #505: bin-av-scan read the whole object into one Buffer (getObjectBuffer) before scanning it, so
// a multi-GB presigned upload exhausted the shared worker, and since the asset stayed pending every
// restart swept it again. The scan now streams the object chunk by chunk (to clamd over INSTREAM,
// or through the EICAR matcher), refuses an object over BIN_AV_SCAN_MAX_BYTES without reading it,
// and stops a clamd stream that passes StreamMaxLength. Each ends `error` (unservable) with a reason.

vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../src/utils/av-config.js', () => ({ resolveAvConfig: vi.fn() }));

const { getDb } = await import('../src/utils/db.js');
const { resolveAvConfig } = await import('../src/utils/av-config.js');
const storage = await import('../src/utils/storage.js');
const { processBinAvScanJob } = await import('../src/jobs/bin-av-scan.job.js');

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}' + '$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const CHUNK = 64 * 1024;
const dialect = new PgDialect();

interface Executed {
  text: string;
  params: unknown[];
}

function fakeDb(pending: unknown[]) {
  const executed: Executed[] = [];
  const db = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const flat = text.replace(/\s+/g, ' ').trim();
      executed.push({ text: flat, params });
      if (/^SELECT/i.test(flat) && /FROM bin_assets/.test(flat) && /scan_status = 'pending'/.test(flat)) return pending;
      if (/^UPDATE /i.test(flat)) return [{ id: 'row' }];
      return [];
    }),
  };
  vi.mocked(getDb).mockReturnValue(db as never);
  return executed;
}

const verdicts = (ex: Executed[]) =>
  ex.filter((e) => /^UPDATE bin_assets SET scan_status = \$1/.test(e.text)).map((e) => e.params[0]);
const errorRows = (ex: Executed[]) => ex.filter((e) => e.text.startsWith('INSERT INTO system_errors'));
const hasCode = (ex: Executed[], code: string) => errorRows(ex).some((e) => e.params.includes(code));

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = () => ({ id: 'j1', data: {} }) as unknown as Job<Record<string, never>>;
const ASSET = { id: 'a1', object_key: 'org/bin/a1/v1/castaway-footage.mp4', current_version_id: 'v1', scan_attempts: 0 };

/**
 * A storage whose object is `chunks` chunks of CHUNK bytes made on demand (never one Buffer), with
 * `reportedSize` as the GET's size. Counts the chunks actually pulled.
 */
function lazyObject(chunks: number, opts: { reportedSize?: number; fill?: (i: number) => Buffer } = {}) {
  const pulled = { count: 0 };
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    getStream: async () => {
      function* gen() {
        for (let i = 0; i < chunks; i++) {
          pulled.count += 1;
          yield opts.fill ? opts.fill(i) : Buffer.alloc(CHUNK, 0x61);
        }
      }
      return {
        stream: Readable.from(gen(), { objectMode: false, highWaterMark: 1 }),
        contentType: 'video/mp4',
        size: opts.reportedSize ?? chunks * CHUNK,
      };
    },
  };
  storage.__setWorkerStorageDriverForTests(driver);
  return pulled;
}

/** A minimal clamd: INSTREAM frames, a StreamMaxLength, and the real replies. */
function fakeClamd(streamMaxLength: number) {
  const seen = { bytes: 0, sessions: 0 };
  const server = net.createServer((socket) => {
    seen.sessions += 1;
    let buf = Buffer.alloc(0);
    let total = 0;
    let body = '';
    let found = false;
    let commandRead = false;
    socket.on('error', () => undefined);
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!commandRead) {
        const nul = buf.indexOf(0);
        if (nul < 0) return;
        buf = buf.subarray(nul + 1);
        commandRead = true;
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          socket.end(found ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
          return;
        }
        if (buf.length < 4 + len) return;
        const frame = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        total += len;
        seen.bytes += len;
        if (total > streamMaxLength) {
          socket.end('INSTREAM size limit exceeded. ERROR\0');
          return;
        }
        // Keep only a tail across frames, enough to find a signature split between two of them.
        const window = body + frame.toString('latin1');
        if (window.includes(EICAR)) found = true;
        body = window.slice(-EICAR.length);
      }
    });
  });
  return new Promise<{ port: number; seen: typeof seen; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ port, seen, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveAvConfig).mockResolvedValue({ mode: 'eicar', clamavHost: null, clamavPort: 3310 });
});

afterEach(() => {
  storage.__setWorkerStorageDriverForTests(undefined);
});

describe('bin-av-scan streams the object and bounds its size (#505)', () => {
  it('an object over BIN_AV_SCAN_MAX_BYTES is refused by its size, not read, and ends error with a reason', async () => {
    const pulled = lazyObject(10, { reportedSize: 4 * 1024 * 1024 * 1024 });
    const ex = fakeDb([ASSET]);
    await processBinAvScanJob(job(), { BIN_AV_SCAN_MAX_BYTES: 1024 * 1024 } as never, logger);
    expect(pulled.count).toBe(0);
    expect(verdicts(ex)).toEqual(['error']);
    expect(hasCode(ex, 'AV_OBJECT_TOO_LARGE')).toBe(true);
    const row = errorRows(ex).find((e) => e.params.includes('AV_OBJECT_TOO_LARGE'));
    expect(row?.params.some((p) => typeof p === 'string' && /over the virus scanner's limit/.test(p))).toBe(true);
  });

  it('a size the GET under-reports is still caught while reading: the read stops at the limit', async () => {
    const pulled = lazyObject(100, { reportedSize: 0 });
    const ex = fakeDb([ASSET]);
    await processBinAvScanJob(job(), { BIN_AV_SCAN_MAX_BYTES: 4 * CHUNK } as never, logger);
    expect(pulled.count).toBeLessThan(10);
    expect(verdicts(ex)).toEqual(['error']);
    expect(hasCode(ex, 'AV_OBJECT_TOO_LARGE')).toBe(true);
  });

  it('a normal object is streamed through in chunks and scans clean', async () => {
    const pulled = lazyObject(48);
    const ex = fakeDb([ASSET]);
    await processBinAvScanJob(job(), {} as never, logger);
    expect(pulled.count).toBe(48);
    expect(verdicts(ex)).toEqual(['clean']);
    expect(errorRows(ex)).toHaveLength(0);
  });

  it('EICAR split across two chunks is still found', async () => {
    const half = Math.floor(EICAR.length / 2);
    lazyObject(8, {
      fill: (i) => {
        const b = Buffer.alloc(CHUNK, 0x61);
        if (i === 3) b.write(EICAR.slice(0, half), CHUNK - half, 'latin1');
        if (i === 4) b.write(EICAR.slice(half), 0, 'latin1');
        return b;
      },
    });
    const ex = fakeDb([ASSET]);
    await processBinAvScanJob(job(), {} as never, logger);
    expect(verdicts(ex)).toEqual(['infected']);
  });

  it('clamav: a normal object streams to clamd over INSTREAM and scans clean', async () => {
    const clamd = await fakeClamd(64 * 1024 * 1024);
    try {
      vi.mocked(resolveAvConfig).mockResolvedValue({ mode: 'clamav', clamavHost: '127.0.0.1', clamavPort: clamd.port });
      const pulled = lazyObject(32);
      const ex = fakeDb([ASSET]);
      await processBinAvScanJob(job(), {} as never, logger);
      expect(pulled.count).toBe(32);
      expect(clamd.seen.bytes).toBe(32 * CHUNK);
      expect(verdicts(ex)).toEqual(['clean']);
    } finally {
      await clamd.close();
    }
  });

  it('clamav: an object past clamd StreamMaxLength stops early and ends error AV_CLAMAV_SIZE_LIMIT', async () => {
    const clamd = await fakeClamd(8 * CHUNK);
    try {
      vi.mocked(resolveAvConfig).mockResolvedValue({ mode: 'clamav', clamavHost: '127.0.0.1', clamavPort: clamd.port });
      const pulled = lazyObject(2_000);
      const ex = fakeDb([ASSET]);
      await processBinAvScanJob(job(), {} as never, logger);
      // The read stopped soon after clamd refused; nowhere near the 2000 chunks (125 MB) offered.
      expect(pulled.count).toBeLessThan(200);
      expect(verdicts(ex)).toEqual(['error']);
      expect(hasCode(ex, 'AV_CLAMAV_SIZE_LIMIT')).toBe(true);
    } finally {
      await clamd.close();
    }
  });

  it('clamav: a last chunk spanning several INSTREAM frames that arrives with EOF is sent whole before the end frame (#510)', async () => {
    const clamd = await fakeClamd(64 * 1024 * 1024);
    try {
      vi.mocked(resolveAvConfig).mockResolvedValue({ mode: 'clamav', clamavHost: '127.0.0.1', clamavPort: clamd.port });
      // One 5.5-frame chunk with the signature in its last frame, then EOF in the same tick (the
      // source ignores pause). An end frame queued between the frames would truncate the scan and
      // clamd would answer OK.
      const size = 5 * CHUNK + CHUNK / 2;
      const last = Buffer.alloc(size, 0x61);
      last.write(EICAR, size - EICAR.length - 10, 'latin1');
      const { EventEmitter } = await import('node:events');
      class EndsWithLastChunk extends EventEmitter {
        constructor() {
          super();
          setImmediate(() => {
            this.emit('data', last);
            this.emit('end');
          });
        }
        pause() {
          return this;
        }
        resume() {
          return this;
        }
        destroy() {
          /* nothing held */
        }
      }
      storage.__setWorkerStorageDriverForTests({
        ...createInMemoryStorageDriver(),
        getStream: async () => ({
          stream: new EndsWithLastChunk() as unknown as NodeJS.ReadableStream,
          contentType: 'application/pdf',
          size,
        }),
      });
      const ex = fakeDb([ASSET]);
      await processBinAvScanJob(job(), {} as never, logger);
      expect(clamd.seen.bytes).toBe(size);
      expect(verdicts(ex)).toEqual(['infected']);
    } finally {
      await clamd.close();
    }
  });

  it('clamav: a found signature is infected', async () => {
    const clamd = await fakeClamd(64 * 1024 * 1024);
    try {
      vi.mocked(resolveAvConfig).mockResolvedValue({ mode: 'clamav', clamavHost: '127.0.0.1', clamavPort: clamd.port });
      lazyObject(4, {
        fill: (i) => {
          const b = Buffer.alloc(CHUNK, 0x61);
          if (i === 3) b.write(EICAR, 100, 'latin1');
          return b;
        },
      });
      const ex = fakeDb([ASSET]);
      await processBinAvScanJob(job(), {} as never, logger);
      expect(verdicts(ex)).toEqual(['infected']);
    } finally {
      await clamd.close();
    }
  });
});
