import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

// The SuperUser session list must never return a session id: the id is the
// cookie credential, so returning it let a SuperUser sign in as the user.
// The list returns an opaque handle (SHA-256 of the id) and a short
// fingerprint; revoke accepts only the handle.

const FIRST = 'cookie-value-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SECOND = 'cookie-value-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SESSIONS = [
  { id: FIRST, user_id: 'u1' },
  { id: SECOND, user_id: 'u1' },
];

function chain(result: unknown[]) {
  const p = Promise.resolve(result);
  const c = Object.assign(p, {
    from: () => c,
    where: () => c,
    orderBy: () => c,
    limit: () => p,
  });
  return c;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: () =>
      chain(
        SESSIONS.map((s) => ({
          ...s,
          expires_at: new Date('2027-01-01T00:00:00Z'),
          active_org_id: null,
        })),
      ),
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/services/role-resolver.js', () => ({ setUserOrgRole: vi.fn() }));

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

describe('SuperUser session handles', () => {
  it('lists sessions by handle and fingerprint, never by id', async () => {
    const { listUserSessions } = await import('../src/services/superuser-users.service.js');
    const rows = await listUserSessions('u1');
    expect(rows.map((r) => r.id)).toEqual(SESSIONS.map((s) => sha(s.id)));
    expect(rows.map((r) => r.fingerprint)).toEqual(SESSIONS.map((s) => sha(s.id).slice(0, 8)));
    const json = JSON.stringify(rows);
    for (const s of SESSIONS) expect(json).not.toContain(s.id);
  });

  it('finds a session by its handle', async () => {
    const { findUserSession } = await import('../src/services/superuser-users.service.js');
    const found = await findUserSession('u1', sha(SECOND));
    expect(found?.id).toBe(SECOND);
  });

  it('does not accept a raw session id or a malformed handle', async () => {
    const { findUserSession } = await import('../src/services/superuser-users.service.js');
    expect(await findUserSession('u1', FIRST)).toBeNull();
    expect(await findUserSession('u1', 'not-a-handle')).toBeNull();
    expect(await findUserSession('u1', 'f'.repeat(64))).toBeNull();
  });
});
