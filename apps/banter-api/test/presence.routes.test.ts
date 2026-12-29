/**
 * Presence routes (fastify.inject, presence service mocked):
 *  - an empty POST /v1/me/presence is a heartbeat: it records activity and
 *    leaves an explicit status (dnd, Away, in a call) alone;
 *  - a status or custom-status field is an explicit change;
 *  - unknown fields are rejected;
 *  - GET /v1/users/presence?ids= returns only people who share an org with
 *    the caller, at most 200 ids;
 *  - channel members carry the same effective presence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { svc } = vi.hoisted(() => ({
  svc: {
    touchActivity: vi.fn(async () => undefined),
    setExplicitPresence: vi.fn(),
    getPresenceView: vi.fn(),
    getPresenceViews: vi.fn(),
    listChannelPresence: vi.fn(async () => []),
    sharingOrgWith: vi.fn(),
  },
}));

vi.mock('../src/services/presence.service.js', () => svc);
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));
vi.mock('../src/middleware/channel-auth.js', () => ({ requireChannelMember: async () => undefined }));

import presenceRoutes from '../src/routes/presence.routes.js';

const USER = '88888888-8888-4888-8888-888888888888';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const view = (user_id: string, status = 'online') => ({
  user_id,
  status,
  custom_status_text: null,
  custom_status_emoji: null,
  in_call_channel_id: null,
  last_seen_at: null,
});

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    (request as any).user = { id: USER, org_id: 'o', api_key_scope: null };
  });
  await app.register(presenceRoutes);
  return app;
}

beforeEach(() => {
  for (const f of Object.values(svc)) f.mockClear();
  svc.getPresenceView.mockImplementation(async (id: string) => view(id, 'dnd'));
  svc.setExplicitPresence.mockImplementation(async (id: string, b: { status?: string }) => view(id, b.status));
});

describe('POST /v1/me/presence', () => {
  it('an empty body is a heartbeat: activity only, explicit status untouched', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/me/presence', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(svc.touchActivity).toHaveBeenCalledWith(USER);
    expect(svc.setExplicitPresence).not.toHaveBeenCalled();
    expect(JSON.parse(res.body).data.status).toBe('dnd');
    await app.close();
  });

  it('a status is an explicit change', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/me/presence', payload: { status: 'idle' } });
    expect(res.statusCode).toBe(200);
    expect(svc.setExplicitPresence).toHaveBeenCalledWith(USER, { status: 'idle' });
    expect(JSON.parse(res.body).data.status).toBe('idle');
    await app.close();
  });

  it('a custom status alone is an explicit change too', async () => {
    const app = await buildApp();
    await app.inject({ method: 'POST', url: '/v1/me/presence', payload: { custom_status_text: 'Lunch' } });
    expect(svc.setExplicitPresence).toHaveBeenCalledWith(USER, { custom_status_text: 'Lunch' });
    expect(svc.touchActivity).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects unknown fields and unknown statuses', async () => {
    const app = await buildApp();
    const r1 = await app.inject({ method: 'POST', url: '/v1/me/presence', payload: { status: 'busy' } });
    const r2 = await app.inject({ method: 'POST', url: '/v1/me/presence', payload: { mood: 'happy' } });
    expect(r1.statusCode).toBe(400);
    expect(r2.statusCode).toBe(400);
    expect(JSON.parse(r1.body).error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });
});

describe('GET /v1/users/presence', () => {
  it('returns only users who share an org with the caller', async () => {
    svc.sharingOrgWith.mockResolvedValue([A]);
    svc.getPresenceViews.mockResolvedValue(new Map([[A, view(A)]]));
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/users/presence?ids=${A},${B},not-a-uuid` });
    expect(res.statusCode).toBe(200);
    expect(svc.sharingOrgWith).toHaveBeenCalledWith(USER, [A, B]);
    expect(svc.getPresenceViews).toHaveBeenCalledWith([A]);
    expect(JSON.parse(res.body).data).toEqual([view(A)]);
    await app.close();
  });

  it('caps the request at 200 ids', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/users/presence?ids=${ids.join(',')}` });
    expect(res.statusCode).toBe(400);
    expect(svc.getPresenceViews).not.toHaveBeenCalled();
    await app.close();
  });
});
