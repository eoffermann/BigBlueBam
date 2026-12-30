// GET /v1/link-preview fetches only public internet destinations: docker
// service names, RFC1918, loopback and link-local addresses are refused
// with 400 before any request is made, and a redirect to one of them is
// not followed. Public pages still get a preview.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) {
      return reply.status(401).send({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: [], request_id: request.id },
      });
    }
  },
}));

import linkPreviewRoutes from '../src/routes/link-preview.routes.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    (request as any).user = {
      id: '88888888-8888-8888-8888-888888888888',
      org_id: '11111111-1111-1111-1111-111111111111',
      role: 'member',
      is_superuser: false,
    };
  });
  await app.register(linkPreviewRoutes);
  return app;
}

const HTML = '<html><head><title>Example Page</title><meta property="og:image" content="javascript:alert(1)"></head></html>';

describe('link preview destinations', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    fetchSpy = vi.fn(async () =>
      new Response(HTML, { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  for (const target of [
    'http://minio:9000/',
    'http://10.1.2.3/',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.2/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://qdrant.railway.internal/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'ftp://93.184.216.34/',
    'http://93.184.216.34:22/',
    'https://93.184.216.34:8443/',
  ]) {
    it(`refuses ${target} without fetching it`, async () => {
      const app = await buildApp();
      const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent(target)}` });
      await app.close();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
    });
  }

  describe('with operator exemptions set for other purposes', () => {
    const VARS = [
      'BBB_OUTBOUND_ALLOWED_HOSTS',
      'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
      'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
    ];
    beforeEach(() => {
      for (const v of VARS) process.env[v] = 'ollama,minio';
      process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'http://minio:9000/gilligan-feeds/';
    });
    afterEach(() => {
      for (const v of [...VARS, 'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES']) delete process.env[v];
    });

    for (const target of ['http://ollama:11434/api/tags', 'http://minio:9000/gilligan-feeds/x.ics']) {
      it(`still refuses ${target} without fetching it`, async () => {
        const app = await buildApp();
        const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent(target)}` });
        await app.close();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(400);
      });
    }

    it('does not follow a public redirect to an exempt host', async () => {
      fetchSpy.mockImplementationOnce(async () =>
        new Response(null, { status: 302, headers: { location: 'http://ollama:11434/' } }),
      );
      const app = await buildApp();
      const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent('https://93.184.216.34/r')}` });
      await app.close();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.json()).toEqual({ data: null });
    });
  });

  it('does not follow a redirect to an internal host', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      new Response(null, { status: 302, headers: { location: 'http://minio:9001/' } }),
    );
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent('https://93.184.216.34/r')}` });
    await app.close();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: null });
  });

  it('does not follow a redirect to a public host on a non-web port', async () => {
    fetchSpy.mockImplementationOnce(async () =>
      new Response(null, { status: 302, headers: { location: 'http://93.184.216.34:6379/' } }),
    );
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent('https://93.184.216.34/r')}` });
    await app.close();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.json()).toEqual({ data: null });
  });

  it('previews a public page and drops non-http image URLs', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/link-preview?url=${encodeURIComponent('https://93.184.216.34/page')}` });
    await app.close();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { title: string; image?: string } };
    expect(body.data.title).toBe('Example Page');
    expect(body.data.image).toBeUndefined();
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe('manual');
  });
});
