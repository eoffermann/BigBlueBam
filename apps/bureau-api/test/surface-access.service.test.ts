// One access rule for a Bureau surface's huddle and its text chat. A chat
// key names a spatial room (room access with the live door state), a
// URL-derived surface (org presence), or an entity surface (presence plus
// the owning app's read rule, failing closed).

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '00000000-0000-4000-8000-0000000000b2';
const ROOM = '55555555-5555-4555-8555-555555555555';
const DOC = '11111111-1111-4111-8111-111111111111';
const USER = { id: '22222222-2222-4222-8222-222222222222', org_id: ORG, role: 'member', is_superuser: false };

const h = vi.hoisted(() => ({
  room: null as Record<string, unknown> | null,
  roomAllowed: false,
  doorPrivacy: null as string | null,
  onSurface: false,
  canRead: false,
  presenceAsked: [] as string[],
  readAsked: [] as string[],
}));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test' } }));
vi.mock('../src/middleware/room-access.js', () => ({
  loadRoom: vi.fn(async () => h.room),
  evaluateRoomAccess: vi.fn(async (_room: unknown, _user: unknown, privacy: string | null) => {
    h.doorPrivacy = privacy;
    return { allowed: h.roomAllowed };
  }),
}));
vi.mock('../src/services/presence.service.js', () => ({
  getDoorState: vi.fn(async () => ({ privacy: 'private' })),
}));
vi.mock('../src/services/surface-presence.service.js', () => ({
  isUserOnSurfaceWithGrace: vi.fn(async (_r: unknown, _u: string, _o: string, app: string, id: string) => {
    h.presenceAsked.push(`${app}:${id}`);
    return h.onSurface;
  }),
}));
vi.mock('../src/services/cross-app-access.service.js', () => ({
  canReadSurfaceEntity: vi.fn(async (a: { surfaceApp: string; surfaceId: string }) => {
    h.readAsked.push(`${a.surfaceApp}:${a.surfaceId}`);
    return h.canRead;
  }),
}));

import { checkChatRoomAccess } from '../src/services/surface-access.service.js';

const redis = {} as never;

beforeEach(() => {
  h.room = null;
  h.roomAllowed = false;
  h.doorPrivacy = null;
  h.onSurface = false;
  h.canRead = false;
  h.presenceAsked = [];
  h.readAsked = [];
});

describe('checkChatRoomAccess', () => {
  it('refuses a locked room the caller may not enter, using the live door state', async () => {
    h.room = { id: ROOM, org_id: ORG };
    const res = await checkChatRoomAccess(redis, USER, ROOM, 'bureau');
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(h.doorPrivacy).toBe('private');
  });

  it('allows a room the caller may enter', async () => {
    h.room = { id: ROOM, org_id: ORG };
    h.roomAllowed = true;
    expect(await checkChatRoomAccess(redis, USER, ROOM, 'bureau')).toEqual({ ok: true });
  });

  it('refuses a document the caller cannot read, even when they report being on it', async () => {
    h.onSurface = true;
    h.canRead = false;
    const res = await checkChatRoomAccess(redis, USER, DOC, 'brief');
    expect(res).toEqual({ ok: false, code: 'NO_SURFACE_ACCESS' });
    expect(h.readAsked).toEqual([`brief:${DOC}`]);
  });

  it('refuses a document the caller is not on', async () => {
    h.canRead = true;
    const res = await checkChatRoomAccess(redis, USER, DOC, 'brief');
    expect(res).toEqual({ ok: false, code: 'NOT_ON_SURFACE' });
    expect(h.readAsked).toEqual([]);
  });

  it('refuses an entity key with no known app', async () => {
    h.onSurface = true;
    h.canRead = true;
    expect(await checkChatRoomAccess(redis, USER, DOC, null)).toEqual({ ok: false, code: 'NO_SURFACE_ACCESS' });
    expect(await checkChatRoomAccess(redis, USER, DOC, 'bureau')).toEqual({ ok: false, code: 'NO_SURFACE_ACCESS' });
  });

  // Allowed paths.
  it('allows a readable document the caller is on, mapping b3 pages to bam', async () => {
    h.onSurface = true;
    h.canRead = true;
    expect(await checkChatRoomAccess(redis, USER, DOC, 'brief')).toEqual({ ok: true });
    expect(await checkChatRoomAccess(redis, USER, DOC, 'b3')).toEqual({ ok: true });
    expect(h.readAsked).toEqual([`brief:${DOC}`, `bam:${DOC}`]);
  });

  it('allows a URL-derived surface on presence alone, whatever app the page reports', async () => {
    h.onSurface = true;
    const key = 'u0123456789abcdef';
    expect(await checkChatRoomAccess(redis, USER, key, 'bond')).toEqual({ ok: true });
    expect(h.presenceAsked).toEqual([`url:${key}`]);
    expect(h.readAsked).toEqual([]);
  });
});
