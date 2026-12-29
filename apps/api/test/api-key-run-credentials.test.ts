/**
 * Bolt run credentials are short-lived api key rows the api mints and revokes
 * per automation run. They are not the user's own keys: the user's key list
 * leaves them out, the user cannot rotate or delete them by hand, and no
 * user-made key may take their reserved name.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { SQL } from 'drizzle-orm';

const USER = '11111111-1111-4111-8111-111111111111';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = '44444444-4444-4444-8444-444444444444';

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));

const state = vi.hoisted(() => ({
  whereArgs: [] as unknown[],
  selectRows: [] as unknown[],
  inserted: [] as unknown[],
  deleted: 0,
}));

vi.mock('../src/db/index.js', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.where = (arg: unknown) => {
      state.whereArgs.push(arg);
      return c;
    };
    c.orderBy = async () => state.selectRows;
    c.limit = async () => state.selectRows;
    return c;
  };
  return {
    db: {
      select: () => chain(),
      insert: () => ({
        values: (v: unknown) => {
          state.inserted.push(v);
          return { returning: async () => [{ id: KEY, ...(v as object) }] };
        },
      }),
      delete: () => ({
        where: async () => {
          state.deleted += 1;
          return [];
        },
      }),
    },
    connection: { end: vi.fn() },
  };
});

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = {
      id: USER,
      org_id: ORG,
      active_org_id: ORG,
      role: 'owner',
      is_superuser: false,
      api_key_scope: null,
    };
  },
  requireWebSession: async () => {},
  requireScope: () => async () => {},
}));

const { default: apiKeyRoutes } = await import('../src/routes/api-key.routes.js');
const { RUN_CREDENTIAL_KEY_NAME } = await import('../src/lib/run-credential-name.js');

/** Every literal value bound into a drizzle condition. */
function boundValues(node: unknown, out: unknown[] = []): unknown[] {
  if (node instanceof SQL) {
    for (const chunk of node.queryChunks) boundValues(chunk, out);
  } else if (Array.isArray(node)) {
    for (const n of node) boundValues(n, out);
  } else if (node && typeof node === 'object' && 'encoder' in node && 'value' in node) {
    out.push((node as { value: unknown }).value);
  }
  return out;
}

let app: FastifyInstance;

beforeEach(async () => {
  state.whereArgs = [];
  state.selectRows = [];
  state.inserted = [];
  state.deleted = 0;
  app = Fastify({ logger: false });
  app.decorate('requireCan', () => async () => {});
  app.decorate('redis', {} as never);
  await app.register(apiKeyRoutes);
  await app.ready();
});

describe('Bolt run credentials and the user key routes', () => {
  it('leaves run credentials out of the user key list', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/api-keys' });
    expect(res.statusCode).toBe(200);
    const values = boundValues(state.whereArgs[0]);
    expect(values).toContain(USER);
    expect(values).toContain(RUN_CREDENTIAL_KEY_NAME);
  });

  it('refuses to create a key with the reserved run credential name', async () => {
    for (const name of [RUN_CREDENTIAL_KEY_NAME, ` ${RUN_CREDENTIAL_KEY_NAME.toLowerCase()} `]) {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/api-keys',
        payload: { name, scope: 'read' },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error.code).toBe('RESERVED_KEY_NAME');
    }
    expect(state.inserted).toHaveLength(0);
  });

  it('still creates a key with an ordinary name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/api-keys',
      payload: { name: 'CI bot', scope: 'read' },
    });
    expect(res.statusCode).toBe(201);
    expect(state.inserted).toHaveLength(1);
  });

  it('does not let the user delete a run credential by hand', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/auth/api-keys/${KEY}` });
    expect(res.statusCode).toBe(404);
    expect(boundValues(state.whereArgs[0])).toContain(RUN_CREDENTIAL_KEY_NAME);
    expect(state.deleted).toBe(0);
  });

  it('does not let the user rotate a run credential', async () => {
    const res = await app.inject({ method: 'POST', url: `/auth/api-keys/${KEY}/rotate`, payload: {} });
    expect(res.statusCode).toBe(404);
    expect(boundValues(state.whereArgs[0])).toContain(RUN_CREDENTIAL_KEY_NAME);
  });
});
