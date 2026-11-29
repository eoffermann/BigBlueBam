/**
 * #493: a Banter presigned upload URL used to address the attachment's FINAL key for an hour, so
 * the uploader could PUT different bytes after the message was posted and change what everyone
 * downloads. The URL now addresses a staging key for 120 s; posting the message (the grant claim)
 * copies the staged bytes to the final key once, and the final key is never written again.
 *
 * The flow below is the real route code (presign, attachment download) over an in-memory object
 * store that, like S3, accepts any number of PUTs to a presigned URL.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { createInMemoryStorageDriver, type InMemoryStorageDriver } from '@bigbluebam/storage';

const ORG = '11111111-1111-1111-1111-111111111111';
const USER = '88888888-8888-8888-8888-888888888888';
const CH = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ATT = 'a1111111-1111-1111-1111-111111111111';

type Cond = { op: 'eq'; col: string; v: unknown } | { op: 'and'; a: Cond[] };
const matches = (row: Record<string, unknown>, c: Cond): boolean =>
  c.op === 'and' ? c.a.every((x) => matches(row, x)) : row[c.col] === c.v;

vi.mock('drizzle-orm', async (importOriginal) => {
  const orig = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...orig,
    eq: (col: { name: string }, v: unknown) => ({ op: 'eq', col: col.name, v }),
    and: (...a: unknown[]) => ({ op: 'and', a }),
  };
});

// The posted attachment row (joined with its message) the download route reads.
let joined: Array<Record<string, unknown>> = [];
vi.mock('../src/db/index.js', () => ({
  connection: { end: vi.fn() },
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (c: Cond) => ({ limit: async () => joined.filter((r) => matches(r, c)).slice(0, 1) }),
        }),
      }),
    }),
  },
}));
vi.mock('../src/env.js', () => ({
  env: { S3_ENDPOINT: 'http://minio:9000', S3_BUCKET: 'bigbluebam-uploads', S3_REGION: 'us-east-1', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' },
}));
vi.mock('../src/services/settings-cache.js', () => ({ getBanterSettingsCached: async () => null }));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    (request as unknown as { user: unknown }).user = { id: USER, org_id: ORG, role: 'member', is_superuser: false };
  },
  requireScope: () => async () => undefined,
}));
vi.mock('../src/lib/upload-grants.js', () => ({
  originalChannelForKey: async () => CH,
  recordUploadGrant: async () => undefined,
}));
vi.mock('../src/middleware/channel-auth.js', () => ({ requireChannelMember: async () => undefined }));

import fileRoutes from '../src/routes/file.routes.js';
import {
  BANTER_PRESIGN_PUT_TTL_SECONDS,
  StagedObjectTooLargeError,
  StagedUploadChangedError,
  materializeStagedUploads,
} from '../src/lib/staged-uploads.js';

/** An in-memory store whose presigned PUT URLs, like S3's, accept any number of PUTs until expiry. */
function presigningStore(): InMemoryStorageDriver & { putViaUrl(url: string, body: string): Promise<void> } {
  const d = createInMemoryStorageDriver();
  return Object.assign(d, {
    presignPut: async (key: string, ttl: number) => `https://storage.example/${key}?ttl=${ttl}`,
    async putViaUrl(url: string, body: string) {
      const key = new URL(url).pathname.slice(1);
      await d.put(key, Buffer.from(body));
    },
  });
}

let app: FastifyInstance;
let store: ReturnType<typeof presigningStore>;

async function buildApp() {
  const a = Fastify({ logger: false });
  a.decorate('requireCan', () => async () => undefined);
  a.decorateRequest('user', null);
  a.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR' } });
    return reply.status(500).send({ error: { code: 'INTERNAL', message: err.message } });
  });
  await a.register(fileRoutes);
  await a.ready();
  return a;
}

async function presign() {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/files/presigned-upload',
    payload: { filename: 'Rescue sighting.pdf', content_type: 'application/pdf', size_bytes: 20 },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data as { upload_url: string; key: string; expires_in: number; max_size_bytes: number };
}

/** Post the message: the attachment row exists from now on, and the claimed key is materialized. */
async function post(key: string) {
  await materializeStagedUploads(store, [key]);
  joined = [
    {
      id: ATT,
      channel_id: CH,
      is_deleted: false,
      filename: 'Rescue sighting.pdf',
      content_type: 'application/pdf',
      storage_key: key,
      is_stub: false,
    },
  ];
}

async function download() {
  const res = await app.inject({ method: 'GET', url: `/v1/channels/${CH}/attachments/${ATT}` });
  return { status: res.statusCode, body: res.rawPayload.toString('utf8') };
}

beforeEach(async () => {
  joined = [];
  store = presigningStore();
  const storage = await import('../src/lib/storage-driver.js');
  storage.__setBanterStorageDriverForTests(store);
  if (!app) app = await buildApp();
});

describe('Banter presigned uploads write a staging key (#493)', () => {
  it('keeps the contract: the response names the final key; the URL addresses staging for 120 s', async () => {
    const p = await presign();
    expect(p.key).toMatch(/^banter\/uploads\/[0-9a-f-]+-Rescue_sighting\.pdf$/);
    expect(p.expires_in).toBe(120);
    expect(BANTER_PRESIGN_PUT_TTL_SECONDS).toBe(120);
    const target = new URL(p.upload_url).pathname.slice(1);
    expect(target).toBe(p.key.replace('banter/uploads/', 'banter/staging/'));
    expect(target).not.toBe(p.key);
  });

  it('a reused URL cannot change the served bytes after the message is posted', async () => {
    const p = await presign();
    await store.putViaUrl(p.upload_url, 'Smoke on the horizon');
    // Before the post nothing is at the final key, so nothing is served.
    expect(await store.stat(p.key)).toBeNull();

    await post(p.key);
    expect(await download()).toEqual({ status: 200, body: 'Smoke on the horizon' });
    // The staging object is gone once its bytes are in place.
    expect(await store.stat(p.key.replace('banter/uploads/', 'banter/staging/'))).toBeNull();

    // The uploader PUTs different bytes to the same URL (S3 accepts it until the URL expires).
    await store.putViaUrl(p.upload_url, 'Nothing to see here');
    expect(await download()).toEqual({ status: 200, body: 'Smoke on the horizon' });

    // Even a second materialization (a retried claim) never rewrites the final key.
    await materializeStagedUploads(store, [p.key]);
    expect(await download()).toEqual({ status: 200, body: 'Smoke on the horizon' });
  });

  it('a direct (proxied) upload has nothing staged and is left exactly as written', async () => {
    const key = 'banter/uploads/0000-coconut-count.csv';
    await store.put(key, Buffer.from('1204'));
    await materializeStagedUploads(store, [key]);
    expect((await store.getStream(key)).size).toBe(4);
  });

  it('#496: an over-limit staged object is refused before anything is copied, and is deleted', async () => {
    // The presign declared 20 bytes; the PUT carried far more (nothing binds Content-Length).
    const p = await presign();
    const stagingKey = p.key.replace('banter/uploads/', 'banter/staging/');
    await store.putViaUrl(p.upload_url, 'x'.repeat(4096));
    const copies: string[] = [];
    const realCopy = store.copyTo?.bind(store);
    store.copyTo = async (dest, src, o) => {
      copies.push(dest);
      return realCopy?.(dest, src, o);
    };
    const err = await materializeStagedUploads(store, [p.key], { maxBytes: 1024 }).catch((e) => e);
    expect(err).toBeInstanceOf(StagedObjectTooLargeError);
    expect(err).toMatchObject({ size: 4096, maxBytes: 1024, finalKey: p.key });
    expect(copies).toEqual([]);
    expect(await store.stat(p.key)).toBeNull();
    expect(await store.stat(stagingKey)).toBeNull();
  });

  it('#496: returns the real stored size for presigned and direct uploads, whatever the client declared', async () => {
    const p = await presign(); // declared size_bytes: 20
    await store.putViaUrl(p.upload_url, 'Rescue flare seen at dusk, bearing 270');
    const direct = 'banter/uploads/0000-coconut-count.csv';
    await store.put(direct, Buffer.from('1204'));
    const sizes = await materializeStagedUploads(store, [p.key, direct], { maxBytes: 1024 });
    expect(sizes.get(p.key)).toBe(38);
    expect(sizes.get(direct)).toBe(4);
  });

  it('bytes swapped between the inspection and the copy refuse the post; nothing lands at the final key', async () => {
    const p = await presign();
    await store.putViaUrl(p.upload_url, 'version A');
    const realStat = store.stat.bind(store);
    let swapped = false;
    store.stat = async (key: string) => {
      const s = await realStat(key);
      if (!swapped && key.startsWith('banter/staging/')) {
        swapped = true;
        await store.putViaUrl(p.upload_url, 'version B');
      }
      return s;
    };
    await expect(materializeStagedUploads(store, [p.key])).rejects.toBeInstanceOf(StagedUploadChangedError);
    store.stat = realStat;
    expect(await store.stat(p.key)).toBeNull();
  });
});
