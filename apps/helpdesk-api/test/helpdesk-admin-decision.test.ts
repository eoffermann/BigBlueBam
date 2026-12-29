import { describe, it, expect, vi } from 'vitest';

// Which org a helpdesk admin request acts on, and whether the caller
// administers it. Pure decision, no database.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));
vi.mock('../src/lib/agent-auth.js', () => ({ verifyAgentApiKey: vi.fn(async () => null) }));

import { decideHelpdeskAdmin } from '../src/lib/helpdesk-admin-auth.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const live = async () => true;
const regular = { isSuperuser: false, sessionActiveOrgId: null };

describe('decideHelpdeskAdmin', () => {
  it('an org named by header must be one the caller administers', async () => {
    const memberships = [
      { org_id: ORG_A, role: 'admin', is_default: true },
      { org_id: ORG_B, role: 'member', is_default: false },
    ];
    expect(await decideHelpdeskAdmin(regular, memberships, ORG_A, live)).toEqual({
      ok: true,
      orgId: ORG_A,
      role: 'admin',
    });
    expect(await decideHelpdeskAdmin(regular, memberships, ORG_B, live)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it('uses the session active org when the caller still belongs to it', async () => {
    const d = await decideHelpdeskAdmin(
      { isSuperuser: false, sessionActiveOrgId: ORG_B },
      [
        { org_id: ORG_A, role: 'member', is_default: true },
        { org_id: ORG_B, role: 'admin', is_default: false },
      ],
      null,
      live,
    );
    expect(d).toEqual({ ok: true, orgId: ORG_B, role: 'admin' });
  });

  it('ignores a session active org the caller no longer belongs to', async () => {
    const d = await decideHelpdeskAdmin(
      { isSuperuser: false, sessionActiveOrgId: ORG_B },
      [{ org_id: ORG_A, role: 'owner', is_default: true }],
      null,
      live,
    );
    expect(d).toEqual({ ok: true, orgId: ORG_A, role: 'owner' });
  });

  it('a membership with no built-in role is not an admin', async () => {
    const d = await decideHelpdeskAdmin(
      regular,
      [{ org_id: ORG_A, role: null, is_default: true }],
      ORG_A,
      live,
    );
    expect(d.ok).toBe(false);
  });

  it('a caller with no memberships is refused', async () => {
    const d = await decideHelpdeskAdmin(regular, [], null, live);
    expect(d).toMatchObject({ ok: false, status: 403 });
  });

  it('a SuperUser may name any live org', async () => {
    const d = await decideHelpdeskAdmin({ isSuperuser: true, sessionActiveOrgId: null }, [], ORG_B, live);
    expect(d).toEqual({ ok: true, orgId: ORG_B, role: 'superuser' });
  });

  it('a SuperUser with no memberships and no org named gets 400', async () => {
    const d = await decideHelpdeskAdmin({ isSuperuser: true, sessionActiveOrgId: null }, [], null, live);
    expect(d).toMatchObject({ ok: false, status: 400, code: 'ORG_REQUIRED' });
  });

  it('a SuperUser cannot name a deleted org', async () => {
    const d = await decideHelpdeskAdmin(
      { isSuperuser: true, sessionActiveOrgId: null },
      [],
      ORG_B,
      async () => false,
    );
    expect(d).toMatchObject({ ok: false, status: 403 });
  });
});
