import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/db/index.js', () => ({
  db: { execute: vi.fn(async () => []) },
  connection: { end: vi.fn() },
}));

import { canReadFileKey } from '../src/services/file-access.service.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_1 = '11111111-1111-4111-8111-111111111111';

describe('review: /files access for a user who belongs to two orgs', () => {
  it('lets a member of org A read an org A upload while their active org is B', async () => {
    const user = {
      id: 'u1',
      org_id: ORG_B,
      active_org_id: ORG_B,
      is_superuser: false,
      org_memberships: [
        { org_id: ORG_A, role: 'member', is_default: true },
        { org_id: ORG_B, role: 'member', is_default: false },
      ],
    };
    expect(await canReadFileKey(user, `uploads/${ORG_A}/${UUID_1}-pic.png`)).toBe(true);
  });
});
