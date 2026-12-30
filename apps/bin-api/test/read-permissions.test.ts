import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import { httpPermissionsPlugin } from '@bigbluebam/permissions';

// Every Bin read route enforces the read permission the catalog defines for
// it (bin.asset.list, bin.folder.get, bin.data.get, ...), so the role
// defaults decide who reads Bin, exactly as they do for writes. The built-in
// Guest role holds none of the Bin read grants; Viewer holds them all. The
// permissions plugin runs in 'on' mode against a resolver stub that answers
// the way the built-in defaults do.

const ORG = '41414141-4141-4141-8141-414141414141';
const CALLER = '42424242-4242-4242-8242-424242424242';
const ASSET = '43434343-4343-4343-8343-434343434343';
const FOLDER = '44444444-4444-4444-8444-444444444444';
const VERSION = '45454545-4545-4545-8545-454545454545';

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

let currentRole = 'guest';
const checked: string[] = [];

// The built-in defaults for every Bin read id: Owner, Admin, Member and
// Viewer allowed; Guest denied.
function decisionFor(role: string): 'allow' | 'deny' {
  return role === 'guest' ? 'deny' : 'allow';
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

describe('Bin read routes enforce the read permission', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { permission_id: string };
      checked.push(body.permission_id);
      return new Response(JSON.stringify({ data: { decision: decisionFor(currentRole) } }), {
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
        role: currentRole,
        is_superuser: false,
        display_name: 'Caller',
        api_key_scope: null,
      };
    });
    await app.register(httpPermissionsPlugin, {
      mode: 'on',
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
    it(`the guest role is denied GET ${r.url} (${r.permission})`, async () => {
      currentRole = 'guest';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
      expect(checked).toContain(r.permission);
      expect(r.fn).not.toHaveBeenCalled();
    });

    it(`the viewer role reads GET ${r.url}`, async () => {
      currentRole = 'viewer';
      const res = await app.inject({ method: 'GET', url: r.url });
      expect(res.statusCode).toBe(200);
      expect(checked).toContain(r.permission);
      expect(r.fn).toHaveBeenCalled();
    });
  }

  async function openSocket(role: string) {
    currentRole = role;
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
    expect(checked).toContain('bin.data.get');
    expect(frames.some((f) => f.type === 'subscribed')).toBe(false);
    expect(svc.getAsset).not.toHaveBeenCalled();
  });

  it('the viewer role subscribes to the live data socket', async () => {
    const { frames, closeCode } = await openSocket('viewer');
    expect(closeCode).toBeNull();
    expect(checked).toContain('bin.data.get');
    expect(frames.some((f) => f.type === 'subscribed')).toBe(true);
  });
});
