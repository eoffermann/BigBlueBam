import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

// The Bond pipeline socket streams deal events. A subscribe holds the same
// gate as GET /deals: an org viewer or higher in every enforcement mode
// (a guest's socket closes with 4003 before the resolver is asked), and
// with enforcement on the role must hold bond.deal.list (4003 otherwise),
// before any pipeline lookup or subscription. Own-only roles (member,
// viewer) get a generic "a deal changed" frame, without the deal id, stage
// or outcome of a colleague's deal; org owners and admins get the event.

const ORG = '91919191-9191-4919-8919-919191919191';
const USER = '92929292-9292-4929-8929-929292929292';
const PIPELINE = '93939393-9393-4939-8939-939393939393';
const DEAL = '94949494-9494-4949-8949-949494949494';

const h = vi.hoisted(() => ({
  getPipeline: vi.fn(async () => ({ id: 'p' })),
  subscribe: vi.fn(async () => undefined),
  onMessage: null as null | ((channel: string, message: string) => void),
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    REDIS_URL: 'redis://localhost:6379',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 'x'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'on',
  } as Record<string, unknown>,
}));

vi.mock('../src/env.js', () => ({ env: h.env }));
vi.mock('ioredis', () => ({
  default: class {
    status = 'ready';
    on(event: string, fn: (channel: string, message: string) => void) {
      if (event === 'message') h.onMessage = fn;
    }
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

import wsRoutes, { redactForOwnOnly } from '../src/routes/ws.routes.js';

let decision: 'allow' | 'deny' = 'deny';
let role = 'guest';
const asked: string[] = [];

async function subscribeOnce(app: FastifyInstance) {
  const frames: Record<string, unknown>[] = [];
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
  return {
    ws,
    frames,
    get close() {
      return close;
    },
  };
}

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
}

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
      role,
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
  h.onMessage = null;
  vi.clearAllMocks();
});

describe('Bond /ws subscribe enforces the deal read permission (BBB_PERMISSIONS_ENFORCE=on)', () => {
  beforeEach(() => {
    h.env.BBB_PERMISSIONS_ENFORCE = 'on';
  });

  it('closes 4003 PERMISSION_DENIED when the role does not hold bond.deal.list', async () => {
    role = 'viewer';
    decision = 'deny';
    const s = await subscribeOnce(app);
    expect(s.close).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
    expect(asked).toEqual(['bond.deal.list']);
    expect(h.getPipeline).not.toHaveBeenCalled();
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('subscribes when the role holds bond.deal.list', async () => {
    role = 'viewer';
    decision = 'allow';
    const s = await subscribeOnce(app);
    expect(s.frames.map((f) => f.type)).toContain('subscribed');
    expect(asked).toEqual(['bond.deal.list']);
    s.ws.terminate();
  });
});

describe.each(['on', 'warn', 'off'] as const)(
  'Bond /ws subscribe holds the org-viewer floor (BBB_PERMISSIONS_ENFORCE=%s)',
  (mode) => {
    beforeEach(() => {
      h.env.BBB_PERMISSIONS_ENFORCE = mode;
    });

    it('closes a guest socket 4003 PERMISSION_DENIED without asking the resolver', async () => {
      role = 'guest';
      decision = 'allow';
      const s = await subscribeOnce(app);
      expect(s.close).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
      expect(asked).toEqual([]);
      expect(h.getPipeline).not.toHaveBeenCalled();
      expect(h.subscribe).not.toHaveBeenCalled();
    });
  },
);

describe('Bond /ws deal events follow the own-only rule', () => {
  const published = JSON.stringify({
    type: 'bond.deal.closed',
    pipeline_id: PIPELINE,
    deal_id: DEAL,
    outcome: 'lost',
  });

  beforeEach(() => {
    h.env.BBB_PERMISSIONS_ENFORCE = 'warn';
    decision = 'allow';
  });

  it("an own-only member gets 'a deal changed', without the deal id, stage or outcome", async () => {
    role = 'member';
    const s = await subscribeOnce(app);
    expect(s.frames.map((f) => f.type)).toContain('subscribed');
    h.onMessage!(`bond:${PIPELINE}`, published);
    await waitFor(() => s.frames.length > 1);
    expect(s.frames.find((f) => f.type !== 'subscribed')).toEqual({
      type: 'bond.deal.changed',
      pipeline_id: PIPELINE,
    });
    s.ws.terminate();
  });

  it('an org admin gets the published event', async () => {
    role = 'admin';
    const s = await subscribeOnce(app);
    h.onMessage!(`bond:${PIPELINE}`, published);
    await waitFor(() => s.frames.length > 1);
    expect(s.frames.find((f) => f.type !== 'subscribed')).toEqual(JSON.parse(published));
    s.ws.terminate();
  });

  it('redactForOwnOnly keeps only the pipeline id', () => {
    expect(JSON.parse(redactForOwnOnly(published))).toEqual({ type: 'bond.deal.changed', pipeline_id: PIPELINE });
    expect(JSON.parse(redactForOwnOnly('not json'))).toEqual({ type: 'bond.deal.changed', pipeline_id: null });
  });
});
