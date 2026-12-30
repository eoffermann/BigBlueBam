import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Viewers and guests are read-only in Bay: they can look at assets,
// versions, annotations and decisions, but cannot open reviews, create
// assets or versions, annotate, decide, archive, or mint or revoke share
// links. Archiving an asset is limited to its creator or an org admin or
// owner, like archiving a Blueprint diagram or hard-deleting a Bin asset.

const ORG = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const CALLER = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const OTHER = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const ASSET = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';
const VERSION = 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5';
const ANNOTATION = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6';
const LINK = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';
const BIN = 'a8a8a8a8-a8a8-4a8a-8a8a-a8a8a8a8a8a8';

const { assetSvc, versionSvc, annotationSvc, decisionSvc, linkSvc, mockSelect, mockUpdate } = vi.hoisted(() => ({
  assetSvc: {
    resolveReviewByBinAsset: vi.fn(async () => ({ id: 'a' })),
    createAsset: vi.fn(async () => ({ id: 'a' })),
    archiveAsset: vi.fn(async () => ({ id: 'a' })),
  },
  versionSvc: { createVersion: vi.fn(async () => ({ id: 'v' })) },
  annotationSvc: {
    createAnnotation: vi.fn(async () => ({ id: 'n', version_id: 'v' })),
    resolveAnnotation: vi.fn(async () => ({ id: 'n', version_id: 'v' })),
  },
  decisionSvc: { setDecision: vi.fn(async () => ({ id: 'd', version_id: 'v' })) },
  linkSvc: {
    createReviewLink: vi.fn(async () => ({ id: 'l' })),
    revokeReviewLink: vi.fn(async () => ({ id: 'l' })),
  },
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, update: mockUpdate },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/broadcast.js', () => ({ broadcastToVersion: vi.fn() }));

describe('Bay write routes check the org role', () => {
  let app: FastifyInstance;
  let currentRole = 'viewer';

  beforeAll(async () => {
    vi.doMock('../src/services/asset.service.js', () => assetSvc);
    vi.doMock('../src/services/version.service.js', () => versionSvc);
    vi.doMock('../src/services/annotation.service.js', () => annotationSvc);
    vi.doMock('../src/services/decision.service.js', () => decisionSvc);
    vi.doMock('../src/services/review-link.service.js', () => linkSvc);
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register((await import('../src/routes/assets.routes.js')).default);
    await app.register((await import('../src/routes/annotations.routes.js')).default);
    await app.register((await import('../src/routes/decisions.routes.js')).default);
    await app.register((await import('../src/routes/review-links.routes.js')).default);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    for (const m of ['asset', 'version', 'annotation', 'decision', 'review-link']) {
      vi.doUnmock(`../src/services/${m}.service.js`);
    }
  });
  beforeEach(() => vi.clearAllMocks());

  const steps: Array<{
    method: 'POST' | 'PUT' | 'DELETE';
    url: string;
    body?: Record<string, unknown>;
    fn: ReturnType<typeof vi.fn>;
  }> = [
    { method: 'POST', url: '/review/resolve', body: { bin_asset_id: BIN }, fn: assetSvc.resolveReviewByBinAsset },
    { method: 'POST', url: '/assets', body: { name: 'Cut 1', media_kind: 'video' }, fn: assetSvc.createAsset },
    { method: 'POST', url: `/assets/${ASSET}/archive`, fn: assetSvc.archiveAsset },
    { method: 'POST', url: `/assets/${ASSET}/versions`, body: {}, fn: versionSvc.createVersion },
    { method: 'POST', url: `/versions/${VERSION}/annotations`, body: { body: 'Fix the seam' }, fn: annotationSvc.createAnnotation },
    { method: 'POST', url: `/annotations/${ANNOTATION}/resolve`, body: { resolved: true }, fn: annotationSvc.resolveAnnotation },
    { method: 'PUT', url: `/versions/${VERSION}/decision`, body: { decision: 'approved' }, fn: decisionSvc.setDecision },
    { method: 'POST', url: '/review-links', body: { asset_id: ASSET }, fn: linkSvc.createReviewLink },
    { method: 'DELETE', url: `/review-links/${LINK}`, fn: linkSvc.revokeReviewLink },
  ];

  const ids = [ASSET, VERSION, ANNOTATION, LINK];
  for (const step of steps) {
    const label = `${step.method} ${ids.reduce((u, id) => u.replace(id, ':id'), step.url)}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
        expect(res.statusCode).toBe(403);
        expect(step.fn).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.fn).toHaveBeenCalledTimes(1);
    });
  }

  it('passes the caller to archiveAsset with their standing', async () => {
    currentRole = 'member';
    await app.inject({ method: 'POST', url: `/assets/${ASSET}/archive` });
    expect(assetSvc.archiveAsset).toHaveBeenCalledWith(ASSET, ORG, { id: CALLER, canArchiveAny: false });
    currentRole = 'admin';
    await app.inject({ method: 'POST', url: `/assets/${ASSET}/archive` });
    expect(assetSvc.archiveAsset).toHaveBeenLastCalledWith(ASSET, ORG, { id: CALLER, canArchiveAny: true });
  });
});

describe('archiveAsset', () => {
  function chain(rows: unknown[]) {
    const obj: any = {};
    for (const m of ['from', 'where', 'set']) obj[m] = vi.fn(() => obj);
    obj.limit = vi.fn(async () => rows);
    obj.returning = vi.fn(async () => rows);
    return obj;
  }
  const asset = (createdBy: string) => ({ id: ASSET, org_id: ORG, created_by: createdBy, archived_at: null });

  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockImplementation(() => chain([{ ...asset(CALLER), archived_at: new Date() }]));
  });

  it("refuses a member archiving someone else's asset, and changes nothing", async () => {
    mockSelect.mockImplementation(() => chain([asset(OTHER)]));
    const svc = await vi.importActual<typeof import('../src/services/asset.service.js')>(
      '../src/services/asset.service.js',
    );
    await expect(svc.archiveAsset(ASSET, ORG, { id: CALLER, canArchiveAny: false })).rejects.toMatchObject({
      name: 'ForbiddenError',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('lets the creator, or an org admin, archive an asset', async () => {
    const svc = await vi.importActual<typeof import('../src/services/asset.service.js')>(
      '../src/services/asset.service.js',
    );
    mockSelect.mockImplementation(() => chain([asset(CALLER)]));
    await svc.archiveAsset(ASSET, ORG, { id: CALLER, canArchiveAny: false });
    mockSelect.mockImplementation(() => chain([asset(OTHER)]));
    await svc.archiveAsset(ASSET, ORG, { id: CALLER, canArchiveAny: true });
    expect(mockUpdate).toHaveBeenCalledTimes(2);
  });
});
