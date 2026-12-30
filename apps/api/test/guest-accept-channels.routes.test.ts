import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Accepting a guest invitation adds the guest to the Banter channels named
// on it (inside the accept transaction), and changing a guest's channels
// makes their memberships match the new list.

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { env: m.testEnv };
});
vi.mock('argon2', () => ({ default: { hash: async () => 'hashed' }, hash: async () => 'hashed' }));
vi.mock('../src/services/role-resolver.js', () => ({
  setUserOrgRole: vi.fn(async () => undefined),
  clearUserOrgRole: vi.fn(async () => undefined),
}));
const sync = vi.hoisted(() => ({ syncGuestChannelMemberships: vi.fn(async () => undefined) }));
vi.mock('../src/services/guest-channel-access.service.js', () => sync);
vi.mock('../src/services/org.service.js', () => ({ checkGlobalAccountAuthority: vi.fn() }));
vi.mock('../src/lib/email-queue.js', () => ({
  sendGuestInvitationEmail: vi.fn(async () => true),
  isSmtpConfigured: vi.fn(async () => true),
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => undefined,
  requireScope: () => async () => undefined,
}));

import { resetMockDb, setRows, setUpdateImpl, setInsertImpl } from './helpers/table-mock-db.js';
import guestRoutes from '../src/routes/guest.routes.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const GUEST = '33333333-3333-4333-8333-333333333333';
const CH_1 = '00000000-0000-0000-0000-000000000c01';
const TOKEN = 'tok-1';

let app: FastifyInstance;

async function build() {
  app = Fastify();
  app.decorate('requireCan', () => async () => undefined);
  await app.register(guestRoutes);
  await app.ready();
}

function invitation(channelIds: string[] | null) {
  return {
    id: 'inv-1',
    org_id: ORG,
    email: 'guest@example.test',
    token: TOKEN,
    project_ids: [],
    channel_ids: channelIds,
    accepted_at: null,
    revoked_at: null,
    expires_at: new Date(Date.now() + 60_000),
  };
}

beforeEach(async () => {
  resetMockDb();
  vi.clearAllMocks();
  setInsertImpl('users', () => [{ id: GUEST, org_id: ORG, email: 'guest@example.test', display_name: 'Guest' }]);
  if (app) await app.close();
  await build();
});

afterAll(async () => {
  await app?.close();
});

const accept = () =>
  app.inject({
    method: 'POST',
    url: `/v1/guests/accept/${TOKEN}`,
    payload: { email: 'guest@example.test', display_name: 'Guest', password: 'long-enough-pw' },
  });

describe('POST /v1/guests/accept/:token', () => {
  it("adds the guest to the invitation's Banter channels", async () => {
    setRows('guest_invitations', [invitation([CH_1])]);
    setUpdateImpl('guest_invitations', () => [invitation([CH_1])]);
    const res = await accept();
    expect(res.statusCode).toBe(201);
    expect(sync.syncGuestChannelMemberships).toHaveBeenCalledTimes(1);
    expect(sync.syncGuestChannelMemberships).toHaveBeenCalledWith(
      expect.anything(),
      GUEST,
      ORG,
      [CH_1],
      { replace: false },
    );
  });

  it('adds no channels when the invitation names none', async () => {
    setRows('guest_invitations', [invitation(null)]);
    setUpdateImpl('guest_invitations', () => [invitation(null)]);
    const res = await accept();
    expect(res.statusCode).toBe(201);
    expect(sync.syncGuestChannelMemberships).not.toHaveBeenCalled();
  });

  it('adds nothing when the invitation was already used', async () => {
    setRows('guest_invitations', [invitation([CH_1])]);
    setUpdateImpl('guest_invitations', () => []);
    const res = await accept();
    expect(res.statusCode).toBe(410);
    expect(sync.syncGuestChannelMemberships).not.toHaveBeenCalled();
  });
});
