import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// PATCH /v1/channels/:id/me: a member sets their own mute and level for a
// channel; the change is pushed to the user's other sockets.

const USER_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555';

const m = vi.hoisted(() => ({
  updateSet: vi.fn(),
  updateResult: [] as unknown[],
  broadcastToUser: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    update: () => ({
      set: (v: unknown) => {
        m.updateSet(v);
        const c = { where: () => c, returning: async () => m.updateResult };
        return c;
      },
    }),
  },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/channel-auth.js', () => ({
  requireChannelMember: async () => {},
  requireChannelAdmin: async () => {},
  requireChannelOwner: async () => {},
}));
vi.mock('../src/services/realtime.js', () => ({
  broadcastToOrg: vi.fn(),
  broadcastToChannel: vi.fn(),
  broadcastToUser: m.broadcastToUser,
}));
vi.mock('../src/services/org-permissions-bridge.js', () => ({ getEffectiveBanterPermissions: vi.fn() }));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({ loadEnrichedActor: vi.fn(), loadEnrichedOrg: vi.fn() }));
vi.mock('../src/services/feed-subscriptions.service.js', () => ({ clearChannelSubscriptions: vi.fn() }));

let app: FastifyInstance;

beforeAll(async () => {
  const { default: channelRoutes } = await import('../src/routes/channel.routes.js');
  app = Fastify();
  app.decorate('requireCan', () => async () => {});
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    request.user = { id: USER_ID, org_id: 'o1' } as never;
  });
  await app.register(channelRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  m.updateSet.mockClear();
  m.broadcastToUser.mockClear();
  m.updateResult = [{ is_muted: true, notifications: 'mentions' }];
});

const patch = (payload: unknown) =>
  app.inject({ method: 'PATCH', url: `/v1/channels/${CHANNEL_ID}/me`, payload: payload as object });

describe('PATCH /v1/channels/:id/me', () => {
  it('updates mute and level and returns the membership settings', async () => {
    const res = await patch({ is_muted: true, notifications: 'mentions' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ channel_id: CHANNEL_ID, is_muted: true, notifications: 'mentions' });
    expect(m.updateSet).toHaveBeenCalledWith({ is_muted: true, notifications: 'mentions' });
  });

  it("broadcasts channel.membership_updated to the user's own sockets", async () => {
    await patch({ is_muted: true });
    expect(m.broadcastToUser).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({
        type: 'channel.membership_updated',
        data: { channel_id: CHANNEL_ID, is_muted: true, notifications: 'mentions' },
      }),
    );
  });

  it('accepts each level', async () => {
    for (const notifications of ['default', 'all', 'mentions', 'none']) {
      expect((await patch({ notifications })).statusCode).toBe(200);
    }
  });

  it('rejects an unknown level, unknown fields and an empty body', async () => {
    expect((await patch({ notifications: 'loud' })).statusCode).toBe(400);
    expect((await patch({ role: 'owner' })).statusCode).toBe(400);
    expect((await patch({})).statusCode).toBe(400);
    expect(m.updateSet).not.toHaveBeenCalled();
  });

  it('404s when the caller has no membership row', async () => {
    m.updateResult = [];
    expect((await patch({ is_muted: false })).statusCode).toBe(404);
    expect(m.broadcastToUser).not.toHaveBeenCalled();
  });
});
