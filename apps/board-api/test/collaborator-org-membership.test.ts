// addCollaborator() accepts a member of the board's org (an
// organization_memberships row) whatever their home org (users.org_id) is,
// and refuses a user who is not a member of the board's org.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTableName } from 'drizzle-orm';

const ORG_BOARD = '00000000-0000-4000-8000-0000000000b1';
const ORG_HOME = '00000000-0000-4000-8000-0000000000a1';
const DANA = '00000000-0000-4000-8000-0000000000da';
const BOARD = '00000000-0000-4000-8000-0000000b0a4d';

const h = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]> }));

function chain(table: { name: string | null }, op: string): unknown {
  const p: unknown = new Proxy(function noop() {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
          Promise.resolve()
            .then(() => {
              if (op === 'insert') return [{ id: 'collab-1', board_id: BOARD, user_id: DANA, permission: 'edit' }];
              return h.rows[table.name ?? ''] ?? [];
            })
            .then(res, rej);
      }
      if (typeof prop === 'symbol') return undefined;
      return (...args: unknown[]) => {
        if (prop === 'from' && !table.name) {
          try {
            table.name = getTableName(args[0] as never);
          } catch {
            table.name = null;
          }
        }
        return p;
      };
    },
  });
  return p;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => chain({ name: null }, 'select')),
    insert: vi.fn(() => chain({ name: null }, 'insert')),
    update: vi.fn(() => chain({ name: null }, 'update')),
    delete: vi.fn(() => chain({ name: null }, 'delete')),
    execute: vi.fn(async () => []),
  },
  connection: { end: vi.fn() },
}));

import { addCollaborator } from '../src/services/collaborator.service.js';

describe('board collaborators are checked by membership in the board org', () => {
  beforeEach(() => {
    h.rows = {
      users: [{ id: DANA, org_id: ORG_HOME, is_active: true }],
      organization_memberships: [{ user_id: DANA, org_id: ORG_BOARD, is_default: false }],
      boards: [{ id: BOARD, org_id: ORG_BOARD }],
    };
  });

  it('adds a member of the board org whose home org differs', async () => {
    const collab = await addCollaborator(BOARD, { user_id: DANA }, ORG_BOARD);
    expect(collab).toMatchObject({ user_id: DANA });
  });

  it('refuses a user who is not a member of the board org, even if it is their home org', async () => {
    h.rows.users = [{ id: DANA, org_id: ORG_BOARD, is_active: true }];
    h.rows.organization_memberships = [];
    await expect(addCollaborator(BOARD, { user_id: DANA }, ORG_BOARD)).rejects.toThrow(
      'User is not in the same organization',
    );
  });
});
