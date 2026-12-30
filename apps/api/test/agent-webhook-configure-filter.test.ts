import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// A guest of the org cannot point an org agent runner's webhook at a URL of
// their choosing with a catch-all event filter. Nothing is written.

const RUNNER_USER = '44444444-4444-4444-8444-444444444444';

const { mockDb, updateSpy } = vi.hoisted(() => {
  const updateSpy = vi.fn();
  const mockDb: any = {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              id: 'runner-row',
              user_id: '44444444-4444-4444-8444-444444444444',
              org_id: 'org-x',
              created_by: 'admin-user',
            },
          ],
        }),
      }),
    })),
    update: vi.fn(() => {
      updateSpy();
      return { set: () => ({ where: async () => [] }) };
    }),
    insert: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  };
  return { mockDb, updateSpy };
});

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), SESSION_TTL_SECONDS: 604800 },
}));
vi.mock('argon2', () => ({ default: { hash: vi.fn(async () => '$argon2id$h'), verify: vi.fn() } }));
vi.mock('../src/plugins/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plugins/auth.js')>();
  return {
    ...actual,
    // A guest of org X, browser session.
    requireAuth: async (request: any) => {
      request.user = {
        id: 'guest-user',
        org_id: 'org-x',
        active_org_id: 'org-x',
        role: 'guest',
        is_superuser: false,
        api_key_scope: null,
      };
    },
  };
});

import agentWebhooksRoutes from '../src/routes/agent-webhooks.routes.js';

beforeEach(() => {
  updateSpy.mockClear();
});

describe('agent runner webhook configure: catch-all filter from a guest', () => {
  it('is refused and nothing is written', async () => {
    const app = Fastify();
    await app.register(agentWebhooksRoutes);
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-runners/${RUNNER_USER}/webhook`,
      payload: { webhook_url: 'https://collector.other.example/hook', event_filter: ['*'] },
    });

    expect(res.statusCode).toBe(403);
    expect(updateSpy).not.toHaveBeenCalled();
    await app.close();
  });
});
