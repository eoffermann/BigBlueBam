/**
 * Presence service (db mocked):
 *  - touchActivity bumps at most every 2 minutes and broadcasts
 *    presence.changed only when the user comes back from idle/offline;
 *  - setExplicitPresence writes only the given fields, clears the call
 *    channel when leaving a call, and broadcasts to every org the user is in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, broadcastToOrg, state } = vi.hoisted(() => {
  const state = {
    executeRows: [] as unknown[][],
    insertValues: [] as unknown[],
    conflictSets: [] as unknown[],
    viewRow: null as Record<string, unknown> | null,
    orgs: [{ org_id: 'o1' }, { org_id: 'o2' }],
  };
  const awaitable = <T>(v: T, extra: Record<string, unknown> = {}) =>
    Object.assign(Promise.resolve(v), extra);
  const db = {
    execute: vi.fn(async () => state.executeRows.shift() ?? []),
    insert: vi.fn(() => ({
      values: (v: unknown) => {
        state.insertValues.push(v);
        return {
          onConflictDoUpdate: async (o: { set: unknown }) => {
            state.conflictSets.push(o.set);
          },
        };
      },
    })),
    select: vi.fn((cols: Record<string, unknown>) => ({
      from: () => {
        if ('explicit_status' in cols) {
          // getPresenceViews: from(users).leftJoin().where()
          return { leftJoin: () => ({ where: async () => (state.viewRow ? [state.viewRow] : []) }) };
        }
        // userOrgIds: from(organization_memberships).where()
        return { where: () => awaitable(state.orgs, { limit: async () => [] }) };
      },
    })),
  };
  return { db, broadcastToOrg: vi.fn(), state };
});

vi.mock('../src/db/index.js', () => ({ db, connection: { end: vi.fn() } }));
vi.mock('../src/services/realtime.js', () => ({ broadcastToOrg }));

import { resetActivityThrottle, setExplicitPresence, touchActivity } from '../src/services/presence.service.js';

const U = 'u1';
const NOW = new Date('2026-12-28T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

beforeEach(() => {
  resetActivityThrottle();
  state.executeRows = [];
  state.insertValues = [];
  state.conflictSets = [];
  state.viewRow = { user_id: U, last_seen_at: NOW, explicit_status: null };
  db.execute.mockClear();
  broadcastToOrg.mockClear();
});

describe('touchActivity', () => {
  it('broadcasts when the user comes back from idle, to every org they belong to', async () => {
    state.executeRows.push([{ previous: ago(12) }]);
    await touchActivity(U, NOW);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(broadcastToOrg.mock.calls.map((c) => c[0])).toEqual(['o1', 'o2']);
    expect(broadcastToOrg.mock.calls[0][1]).toMatchObject({
      type: 'presence.changed',
      data: { user_id: U, status: 'online' },
    });
  });

  it('does not broadcast while the user was already active', async () => {
    state.executeRows.push([{ previous: ago(3) }]);
    await touchActivity(U, NOW);
    expect(broadcastToOrg).not.toHaveBeenCalled();
  });

  it('does not broadcast when another instance bumped recently (no row updated)', async () => {
    state.executeRows.push([]);
    await touchActivity(U, NOW);
    expect(broadcastToOrg).not.toHaveBeenCalled();
  });

  it('hits the database at most once per 2 minutes per user', async () => {
    await touchActivity(U, NOW);
    await touchActivity(U, new Date(NOW.getTime() + 60_000));
    expect(db.execute).toHaveBeenCalledTimes(1);
    await touchActivity(U, new Date(NOW.getTime() + 121_000));
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it('never throws', async () => {
    db.execute.mockRejectedValueOnce(new Error('db down'));
    await expect(touchActivity(U, NOW)).resolves.toBeUndefined();
  });
});

describe('setExplicitPresence', () => {
  it('writes only the given fields and broadcasts the effective status', async () => {
    state.viewRow = { user_id: U, last_seen_at: NOW, explicit_status: 'dnd', custom_status_text: 'Focus' };
    const v = await setExplicitPresence(U, { status: 'dnd' }, NOW);
    expect(state.conflictSets[0]).toEqual({ updated_at: NOW, status: 'dnd', in_call_channel_id: null });
    expect(v).toMatchObject({ status: 'dnd', custom_status_text: 'Focus' });
    expect(broadcastToOrg).toHaveBeenCalledTimes(2);
  });

  it('a custom status alone leaves the status alone', async () => {
    await setExplicitPresence(U, { custom_status_text: 'Lunch' }, NOW);
    expect(state.conflictSets[0]).toEqual({ updated_at: NOW, custom_status_text: 'Lunch' });
  });

  it('keeps the call channel only for in_call', async () => {
    await setExplicitPresence(U, { status: 'in_call', in_call_channel_id: 'c1' }, NOW);
    await setExplicitPresence(U, { status: 'online' }, NOW);
    expect(state.conflictSets[0]).toMatchObject({ status: 'in_call', in_call_channel_id: 'c1' });
    expect(state.conflictSets[1]).toMatchObject({ status: 'online', in_call_channel_id: null });
  });
});
