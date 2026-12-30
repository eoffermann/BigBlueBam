import { describe, it, expect, vi, beforeEach } from 'vitest';

// can_access answers the same as the REST read route for Book events, Bill
// invoices, Blank forms and Bay assets. Each of those routes carries
// requireOrgRole('viewer') and requireCan('<app>.<resource>.get'), so a
// guest is refused in every enforcement mode, and in 'on' the role must
// hold the read id. A Book event is also visible only under the rule
// book-api applies (@bigbluebam/shared book-calendar-visibility.ts): its
// calendar is the asker's own or shared with the org (team, project,
// bureau), or the asker created it or attends it.

const { mockDb, perm, env } = vi.hoisted(() => ({
  mockDb: { select: vi.fn() },
  perm: { granted: new Set<string>() },
  env: {
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    BBB_PERMISSIONS_ENFORCE: 'on',
  } as Record<string, unknown>,
}));

vi.mock('../src/env.js', () => ({ env }));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: vi.fn(async (userId: string, scope: { org_id: string }) => ({
    subject: { id: userId, is_superuser: false, kind: 'human', api_key_scope: null },
    memberships: [{ group_id: 'g', scope_type: 'org', scope_id: scope.org_id, detached_at: null }],
    account_overrides: [],
    group_defaults: new Map([...perm.granted].map((id) => [`g:${id}`, true] as [string, boolean])),
  })),
}));

import { preflightAccess } from '../src/services/visibility.service.js';
import { ENTITY_READ_GATE } from '../src/services/visibility-read-permission.js';

const ORG = '61616161-6161-4616-8616-616161616161';
const ASKER = '62626262-6262-4626-8626-626262626262';
const OTHER = '63636363-6363-4636-8636-636363636363';
const ENTITY = '64646464-6464-4646-8646-646464646464';
const CALENDAR = '65656565-6565-4656-8656-656565656565';

function pushSelect(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue({ where, innerJoin: vi.fn().mockReturnValue({ where }) }),
  }));
}
function pushSelectAll(rows: unknown[]) {
  const where = vi.fn().mockResolvedValue(rows);
  mockDb.select.mockImplementationOnce(() => ({
    from: vi.fn().mockReturnValue({ where, innerJoin: vi.fn().mockReturnValue({ where }) }),
  }));
}
function mockAsker(role: string) {
  pushSelect([{ id: ASKER, org_id: ORG, is_superuser: false }]);
  pushSelectAll([{ org_id: ORG }]);
  pushSelectAll([{ scope_id: ORG, legacy_role: role }]);
}

/** A Book event by OTHER on a calendar of this type owned by OTHER. */
function pushBookEvent(calendarType: string, opts: { createdBy?: string; attendee?: boolean } = {}) {
  pushSelect([{ id: ENTITY, organization_id: ORG, calendar_id: CALENDAR, created_by: opts.createdBy ?? OTHER }]);
  pushSelect([{ id: CALENDAR, calendar_type: calendarType, owner_user_id: OTHER }]);
  pushSelect(opts.attendee ? [{ id: 'attendee-row' }] : []);
}

const CASES: Array<{ type: string; label: string; readId: string; push: () => void }> = [
  {
    type: 'book.event',
    label: 'an event on a team calendar',
    readId: 'book.event.get',
    push: () => pushBookEvent('team'),
  },
  {
    type: 'bill.invoice',
    label: 'an invoice',
    readId: 'bill.invoice.get',
    push: () => pushSelect([{ id: ENTITY, organization_id: ORG }]),
  },
  {
    type: 'blank.form',
    label: 'an org-visible form',
    readId: 'blank.form.get',
    push: () => pushSelect([{ id: ENTITY, organization_id: ORG, project_id: null, visibility: 'org' }]),
  },
  {
    type: 'blank.form',
    label: 'a public form',
    readId: 'blank.form.get',
    push: () => pushSelect([{ id: ENTITY, organization_id: ORG, project_id: null, visibility: 'public' }]),
  },
  {
    type: 'bay.asset',
    label: 'an asset with no project',
    readId: 'bay.asset.get',
    push: () => pushSelect([{ id: ENTITY, org_id: ORG, project_id: null }]),
  },
];

describe.each(['on', 'warn'] as const)(
  'can_access holds the viewer floor of the Book, Bill, Blank and Bay read routes (BBB_PERMISSIONS_ENFORCE=%s)',
  (mode) => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockDb.select.mockReset();
      perm.granted = new Set();
      env.BBB_PERMISSIONS_ENFORCE = mode;
    });

    for (const c of CASES) {
      it(`a guest is refused ${c.label} (${c.type})`, async () => {
        perm.granted = new Set([c.readId]);
        mockAsker('guest');
        c.push();
        const result = await preflightAccess(ASKER, c.type, ENTITY, { scopeOrgId: ORG });
        expect(result).toEqual({ allowed: false, reason: 'role_lacks_read_permission', entity_org_id: ORG });
      });

      it(`a viewer holding ${c.readId} is allowed ${c.label} (${c.type})`, async () => {
        expect(ENTITY_READ_GATE[c.type]).toEqual({ permission: c.readId, viewerFloor: true });
        perm.granted = new Set([c.readId]);
        mockAsker('viewer');
        c.push();
        const result = await preflightAccess(ASKER, c.type, ENTITY, { scopeOrgId: ORG });
        expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
      });
    }
  },
);

describe('can_access applies the Book calendar visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.select.mockReset();
    perm.granted = new Set(['book.event.get']);
    env.BBB_PERMISSIONS_ENFORCE = 'on';
  });

  it("a member is refused an event on another user's personal calendar", async () => {
    mockAsker('member');
    pushBookEvent('personal');
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: false, reason: 'book_event_not_visible', entity_org_id: ORG });
  });

  it("an org admin is refused an event on another user's personal calendar, as over REST", async () => {
    mockAsker('admin');
    pushBookEvent('personal');
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: false, reason: 'book_event_not_visible', entity_org_id: ORG });
  });

  it("a member attending an event on another user's personal calendar is allowed it", async () => {
    mockAsker('member');
    pushBookEvent('personal', { attendee: true });
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    // The rule read the calendar and the attendee row before allowing it.
    expect(mockDb.select).toHaveBeenCalledTimes(6);
  });

  it("a member who created an event on another user's personal calendar is allowed it", async () => {
    mockAsker('member');
    pushBookEvent('personal', { createdBy: ASKER });
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    expect(ENTITY_READ_GATE['book.event']).toEqual({ permission: 'book.event.get', viewerFloor: true });
  });

  it('a member who did not organize a room booking is allowed it on the bureau calendar', async () => {
    mockAsker('member');
    pushBookEvent('bureau');
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    expect(ENTITY_READ_GATE['book.event']).toEqual({ permission: 'book.event.get', viewerFloor: true });
  });

  it('a guest is refused a room booking on the bureau calendar', async () => {
    mockAsker('guest');
    pushBookEvent('bureau');
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: false, reason: 'role_lacks_read_permission', entity_org_id: ORG });
  });

  it('an event in another org is not found', async () => {
    mockAsker('member');
    pushSelect([{ id: ENTITY, organization_id: OTHER, calendar_id: CALENDAR, created_by: ASKER }]);
    const result = await preflightAccess(ASKER, 'book.event', ENTITY, { scopeOrgId: ORG });
    expect(result).toEqual({ allowed: false, reason: 'not_found' });
    expect(ENTITY_READ_GATE['book.event']).toBeDefined();
  });
});
