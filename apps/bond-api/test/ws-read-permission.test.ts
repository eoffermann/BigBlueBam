import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

// The Bond pipeline socket streams deal events. With enforcement on, a
// subscribe asks the resolver for the same read id as GET /deals
// (bond.deal.list) and a role without it (the built-in Guest group) has
// its socket closed with 4003, before any pipeline lookup or subscription.

const ORG = '91919191-9191-4919-8919-919191919191';
const USER = '92929292-9292-4929-8929-929292929292';
const PIPELINE = '93939393-9393-4939-8939-939393939393';

const h = vi.hoisted(() => ({
  getPipeline: vi.fn(async () => ({ id: 'p' })),
  subscribe: vi.fn(async () => undefined),
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    REDIS_URL: 'redis://localhost:6379',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 'x'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'on',
  },
}));
vi.mock('ioredis', () => ({
  default: class {
    status = 'ready';
    on() {}
    async connect() {}
    subscribe = h.subscribe;
    async unsubscribe() {}
    disconnect() {}
  },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/services/pipeline.service.js', () => ({ getPipeline: h.getPipeline }));

import wsRoutes from '../src/routes/ws.routes.js';

let decision: 'allow' | 'deny' = 'deny';
const asked: string[] = [];

async function subscribeOnce(app: FastifyInstance) {
  const frames: { type: string }[] = [];
  let close: { code: number; reason: string } | undefined;
  const ws = await app.injectWS('/ws', {}, {
    onInit(socket) {
      socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
      socket.on('close', (code, reason) => {
        close = { code, reason: reason.toString() };
      });
    },
  });
  ws.send(JSON.stringify({ type: 'subscribe', pipeline_id: PIPELINE }));
  for (let i = 0; i < 200 && !close && !frames.some((f) => f.type === 'subscribed'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return { ws, frames, close };
}

describe('Bond /ws subscribe enforces the deal read permission', () => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      asked.push((JSON.parse(String(init?.body ?? '{}')) as { permission_id: string }).permission_id);
      return new Response(JSON.stringify({ data: { decision } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: unknown }).user = {
        id: USER,
        org_id: ORG,
        active_org_id: ORG,
        role: 'guest',
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(websocket);
    await app.register(wsRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    asked.length = 0;
    vi.clearAllMocks();
  });

  it('closes 4003 PERMISSION_DENIED when the role does not hold bond.deal.list', async () => {
    decision = 'deny';
    const s = await subscribeOnce(app);
    expect(s.close).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
    expect(asked).toEqual(['bond.deal.list']);
    expect(h.getPipeline).not.toHaveBeenCalled();
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('subscribes when the role holds bond.deal.list', async () => {
    decision = 'allow';
    const s = await subscribeOnce(app);
    expect(s.frames.map((f) => f.type)).toContain('subscribed');
    expect(asked).toEqual(['bond.deal.list']);
    s.ws.terminate();
  });
});
