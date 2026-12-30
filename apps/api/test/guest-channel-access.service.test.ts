import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// A guest's Banter scope is the channels on their invitation: accepting the
// invitation adds those memberships, and changing the guest's scope makes the
// memberships match the new list (DMs are never touched).

vi.mock('../src/db/index.js', () => ({ db: { execute: vi.fn() }, connection: { end: vi.fn() } }));

import {
  backfillAcceptedGuestChannelMemberships,
  syncGuestChannelMemberships,
} from '../src/services/guest-channel-access.service.js';

const dialect = new PgDialect();
const GUEST = '00000000-0000-0000-0000-00000000aaaa';
const ORG = '00000000-0000-0000-0000-0000000000a1';
const CH_1 = '00000000-0000-0000-0000-000000000c01';
const CH_2 = '00000000-0000-0000-0000-000000000c02';

function recorder(answers: unknown[][]) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const executor = {
    execute: vi.fn(async (q: SQL) => {
      queries.push(dialect.sqlToQuery(q));
      return answers.shift() ?? [];
    }),
  };
  return { executor, queries };
}

describe('syncGuestChannelMemberships', () => {
  it('adds the invited channels, limited to live public/private channels in the org', async () => {
    const { executor, queries } = recorder([[{ channel_id: CH_1 }], []]);
    await syncGuestChannelMemberships(executor as never, GUEST, ORG, [CH_1, CH_1, ''], {
      replace: false,
    });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toContain('INSERT INTO banter_channel_memberships');
    expect(queries[0]!.sql).toContain("c.type IN ('public', 'private')");
    expect(queries[0]!.sql).toContain('c.is_archived = false');
    expect(queries[0]!.params).toEqual(expect.arrayContaining([GUEST, ORG, [CH_1]]));
    expect(queries[1]!.sql).toContain('UPDATE banter_channels');
    expect(queries.some((q) => q.sql.includes('DELETE'))).toBe(false);
  });

  it('on a scope change, removes channels no longer listed (never DMs) and adds new ones', async () => {
    const { executor, queries } = recorder([[{ channel_id: CH_1 }], [{ channel_id: CH_2 }], []]);
    await syncGuestChannelMemberships(executor as never, GUEST, ORG, [CH_2], { replace: true });
    expect(queries[0]!.sql).toContain('DELETE FROM banter_channel_memberships');
    expect(queries[0]!.sql).toContain("c.type IN ('public', 'private')");
    expect(queries[0]!.params).toEqual(expect.arrayContaining([GUEST, ORG, [CH_2]]));
    expect(queries[1]!.sql).toContain('INSERT INTO banter_channel_memberships');
    expect(queries[2]!.sql).toContain('UPDATE banter_channels');
    expect(queries[2]!.params).toEqual(expect.arrayContaining([[CH_1, CH_2]]));
  });

  it('with an empty list, removes every channel membership and adds none', async () => {
    const { executor, queries } = recorder([[{ channel_id: CH_1 }], []]);
    await syncGuestChannelMemberships(executor as never, GUEST, ORG, [], { replace: true });
    expect(queries[0]!.sql).toContain('DELETE');
    expect(queries.some((q) => q.sql.includes('INSERT'))).toBe(false);
  });

  it('does nothing extra when nothing changed', async () => {
    const { executor, queries } = recorder([[]]);
    await syncGuestChannelMemberships(executor as never, GUEST, ORG, [CH_1], { replace: false });
    expect(queries).toHaveLength(1);
  });
});

describe('backfillAcceptedGuestChannelMemberships', () => {
  it("adds each current guest to the channels on their latest accepted invitation, removing nothing", async () => {
    const { executor, queries } = recorder([
      [{ org_id: ORG, user_id: GUEST, channel_ids: [CH_1, CH_2] }],
      [{ channel_id: CH_1 }],
      [],
    ]);
    const res = await backfillAcceptedGuestChannelMemberships(executor as never);
    expect(res.guests).toBe(1);
    const lookup = queries[0]!.sql;
    expect(lookup).toContain('FROM guest_invitations gi');
    expect(lookup).toContain('gi.accepted_at IS NOT NULL');
    expect(lookup).toContain('gi.revoked_at IS NULL');
    expect(lookup).toContain("pg.legacy_role = 'guest'");
    expect(lookup).toContain('ORDER BY gi.org_id, u.id, gi.accepted_at DESC');
    expect(queries[1]!.sql).toContain('INSERT INTO banter_channel_memberships');
    expect(queries[1]!.params).toEqual(expect.arrayContaining([GUEST, ORG, [CH_1, CH_2]]));
    expect(queries.some((q) => q.sql.includes('DELETE'))).toBe(false);
  });

  it('does nothing when no accepted invitation names channels', async () => {
    const { executor, queries } = recorder([[]]);
    const res = await backfillAcceptedGuestChannelMemberships(executor as never);
    expect(res.guests).toBe(0);
    expect(queries).toHaveLength(1);
  });
});
