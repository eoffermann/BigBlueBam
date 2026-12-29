/**
 * POST /v1/channels/:id/messages may only attach objects the caller's org
 * uploaded through POST /v1/files/upload (banter/uploads/<org>/<file>).
 * Any other key is a 400 and nothing is written.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '88888888-8888-4888-8888-888888888888';
const CH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_1 = '33333333-3333-4333-8333-333333333333';

const { inserts } = vi.hoisted(() => ({ inserts: [] as unknown[] }));

// Every select/update chain resolves to one channel-shaped row; inserts echo
// their values back with an id.
function chain(result: unknown[]): any {
  const target = function () {} as unknown as object;
  const proxy: any = new Proxy(target, {
    get(_t, prop) {
      if (prop === 'then') {
        return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
      }
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

vi.mock('../src/db/index.js', () => {
  const channelRow = {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    org_id: '11111111-1111-4111-8111-111111111111',
    quiet_hours_policy: null,
    name: 'general',
    slug: 'general',
    type: 'public',
    project_id: null,
  };
  return {
    db: {
      select: () => chain([channelRow]),
      update: () => chain([]),
      delete: () => chain([]),
      insert: () => ({
        values: (v: Record<string, unknown> | Array<Record<string, unknown>>) => ({
          returning: async () => {
            inserts.push(v);
            return Array.isArray(v) ? v.map((row, i) => ({ id: `att-${i}`, ...row })) : [{ id: 'msg-1', ...v }];
          },
        }),
      }),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => undefined,
}));
vi.mock('../src/middleware/channel-auth.js', () => ({ requireChannelMember: async () => undefined }));
vi.mock('../src/services/realtime.js', () => ({
  broadcastToChannel: vi.fn(),
  broadcastToOrg: vi.fn(),
  broadcastToUser: vi.fn(),
  setRedisPublisher: vi.fn(),
}));
vi.mock('../src/services/notification-queue.js', () => ({
  extractMentions: () => [],
  resolveMentionsToUsers: async () => [],
}));
vi.mock('../src/services/feed-queue.js', () => ({ enqueueFeedFanin: vi.fn() }));
vi.mock('../src/lib/notify.js', () => ({
  emitNotification: vi.fn(),
  channelDeepLink: () => '',
  dmDeepLink: () => '',
  threadDeepLink: () => '',
}));
vi.mock('../src/lib/sanitize.js', () => ({ sanitizeContent: (s: string) => s }));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => undefined) }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  loadEnrichedChannel: async () => ({ id: 'c1', name: 'general', handle: 'general', type: 'public', url: '' }),
  loadEnrichedActor: async () => ({}),
  loadEnrichedOrg: async () => ({}),
  buildMessageUrl: () => '',
}));
vi.mock('../src/services/quiet-hours.service.js', () => ({
  coercePolicy: () => null,
  isInsideQuietHours: () => false,
  nextAllowedTime: () => new Date('2026-01-01T00:00:00Z'),
}));
vi.mock('../src/services/scheduled-post.service.js', () => ({
  scheduleMessage: vi.fn(),
  ScheduledPostError: class extends Error {},
}));

import messageRoutes from '../src/routes/message.routes.js';

function attachment(key: string, extra: Record<string, unknown> = {}) {
  return { key, filename: 'a.png', content_type: 'image/png', size_bytes: 3, ...extra };
}

describe('POST /v1/channels/:id/messages attachment keys', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    (app as any).decorate('requireCan', () => async () => undefined);
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (request) => {
      (request as any).user = {
        id: USER,
        org_id: ORG,
        role: 'member',
        is_superuser: false,
        display_name: 'Alex',
        avatar_url: null,
      };
    });
    await app.register(messageRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    inserts.length = 0;
  });

  const post = (attachments: unknown[]) =>
    app.inject({
      method: 'POST',
      url: `/v1/channels/${CH}/messages`,
      payload: { content: 'see attached', attachments },
    });

  it("posts a message that attaches the org's own upload", async () => {
    const key = `banter/uploads/${ORG}/${UUID_1}-a.png`;
    const res = await post([attachment(key)]);
    expect(res.statusCode).toBe(201);
    const rows = inserts[1] as Array<{ storage_key: string }>;
    expect(rows.map((r) => r.storage_key)).toEqual([key]);
  });

  for (const [label, att] of [
    ["another org's upload", attachment(`banter/uploads/${OTHER_ORG}/${UUID_1}-a.png`)],
    ['an upload stored before keys carried an org', attachment(`banter/uploads/${UUID_1}-a.png`)],
    ['a Bam upload', attachment(`uploads/${ORG}/${UUID_1}-a.png`)],
    ['a key with dot segments', attachment(`banter/uploads/${ORG}/../../x.png`)],
    [
      "another org's upload as the thumbnail",
      attachment(`banter/uploads/${ORG}/${UUID_1}-a.png`, {
        thumbnail_key: `banter/uploads/${OTHER_ORG}/${UUID_1}-t.png`,
      }),
    ],
  ] as const) {
    it(`refuses ${label} and writes nothing`, async () => {
      const res = await post([att]);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details[0]).toEqual({ field: 'attachments', issue: 'invalid_key' });
      expect(inserts).toHaveLength(0);
    });
  }
});
