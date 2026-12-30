// The Board WebSocket edit flag follows the REST edit rule
// (requireBoardEditAccess): SuperUser, the creator, org admin/owner, or a
// collaborator with 'edit'. Board visibility grants read only, and an
// explicit 'view' collaborator row is honoured even on organization boards.
// scene_update from a read-only client is refused and nothing is written to
// the board's dirty scene. The edit rights are read again on every write.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const BOARD_ID = '99999999-9999-4999-8999-999999999999';
const CREATOR = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '88888888-8888-4888-8888-888888888888';

const h = vi.hoisted(() => ({
  limitQueue: [] as unknown[][],
  setDirty: [] as unknown[],
  identity: {
    ok: true,
    userId: '22222222-2222-4222-8222-222222222222',
    orgId: '00000000-0000-4000-8000-0000000000a1',
    role: 'viewer',
    displayName: 'Viewer',
    isSuperuser: false,
    deviceToken: null,
  } as Record<string, unknown>,
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 'x'.repeat(32),
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'insert', 'values', 'update', 'set', 'delete']) {
    chain[m] = () => chain;
  }
  chain.limit = async () => h.limitQueue.shift() ?? [];
  chain.then = (resolve: (v: unknown[]) => void) => resolve([]);
  return { db: chain, connection: { end: async () => {} } };
});

vi.mock('../src/lib/socket-identity.js', () => ({
  resolveSocketIdentity: async () => h.identity,
  startSocketRecheck: () => () => {},
}));

vi.mock('ioredis', () => {
  class FakeRedis {
    on() {
      return this;
    }
    async connect() {}
    async subscribe() {}
    async unsubscribe() {}
    async quit() {}
    async publish() {
      return 0;
    }
  }
  return { default: FakeRedis };
});

vi.mock('../src/ws/persistence.js', () => ({ saveScene: vi.fn(async () => {}) }));
vi.mock('../src/services/element-snapshot.service.js', () => ({
  BOARD_ELEMENT_SOFT_LIMIT: 5000,
  BOARD_ELEMENT_HARD_LIMIT: 10000,
}));
vi.mock('../src/ws/redis-state.js', () => {
  class BoardRedisState {
    static EVENTS_CHANNEL = 'board:events';
    static CURSORS_CHANNEL = 'board:cursors';
    async setDirty(boardId: string, scene: unknown) {
      h.setDirty.push({ boardId, scene });
    }
    async takeDirty() {
      return null;
    }
    async listDirtyBoardIds() {
      return [];
    }
    async tryAcquireFlushLock() {
      return false;
    }
    async releaseFlushLock() {}
    async publishEvent() {}
    async publishCursor() {}
    async appendEvent() {
      return '1-0';
    }
    async readEventsSince() {
      return [];
    }
  }
  return { BoardRedisState };
});

import Fastify from 'fastify';
import websocket from '@fastify/websocket';

let app: ReturnType<typeof Fastify> | null = null;

beforeEach(() => {
  h.limitQueue.length = 0;
  h.setDirty.length = 0;
  h.identity.role = 'viewer';
  h.identity.userId = USER;
  h.identity.isSuperuser = false;
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T | undefined> {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const v = fn();
      if (v !== undefined || Date.now() - start > ms) return resolve(v);
      setTimeout(tick, 20);
    };
    tick();
  });
}

function board(visibility: string, extra: Record<string, unknown> = {}) {
  return {
    id: BOARD_ID,
    organization_id: ORG,
    visibility,
    created_by: CREATOR,
    project_id: visibility === 'project' ? PROJECT : null,
    locked: false,
    archived_at: null,
    ...extra,
  };
}

type Frame = { type: string; data: Record<string, unknown> };

/**
 * Connect, join the board (joinRows answer the access lookups), then send
 * one scene_update (sceneRows answer the per-write re-check).
 */
async function joinAndUpdate(joinRows: unknown[][], sceneRows: unknown[][]) {
  const { default: wsHandler } = await import('../src/ws/handler.js');
  app = Fastify();
  app.decorate('redis', { publish: async () => 0 } as never);
  await app.register(websocket);
  await app.register(wsHandler);
  await app.ready();

  const frames: Frame[] = [];
  const ws = await app.injectWS('/ws', {}, {
    onInit: (c) => {
      c.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString())));
    },
  });
  await waitFor(() => frames.find((f) => f.type === 'connected'));

  h.limitQueue.push(...joinRows);
  ws.send(JSON.stringify({ type: 'join_board', boardId: BOARD_ID }));
  await waitFor(() => frames.find((f) => f.type === 'room_state' || f.type === 'error'));

  h.limitQueue.length = 0;
  h.limitQueue.push(...sceneRows);
  ws.send(JSON.stringify({ type: 'scene_update', elements: [] }));
  await waitFor(
    () => (h.setDirty.length > 0 ? true : frames.find((f) => f.type === 'error' && f.data?.code === 'FORBIDDEN')),
    1500,
  );
  ws.terminate();
  return frames;
}

describe('Board WS canEdit matches the REST edit rule', () => {
  it('a view-only collaborator on an organization board cannot push scene_update', async () => {
    const frames = await joinAndUpdate(
      [[board('organization')], [{ board_id: BOARD_ID, user_id: USER, permission: 'view' }]],
      [[board('organization')], [{ board_id: BOARD_ID, user_id: USER, permission: 'view' }]],
    );
    expect(frames.find((f) => f.type === 'room_state')).toBeDefined();
    expect(h.setDirty).toEqual([]);
    expect(frames.some((f) => f.type === 'error' && f.data?.code === 'FORBIDDEN')).toBe(true);
  });

  it('a member on an organization board with no grant joins read-only', async () => {
    h.identity.role = 'member';
    const frames = await joinAndUpdate(
      [[board('organization')], []],
      [[board('organization')], []],
    );
    expect(frames.find((f) => f.type === 'room_state')).toBeDefined();
    expect(h.setDirty).toEqual([]);
  });

  it('a project member with no grant joins a project board read-only', async () => {
    h.identity.role = 'member';
    const frames = await joinAndUpdate(
      [[board('project')], [], [{ id: 'pm-1' }]],
      [[board('project')], [], [{ id: 'pm-1' }]],
    );
    expect(frames.find((f) => f.type === 'room_state')).toBeDefined();
    expect(h.setDirty).toEqual([]);
  });

  it('a collaborator whose grant was lowered to view after joining can no longer write', async () => {
    h.identity.role = 'member';
    await joinAndUpdate(
      [[board('organization')], [{ permission: 'edit' }]],
      [[board('organization')], [{ permission: 'view' }]],
    );
    expect(h.setDirty).toEqual([]);
  });

  // Allowed paths.
  it('an edit collaborator can push scene_update', async () => {
    h.identity.role = 'member';
    await joinAndUpdate(
      [[board('private')], [{ permission: 'edit' }]],
      [[board('private')], [{ permission: 'edit' }]],
    );
    expect(h.setDirty).toHaveLength(1);
  });

  it('the creator can push scene_update, including on a locked board', async () => {
    h.identity.role = 'member';
    h.identity.userId = CREATOR;
    await joinAndUpdate([[board('private')]], [[board('private', { locked: true })]]);
    expect(h.setDirty).toHaveLength(1);
  });

  it('an org admin can push scene_update', async () => {
    h.identity.role = 'admin';
    await joinAndUpdate([[board('organization')]], [[board('organization')]]);
    expect(h.setDirty).toHaveLength(1);
  });

  it('room_state tells a read-only member to open the canvas read-only', async () => {
    h.identity.role = 'member';
    const frames = await joinAndUpdate([[board('organization')], []], [[board('organization')], []]);
    expect(frames.find((f) => f.type === 'room_state')?.data.can_edit).toBe(false);
    const refusal = frames.find((f) => f.type === 'error' && f.data?.code === 'FORBIDDEN');
    expect(refusal?.data.can_edit).toBe(false);
  });

  it('room_state tells an edit collaborator they can draw, but not on a locked board', async () => {
    h.identity.role = 'member';
    let frames = await joinAndUpdate(
      [[board('private')], [{ permission: 'edit' }]],
      [[board('private')], [{ permission: 'edit' }]],
    );
    expect(frames.find((f) => f.type === 'room_state')?.data.can_edit).toBe(true);
    await app?.close();
    app = null;
    frames = await joinAndUpdate(
      [[board('private', { locked: true })], [{ permission: 'edit' }]],
      [[board('private', { locked: true })], [{ permission: 'edit' }]],
    );
    const state = frames.find((f) => f.type === 'room_state');
    expect(state?.data.can_edit).toBe(false);
    expect(state?.data.locked).toBe(true);
  });

  it("a SuperUser's edits to another org's board are stored under that board's org", async () => {
    const OTHER_ORG = '00000000-0000-4000-8000-0000000000c3';
    h.identity.role = 'owner';
    h.identity.isSuperuser = true;
    await joinAndUpdate(
      [[board('private', { organization_id: OTHER_ORG })]],
      [[board('private', { organization_id: OTHER_ORG })]],
    );
    expect(h.setDirty).toHaveLength(1);
    expect((h.setDirty[0] as { scene: { orgId: string } }).scene.orgId).toBe(OTHER_ORG);
  });

  it('an edit collaborator cannot write to a locked board', async () => {
    h.identity.role = 'member';
    const frames = await joinAndUpdate(
      [[board('private')], [{ permission: 'edit' }]],
      [[board('private', { locked: true })], [{ permission: 'edit' }]],
    );
    expect(h.setDirty).toEqual([]);
    expect(frames.some((f) => f.type === 'error' && f.data?.code === 'FORBIDDEN')).toBe(true);
  });
});
