import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

// GET /files/* serves objects from the shared uploads bucket. It must:
//  - serve user-uploaded bytes with safe headers (nosniff, a sandboxing CSP,
//    attachment disposition for anything that is not an inline-safe type);
//  - only serve an object to a caller who may read it, judged from the key
//    prefix (the owning org, or the owning record for keys without one);
//  - never serve platform backups;
//  - never mark private content as publicly cacheable.

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

const { stored, currentUser, dbRows, dbExecute, getFileStream } = vi.hoisted(() => {
  const stored = { contentType: 'image/png', body: 'FILE-BYTES' };
  const currentUser: { value: Record<string, unknown> } = { value: {} };
  const dbRows: { value: Array<Record<string, unknown>> } = { value: [] };
  const dbExecute = vi.fn(async () => dbRows.value);
  const getFileStream = vi.fn(async () => ({
    stream: Readable.from([Buffer.from(stored.body)]),
    contentType: stored.contentType,
    size: Buffer.byteLength(stored.body),
  }));
  return { stored, currentUser, dbRows, dbExecute, getFileStream };
});

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    S3_BUCKET: 'bigbluebam-uploads',
    UPLOAD_MAX_FILE_SIZE: 26214400,
    LOG_LEVEL: 'silent',
  },
}));
vi.mock('../src/db/index.js', () => ({
  db: { execute: (...a: unknown[]) => dbExecute(...(a as [])) },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/upload.service.js', () => ({
  uploadFile: vi.fn(),
  getFileStream: (...a: unknown[]) => getFileStream(...(a as [])),
}));
vi.mock('../src/services/auth.service.js', () => ({ updateProfile: vi.fn() }));
// shadowOnly is telemetry only (never blocks); stub it so the unbuilt
// @bigbluebam/permissions dist is not needed.
vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => {},
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }
  },
}));

import uploadRoutes from '../src/routes/upload.routes.js';
import { clearLegacyOwnerCache } from '../src/services/file-access.service.js';
import { securityHeadersOnSend } from '../src/plugins/security-headers.js';

function member(orgId: string, extra: Record<string, unknown> = {}) {
  return {
    id: `user-${orgId.slice(0, 4)}`,
    org_id: orgId,
    active_org_id: orgId,
    role: 'member',
    is_superuser: false,
    ...extra,
  };
}

function scriptCapable(contentType: string | undefined): boolean {
  const essence = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return (
    essence === 'text/html' ||
    essence === 'image/svg+xml' ||
    essence === 'application/xhtml+xml' ||
    essence === 'text/xml' ||
    essence === 'application/xml'
  );
}

describe('GET /files/*', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.decorate('requireCan', () => async () => {});
    app.addHook('preHandler', async (req) => {
      (req as unknown as { user: unknown }).user = currentUser.value;
    });
    // The same onSend hook server.ts registers for every response.
    app.addHook('onSend', securityHeadersOnSend);
    await app.register(uploadRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    stored.contentType = 'image/png';
    stored.body = 'FILE-BYTES';
    currentUser.value = member(ORG_A);
    dbRows.value = [];
    dbExecute.mockClear();
    getFileStream.mockClear();
    clearLegacyOwnerCache();
  });

  describe('response headers', () => {
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml']) {
      it(`serves a stored ${type} object as a download, never inline`, async () => {
        stored.contentType = type;
        const res = await app.inject({
          method: 'GET',
          url: `/files/helpdesk/${ORG_A}/${UUID_1}-x.svg`,
        });
        expect(res.statusCode).toBe(200);
        const disposition = String(res.headers['content-disposition'] ?? '');
        expect(/^attachment/i.test(disposition)).toBe(true);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(String(res.headers['content-security-policy'])).toContain('sandbox');
        if (type !== 'image/svg+xml') {
          expect(scriptCapable(res.headers['content-type'] as string)).toBe(false);
        }
      });
    }

    it('serves a stored raster image inline with nosniff and a sandboxing CSP', async () => {
      stored.contentType = 'image/png';
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(String(res.headers['content-disposition'])).toMatch(/^inline/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(String(res.headers['content-security-policy'])).toContain('sandbox');
      expect(res.body).toBe('FILE-BYTES');
    });

    it('serves a stored PDF inline without scripts', async () => {
      stored.contentType = 'application/pdf';
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-doc.pdf` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/pdf');
      expect(String(res.headers['content-disposition'])).toMatch(/^inline/);
      expect(String(res.headers['content-security-policy'])).toContain("script-src 'none'");
    });

    it('treats a malformed stored type as a binary download', async () => {
      stored.contentType = 'image/png, image/png';
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(String(res.headers['content-disposition'])).toMatch(/^attachment/);
    });

    it('sends the server-wide security headers, so private content is never cached', async () => {
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  describe('who may read which key', () => {
    it('refuses a platform backup dump to a member', async () => {
      currentUser.value = member(ORG_B);
      const res = await app.inject({
        method: 'GET',
        url: `/files/backups/platform/2026-12-01T02-00-00-000Z-${UUID_1}.dump`,
      });
      expect([403, 404]).toContain(res.statusCode);
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it('refuses a platform backup dump to a SuperUser as well (backups have their own route)', async () => {
      currentUser.value = member(ORG_B, { is_superuser: true });
      const res = await app.inject({
        method: 'GET',
        url: `/files/backups/platform/2026-12-01T02-00-00-000Z-${UUID_1}.dump`,
      });
      expect(res.statusCode).toBe(404);
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it("refuses another org's Bin object to a member of org B", async () => {
      currentUser.value = member(ORG_B);
      const res = await app.inject({
        method: 'GET',
        url: `/files/${ORG_A}/bin/${UUID_2}/${UUID_3}-plan.pdf`,
      });
      expect([403, 404]).toContain(res.statusCode);
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it('does not serve Bin objects through /files even to their own org (Bin applies its own scan gate)', async () => {
      currentUser.value = member(ORG_A);
      const res = await app.inject({
        method: 'GET',
        url: `/files/${ORG_A}/bin/${UUID_2}/${UUID_3}-plan.pdf`,
      });
      expect(res.statusCode).toBe(404);
    });

    it('an org B user cannot download an org A attachment by key', async () => {
      stored.contentType = 'application/pdf';
      stored.body = 'ORG-A-CONFIDENTIAL-CONTRACT';
      currentUser.value = member(ORG_B);
      const res = await app.inject({ method: 'GET', url: `/files/attachments/${ORG_A}/task-1/contract.pdf` });
      expect(res.body).not.toContain('ORG-A-CONFIDENTIAL-CONTRACT');
      expect([403, 404]).toContain(res.statusCode);
    });

    it('a member of org A can download an org A attachment by key', async () => {
      stored.contentType = 'application/pdf';
      stored.body = 'ORG-A-CONTRACT';
      currentUser.value = member(ORG_A);
      const res = await app.inject({ method: 'GET', url: `/files/attachments/${ORG_A}/task-1/contract.pdf` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('ORG-A-CONTRACT');
    });

    it("refuses an org A upload to a member of org B and serves it to org A's members", async () => {
      currentUser.value = member(ORG_B);
      const denied = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(denied.statusCode).toBe(404);

      currentUser.value = member(ORG_A);
      const allowed = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(allowed.statusCode).toBe(200);
    });

    it('applies the same org rule to Banter and helpdesk uploads', async () => {
      currentUser.value = member(ORG_B);
      for (const key of [`banter/uploads/${ORG_A}/${UUID_1}-a.png`, `helpdesk/${ORG_A}/${UUID_1}-a.png`]) {
        const res = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(res.statusCode).toBe(404);
      }
      currentUser.value = member(ORG_A);
      for (const key of [`banter/uploads/${ORG_A}/${UUID_1}-a.png`, `helpdesk/${ORG_A}/${UUID_1}-a.png`]) {
        const res = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(res.statusCode).toBe(200);
      }
    });

    it('lets a SuperUser read an org-scoped upload from another org (same rule as project access)', async () => {
      currentUser.value = member(ORG_B, { is_superuser: true });
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(res.statusCode).toBe(200);
    });

    it('serves profile pictures to any signed-in user', async () => {
      currentUser.value = member(ORG_B);
      const res = await app.inject({ method: 'GET', url: `/files/avatars/${UUID_1}-${UUID_2}.png` });
      expect(res.statusCode).toBe(200);
    });

    it('serves an upload stored before keys carried an org only to members of the org whose records use it', async () => {
      dbRows.value = [{ kind: 'org', org_id: ORG_A }];
      for (const key of [`uploads/${UUID_1}-old.png`, `banter/uploads/${UUID_1}-old.png`, `helpdesk/${UUID_1}-old.png`]) {
        clearLegacyOwnerCache();
        currentUser.value = member(ORG_A);
        const allowed = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(allowed.statusCode).toBe(200);

        currentUser.value = member(ORG_B);
        const denied = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(denied.statusCode).toBe(404);
      }
    });

    it('refuses an upload stored before keys carried an org when no record uses it', async () => {
      dbRows.value = [];
      currentUser.value = member(ORG_A);
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${UUID_2}-unused.png` });
      expect(res.statusCode).toBe(404);
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it('serves an older profile picture stored under uploads/ to any signed-in user', async () => {
      dbRows.value = [{ kind: 'avatar', org_id: null }];
      currentUser.value = member(ORG_B);
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${UUID_3}-me.png` });
      expect(res.statusCode).toBe(200);
    });

    it('refuses an upload stored before keys carried an org when the owner lookup fails', async () => {
      dbExecute.mockRejectedValueOnce(new Error('lookup failed'));
      currentUser.value = member(ORG_A);
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${UUID_1}-lookup.png` });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('callers who belong to more than one org', () => {
    const twoOrgs = (extra: Record<string, unknown> = {}) =>
      member(ORG_B, {
        org_memberships: [
          { org_id: ORG_A, role: 'member', is_default: true },
          { org_id: ORG_B, role: 'member', is_default: false },
        ],
        ...extra,
      });

    it("serves org A's files to a member of A and B while the request acts in B", async () => {
      currentUser.value = twoOrgs();
      for (const key of [
        `uploads/${ORG_A}/${UUID_1}-pic.png`,
        `banter/uploads/${ORG_A}/${UUID_1}-pic.png`,
        `helpdesk/${ORG_A}/${UUID_1}-pic.png`,
        `attachments/${ORG_A}/slack-imports/${UUID_2}/F1`,
      ]) {
        const res = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(res.statusCode).toBe(200);
      }
    });

    it('serves a Bill receipt to a member of the owning org while the request acts in another', async () => {
      dbRows.value = [{ organization_id: ORG_A }];
      currentUser.value = twoOrgs();
      const res = await app.inject({ method: 'GET', url: `/files/bill/receipts/${UUID_1}.png` });
      expect(res.statusCode).toBe(200);
    });

    it("an API key pinned to org B reads only org B's files, whatever else its user belongs to", async () => {
      currentUser.value = twoOrgs({ api_key_scope: 'read' });
      const denied = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(denied.statusCode).toBe(404);
      const allowed = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_B}/${UUID_1}-pic.png` });
      expect(allowed.statusCode).toBe(200);
    });

    it('refuses org A files to a user who is no longer a member of org A', async () => {
      currentUser.value = member(ORG_B, { org_memberships: [{ org_id: ORG_B, role: 'member', is_default: true }] });
      const res = await app.inject({ method: 'GET', url: `/files/uploads/${ORG_A}/${UUID_1}-pic.png` });
      expect(res.statusCode).toBe(404);
    });

    it('serves a Bill receipt only to the org that owns the expense', async () => {
      dbRows.value = [{ organization_id: ORG_A }];
      currentUser.value = member(ORG_A);
      const allowed = await app.inject({ method: 'GET', url: `/files/bill/receipts/${UUID_1}.png` });
      expect(allowed.statusCode).toBe(200);

      currentUser.value = member(ORG_B);
      const denied = await app.inject({ method: 'GET', url: `/files/bill/receipts/${UUID_1}.png` });
      expect(denied.statusCode).toBe(404);
    });

    it('refuses Bill invoice PDFs and receipts to an org guest of the owning org', async () => {
      dbRows.value = [{ organization_id: ORG_A }];
      currentUser.value = member(ORG_A, { role: 'guest' });
      for (const key of [`bill/invoices/${UUID_1}.pdf`, `bill/receipts/${UUID_1}.png`]) {
        const res = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(res.statusCode).toBe(404);
      }
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it('refuses Bill files to a guest of the owning org while the request acts in another org', async () => {
      dbRows.value = [{ organization_id: ORG_A }];
      currentUser.value = member(ORG_B, {
        org_memberships: [
          { org_id: ORG_A, role: 'guest', is_default: false },
          { org_id: ORG_B, role: 'member', is_default: true },
        ],
      });
      const res = await app.inject({ method: 'GET', url: `/files/bill/invoices/${UUID_1}.pdf` });
      expect(res.statusCode).toBe(404);
    });

    it('serves Bill invoice PDFs to a viewer of the owning org', async () => {
      dbRows.value = [{ organization_id: ORG_A }];
      currentUser.value = member(ORG_A, { role: 'viewer' });
      const res = await app.inject({ method: 'GET', url: `/files/bill/invoices/${UUID_1}.pdf` });
      expect(res.statusCode).toBe(200);
    });

    it('refuses keys that climb out of their prefix', async () => {
      currentUser.value = member(ORG_B);
      const res = await app.inject({
        method: 'GET',
        url: `/files/uploads/${ORG_B}/..%2F..%2F${ORG_A}%2Fbin%2Fx.pdf`,
      });
      expect(res.statusCode).toBe(404);
      expect(getFileStream).not.toHaveBeenCalled();
    });

    it('refuses keys under a prefix that /files does not serve', async () => {
      currentUser.value = member(ORG_A);
      for (const key of [
        `exports/${ORG_A}/${UUID_1}/1.pdf`,
        `slack-imports/${ORG_A}/${UUID_1}.zip`,
        `blank/${ORG_A}/${UUID_1}/${UUID_2}-a.pdf`,
        `beacon-attachments/${ORG_A}/${UUID_1}/${UUID_2}/a.pdf`,
        'something-else/a.png',
      ]) {
        const res = await app.inject({ method: 'GET', url: `/files/${key}` });
        expect(res.statusCode).toBe(404);
      }
      expect(getFileStream).not.toHaveBeenCalled();
    });
  });
});
