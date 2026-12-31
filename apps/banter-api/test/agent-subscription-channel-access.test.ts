import { describe, it, expect, vi, beforeEach } from 'vitest';

// Creating an agent pattern subscription routes a channel's messages to the
// subscriber, so the person opting in must be able to read the channel,
// under the same channel access rule that reading the channel uses
// (channelAccessFor). Someone who cannot read a private channel is refused
// as not found and no subscription row is written.

const ORG = '00000000-0000-4000-8000-0000000000f1';
const AGENT = '00000000-0000-4000-8000-0000000000f2';
const HUMAN = '00000000-0000-4000-8000-0000000000f3';
const CHANNEL = '00000000-0000-4000-8000-0000000000f4';

const state = vi.hoisted(() => ({
  rowsByTable: new Map<unknown, unknown[]>(),
  inserts: 0,
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: false,
  },
}));
vi.mock('../src/db/index.js', () => {
  function chain(result: unknown[]) {
    const obj: any = {};
    obj.then = (ok: Function, bad?: Function) => Promise.resolve(result).then(ok as any, bad as any);
    for (const k of ['where', 'orderBy', 'innerJoin', 'leftJoin', 'limit']) obj[k] = vi.fn(() => obj);
    return obj;
  }
  return {
    db: {
      select: vi.fn(() => ({ from: (t: unknown) => chain(state.rowsByTable.get(t) ?? []) })),
      insert: vi.fn(() => {
        state.inserts++;
        const obj: any = {};
        obj.values = vi.fn(() => obj);
        obj.returning = vi.fn(async () => [{ id: 'sub-new' }]);
        return obj;
      }),
      update: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(async () => []),
    },
    connection: { end: vi.fn() },
  };
});
vi.mock('@bigbluebam/db-stubs', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return { ...real, isOrgMember: vi.fn(async () => true) };
});

const MEMBER = { id: HUMAN, org_id: ORG, role: 'member', is_superuser: false };
const ADMIN = { id: HUMAN, org_id: ORG, role: 'admin', is_superuser: false };

async function setup(opts: { channelType: string; humanIsMember: boolean }) {
  vi.resetModules();
  const schema: any = await import('../src/db/schema/index.js');
  state.rowsByTable.clear();
  state.inserts = 0;
  state.rowsByTable.set(schema.users, [{ id: AGENT, kind: 'agent' }]);
  state.rowsByTable.set(schema.banterChannels, [
    {
      id: CHANNEL,
      org_id: ORG,
      type: opts.channelType,
      name: 'leadership',
      is_archived: false,
      policy: { allow: true, allowed_agent_ids: [] },
      agent_subscription_policy: { allow: true, allowed_agent_ids: [] },
    },
  ]);
  state.rowsByTable.set(
    schema.banterChannelMemberships,
    opts.humanIsMember ? [{ channel_id: CHANNEL, user_id: HUMAN, role: 'member' }] : [],
  );
  return import('../src/services/agent-subscriptions.service.js');
}

function subscribe(svc: Awaited<ReturnType<typeof setup>>, optedInBy: typeof MEMBER) {
  return svc.createSubscription({
    subscriber_user_id: AGENT,
    channel_id: CHANNEL,
    opted_in_by: optedInBy,
    pattern: { kind: 'interrogative' },
  });
}

describe('agent subscriptions need the opting-in user to read the channel', () => {
  beforeEach(() => {
    state.rowsByTable.clear();
  });

  it('refuses a member who cannot read a private channel', async () => {
    const svc = await setup({ channelType: 'private', humanIsMember: false });
    await expect(subscribe(svc, MEMBER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.inserts).toBe(0);
  });

  it('refuses an org admin who is not a member of a private channel', async () => {
    const svc = await setup({ channelType: 'private', humanIsMember: false });
    await expect(subscribe(svc, ADMIN)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.inserts).toBe(0);
  });

  it('accepts a member of the private channel', async () => {
    const svc = await setup({ channelType: 'private', humanIsMember: true });
    await expect(subscribe(svc, MEMBER)).resolves.toMatchObject({ subscription_id: 'sub-new', effective: true });
    expect(state.inserts).toBe(1);
  });

  it('accepts an org member on a public channel they can read without joining', async () => {
    const svc = await setup({ channelType: 'public', humanIsMember: false });
    await expect(subscribe(svc, MEMBER)).resolves.toMatchObject({ subscription_id: 'sub-new' });
    expect(state.inserts).toBe(1);
  });
});
