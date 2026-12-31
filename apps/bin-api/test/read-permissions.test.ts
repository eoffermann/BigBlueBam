import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Bin read route enforces the read permission the catalog defines for
// it (bin.asset.list, bin.folder.get, bin.data.get, ...), so the role
// defaults decide who reads Bin, exactly as they do for writes. The built-in
// Guest role holds none of the Bin read grants; Viewer holds them all.
//
// requireCan refuses only when BBB_PERMISSIONS_ENFORCE is 'on', so every
// route also carries an org-role floor that holds in every mode: 'viewer'
// on reads (and on posting a data comment, which viewers hold by default),
// 'member' on the other writes, 'admin' on the scan override and policy.
// The suite runs in 'on' and in 'warn' (the compose default). The resolver
// stub denies the guest and an owner whose role was given no Bin grant
// ('unpermitted'), and allows everyone else.

const ORG = '41414141-4141-4141-8141-414141414141';
const CALLER = '42424242-4242-4242-8242-424242424242';
const ASSET = '43434343-4343-4343-8343-434343434343';
const FOLDER = '44444444-4444-4444-8444-444444444444';
const VERSION = '45454545-4545-4545-8545-454545454545';
const COMMENT = '46464646-4646-4646-8646-464646464646';

const { svc } = vi.hoisted(() => {
  const asset = {
    id: '43434343-4343-4343-8343-434343434343',
    org_id: '41414141-4141-4141-8141-414141414141',
    name: 'file.csv',
    visibility: 'organization',
    project_id: null,
  };
  return {
    svc: {
      listAssets: vi.fn(async () => [asset]),
      listTags: vi.fn(async () => ['t']),
      getAsset: vi.fn(async () => asset),
      presignAssetDownload: vi.fn(async () => ({ url: 'https://files.example/x' })),
      streamAssetDownload: vi.fn(async () => ({
        stream: 'bytes',
        contentType: 'text/plain',
        size: 5,
        filename: 'file.txt',
      })),
      listVersions: vi.fn(async () => []),
      getVersion: vi.fn(async () => ({ id: 'v' })),
      listFolders: vi.fn(async () => [{ id: 'f' }]),
      getFolder: vi.fn(async () => ({ id: 'f' })),
      readData: vi.fn(async () => ({ rows: [] })),
      listComments: vi.fn(async () => []),
      createComment: vi.fn(async () => ({ id: 'c' })),
      getScanOverview: vi.fn(async () => ({ pending: 0 })),
    },
  };
});

vi.mock('../src/env.js', () => ({
  env: { UPLOAD_MAX_FILE_SIZE: 26214400, NODE_ENV: 'test', REDIS_URL: 'redis://localhost:6379' },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/lib/storage.js', () => ({ getMediaDriver: vi.fn(), buildBinObjectKey: vi.fn() }));
vi.mock('../src/lib/broadcast.js', () => ({
  broadcastToAsset: vi.fn(),
  assetChannel: (id: string) => `bin:asset:${id}`,
  presenceKey: (id: string) => `bin:presence:${id}`,
  presenceColor: () => '#000000',
}));
vi.mock('../src/services/asset.service.js', () => {
  class NotFoundError extends Error {}
  class ConflictError extends Error {}
  class StorageError extends Error {}
  class ValidationError extends Error {}
  class ForbiddenError extends Error {}
  return {
    NotFoundError,
    ConflictError,
    StorageError,
    ValidationError,
    ForbiddenError,
    viewerOf: (u: { id: string; org_id: string; role: string }) => ({ id: u.id, org_id: u.org_id, role: u.role }),
    listAssets: svc.listAssets,
    listTags: svc.listTags,
    getAsset: svc.getAsset,
    presignAssetDownload: svc.presignAssetDownload,
    streamAssetDownload: svc.streamAssetDownload,
    hasRangeSupport: () => false,
    listVersions: svc.listVersions,
    getVersion: svc.getVersion,
  };
});
vi.mock('../src/services/folder.service.js', () => {
  class NotFoundError extends Error {}
  return { NotFoundError, listFolders: svc.listFolders, getFolder: svc.getFolder };
});
vi.mock('../src/services/data.service.js', () => {
  class NotFoundError extends Error {}
  class ConflictError extends Error {}
  class UnsupportedFormatError extends Error {}
  return {
    NotFoundError,
    ConflictError,
    UnsupportedFormatError,
    readData: svc.readData,
    listComments: svc.listComments,
    createComment: svc.createComment,
  };
});
vi.mock('../src/services/scan.service.js', () => ({
  resolveScanPolicy: vi.fn(async () => ({ allow_unscanned_access: false })),
  setScanOverride: vi.fn(),
  setOrgScanPolicy: vi.fn(),
  getScanOverview: svc.getScanOverview,
}));
vi.mock('ioredis', () => {
  class FakeRedis {
    status = 'wait';
    on() {
      return this;
    }
    async connect() {
      this.status = 'ready';
    }
    async subscribe() {}
    async unsubscribe() {}
    disconnect() {}
  }
  return { default: FakeRedis };
});

import assetRoutes from '../src/routes/assets.routes.js';
import folderRoutes from '../src/routes/folders.routes.js';
import dataRoutes from '../src/routes/data.routes.js';
import scanRoutes from '../src/routes/scan.routes.js';
import wsRoutes from '../src/routes/ws.routes.js';

type Caller = 'guest' | 'viewer' | 'member' | 'unpermitted';
const ROLE_OF: Record<Caller, string> = { guest: 'guest', viewer: 'viewer', member: 'member', unpermitted: 'owner' };

let current: Caller = 'guest';
const checked: string[] = [];

// The built-in defaults for every Bin read id: Owner, Admin, Member and
// Viewer allowed; Guest denied. 'unpermitted' is an owner whose role was
// given no Bin grant.
function decisionFor(caller: Caller): 'allow' | 'deny' {
  return caller === 'guest' || caller === 'unpermitted' ? 'deny' : 'allow';
}

const reads: Array<{ url: string; permission: string; fn: ReturnType<typeof vi.fn> }> = [
  { url: '/assets', permission: 'bin.asset.list', fn: svc.listAssets },
  { url: '/tags', permission: 'bin.tag.list', fn: svc.listTags },
  { url: `/assets/${ASSET}`, permission: 'bin.asset.get', fn: svc.getAsset },
  { url: `/assets/${ASSET}/download`, permission: 'bin.asset_download.get', fn: svc.presignAssetDownload },
  { url: `/assets/${ASSET}/raw`, permission: 'bin.asset_raw.get', fn: svc.streamAssetDownload },
  { url: `/assets/${ASSET}/versions`, permission: 'bin.asset_version.get', fn: svc.listVersions },
  { url: `/versions/${VERSION}`, permission: 'bin.version.get', fn: svc.getVersion },
  { url: '/folders', permission: 'bin.folder.list', fn: svc.listFolders },
  { url: `/folders/${FOLDER}`, permission: 'bin.folder.get', fn: svc.getFolder },
  { url: `/data/${ASSET}`, permission: 'bin.data.get', fn: svc.readData },
  { url: `/data/${ASSET}/comments`, permission: 'bin.data_comment.get', fn: svc.listComments },
  { url: '/scan/overview', permission: 'bin.asset.list', fn: svc.getScanOverview },
];

// Every Bin write and its org-role floor.
const writes: Array<{ method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; url: string; floor: string }> = [
  { method: 'POST', url: '/assets', floor: 'member' },
  { method: 'PATCH', url: `/assets/${ASSET}`, floor: 'member' },
  { method: 'POST', url: `/assets/${ASSET}/archive`, floor: 'member' },
  { method: 'DELETE', url: `/assets/${ASSET}`, floor: 'member' },
  { method: 'POST', url: '/assets/bulk-delete', floor: 'member' },
  { method: 'POST', url: `/assets/${ASSET}/scan-override`, floor: 'admin' },
  { method: 'POST', url: `/assets/${ASSET}/upload`, floor: 'member' },
  { method: 'POST', url: `/assets/${ASSET}/versions`, floor: 'member' },
  { method: 'POST', url: `/versions/${VERSION}/complete`, floor: 'member' },
  { method: 'POST', url: '/folders', floor: 'member' },
  { method: 'PATCH', url: `/folders/${FOLDER}`, floor: 'member' },
  { method: 'DELETE', url: `/folders/${FOLDER}`, floor: 'member' },
  { method: 'POST', url: `/data/${ASSET}/session`, floor: 'member' },
  { method: 'PATCH', url: `/data/${ASSET}/rows`, floor: 'member' },
  { method: 'POST', url: `/data/${ASSET}/rows`, floor: 'member' },
  { method: 'PATCH', url: `/data/${ASSET}/tree`, floor: 'member' },
  { method: 'POST', url: `/data/${ASSET}/array`, floor: 'member' },
  { method: 'POST', url: `/data/${ASSET}/comments`, floor: 'viewer' },
  { method: 'POST', url: `/data/${ASSET}/comments/${COMMENT}/resolve`, floor: 'member' },
  { method: 'PUT', url: '/scan/policy', floor: 'admin' },
];

type ErrBody = { error?: { code?: string; details?: Array<{ required_role?: string; permission_id?: string }> } };

describe.each(['on', 'warn'] as const)('Bin routes hold their gate (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id: string };
      checked.push(body.permission_id);
      return new Response(JSON.stringify({ data: { decision: decisionFor(current) } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    app = Fastify({ logger: false });
    app.decorate('redis', {
      hgetall: vi.fn(async () => ({})),
      hset: vi.fn(async () => 1),
      hdel: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      publish: vi.fn(async () => 1),
    } as never);
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: ROLE_OF[current],
        is_superuser: false,
        display_name: 'Caller',
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode,
      apiInternalUrl: 'http://api:4000',
      internalSecret: 'x'.repeat(32),
      getCaller: (r) => ({
        user_id: (r as unknown as { user: { id: string } | null }).user?.id ?? null,
        org_id: ORG,
      }),
    });
    await app.register(websocket);
    await app.register(assetRoutes);
    await app.register(folderRoutes);
    await app.register(dataRoutes);
    await app.register(scanRoutes);
    await app.register(wsRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    globalThis.fetch = realFetch;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    checked.length = 0;
  });

  for (const r of reads) {
    it(`the guest role is refused GET ${r.url} by the viewer floor`, async () => {
      current = 'guest';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(403);
      const err = (res.json() as ErrBody).error;
      expect(err?.code).toBe('FORBIDDEN');
      expect(err?.details?.[0]?.required_role).toBe('viewer');
      expect(r.fn).not.toHaveBeenCalled();
    });

    if (mode === 'on') {
      it(`an owner without the grant is refused GET ${r.url} by ${r.permission}`, async () => {
        current = 'unpermitted';
        const res = await app.inject({ method: 'GET', url: r.url });
        expect(res.statusCode).toBe(403);
        const err = (res.json() as ErrBody).error;
        expect(err?.code).toBe('PERMISSION_DENIED');
        expect(checked).toContain(r.permission);
        expect(r.fn).not.toHaveBeenCalled();
      });
    }

    it(`the viewer role reads GET ${r.url}`, async () => {
      current = 'viewer';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(r.permission);
      expect(r.fn).toHaveBeenCalled();
    });
  }

  it('a role below each write floor is refused with 403 and the floor it needs', async () => {
    const failures: string[] = [];
    for (const w of writes) {
      const below: Caller[] = w.floor === 'viewer' ? ['guest'] : w.floor === 'member' ? ['guest', 'viewer'] : ['guest', 'viewer', 'member'];
      for (const caller of below) {
        current = caller;
        const res = await app.inject({ method: w.method, url: w.url, payload: {} });
        let err: ErrBody['error'];
        try {
          err = (res.json() as ErrBody).error;
        } catch {
          err = undefined;
        }
        if (res.statusCode !== 403 || err?.code !== 'FORBIDDEN' || err?.details?.[0]?.required_role !== w.floor) {
          failures.push(`${w.method} ${w.url} as ${caller}: ${res.statusCode} ${err?.code ?? ''} ${err?.details?.[0]?.required_role ?? ''}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('a viewer posts a data comment (viewers hold bin.data_comment.create by default)', async () => {
    current = 'viewer';
    const res = await app.inject({ method: 'POST', url: `/data/${ASSET}/comments`, payload: { shape: 'record', anchor: { row: 0 }, body: 'hello' } });
    expect(res.statusCode).toBe(201);
    expect(svc.createComment).toHaveBeenCalled();
  });

  async function openSocket(caller: Caller) {
    current = caller;
    const frames: Array<Record<string, unknown>> = [];
    let closeCode: number | null = null;
    const ws = await app.injectWS('/ws', {}, {
      onInit: (c) => {
        c.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
        c.on('close', (code: number) => {
          closeCode = code;
        });
      },
    });
    ws.send(JSON.stringify({ type: 'subscribe', asset_id: ASSET }));
    const start = Date.now();
    while (Date.now() - start < 1500 && closeCode === null && !frames.some((f) => f.type === 'subscribed')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    ws.terminate();
    return { frames, closeCode: closeCode as number | null };
  }

  it('the guest role is refused the live data socket with close code 4003', async () => {
    const { frames, closeCode } = await openSocket('guest');
    expect(closeCode).toBe(4003);
    // The viewer floor refuses before the resolver is asked.
    expect(checked).not.toContain('bin.data.get');
    expect(frames.some((f) => f.type === 'subscribed')).toBe(false);
    expect(svc.getAsset).not.toHaveBeenCalled();
  });

  if (mode === 'on') {
    it('an owner without bin.data.get is refused the live data socket with close code 4003', async () => {
      const { frames, closeCode } = await openSocket('unpermitted');
      expect(closeCode).toBe(4003);
      expect(checked).toContain('bin.data.get');
      expect(frames.some((f) => f.type === 'subscribed')).toBe(false);
    });
  }

  it('the viewer role subscribes to the live data socket', async () => {
    const { frames, closeCode } = await openSocket('viewer');
    expect(closeCode).toBeNull();
    expect(checked).toContain('bin.data.get');
    expect(frames.some((f) => f.type === 'subscribed')).toBe(true);
  });
});
