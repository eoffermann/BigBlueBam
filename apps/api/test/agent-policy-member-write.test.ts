import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// End to end through the real agent-policy service with a stubbed db: a
// plain member's browser session cannot flip an admin-disabled agent back on,
// and nothing is written.

const AGENT = '77777777-7777-4777-8777-777777777777';

const { mockDb, writeSpy } = vi.hoisted(() => {
  const writeSpy = vi.fn();
  const agentUser = { id: '77777777-7777-4777-8777-777777777777', org_id: 'org-x', kind: 'service' };
  const disabledPolicy = {
    agent_user_id: '77777777-7777-4777-8777-777777777777',
    org_id: 'org-x',
    enabled: false,
    allowed_tools: [],
    channel_subscriptions: [],
    rate_limit_override: null,
    notes: 'disabled by admin',
    updated_by: 'admin-user',
    updated_at: new Date(),
  };
  function chain(result: unknown): any {
    const p: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(result).then(res, rej);
        }
        return () => p;
      },
      apply() {
        return p;
      },
    });
    return p;
  }
  let n = 0;
  const mockDb: any = {
    select: vi.fn(() => {
      const i = n++;
      // 0: target user lookup; later: policy reads.
      return chain(
        i === 0
          ? [agentUser]
          : [{ policy: disabledPolicy, updater_id: 'admin-user', updater_name: 'Admin' }],
      );
    }),
    update: vi.fn(() => {
      writeSpy();
      return chain([]);
    }),
    insert: vi.fn(() => {
      writeSpy();
      return chain([]);
    }),
    delete: vi.fn(() => chain([])),
    execute: vi.fn(async () => []),
    __reset: () => {
      n = 0;
    },
  };
  return { mockDb, writeSpy };
});

vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', SESSION_SECRET: 'a'.repeat(32), SESSION_TTL_SECONDS: 604800 },
}));
vi.mock('../src/plugins/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plugins/auth.js')>();
  return {
    ...actual,
    // A plain member of org X, browser session.
    requireAuth: async (request: any) => {
      request.user = {
        id: 'member-user',
        org_id: 'org-x',
        active_org_id: 'org-x',
        role: 'member',
        is_superuser: false,
        api_key_scope: null,
      };
    },
  };
});

import agentPoliciesRoutes from '../src/routes/agent-policies.routes.js';

beforeEach(() => {
  writeSpy.mockClear();
  mockDb.__reset();
});

describe('agent policy writes by a member', () => {
  it('a member cannot re-enable an admin-disabled agent', async () => {
    const app = Fastify();
    app.decorate('redis', { publish: vi.fn(async () => 1) } as any);
    await app.register(agentPoliciesRoutes);
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: `/v1/agent-policies/${AGENT}`,
      payload: { enabled: true, allowed_tools: ['*'] },
    });

    expect(res.statusCode).toBe(403);
    expect(writeSpy).not.toHaveBeenCalled();
    await app.close();
  });
});
