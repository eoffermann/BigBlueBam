// can_access for the subjects Bolt checks before running an automation on
// a Bench, Helpdesk or Book event:
//  - bench.dashboard follows the Bench dashboard rule (@bigbluebam/shared
//    bench-dashboard-visibility.ts): a Private dashboard only to its creator,
//    org owners and admins, and SuperUsers;
//  - helpdesk.user (a customer account) only to helpdesk agents in its org;
//  - a public booking is a book.event on the booking-page owner's personal
//    calendar, so another member (org admins included) does not see it;
//  - checkMany answers each of these exactly as preflightAccess does.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { env, agentKey } = vi.hoisted(() => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    SESSION_SECRET: 'a'.repeat(32),
    BBB_PERMISSIONS_ENFORCE: 'off' as 'off' | 'warn' | 'on',
  },
  agentKey: { holders: new Set<string>() },
}));

vi.mock('../src/env.js', () => ({ env }));
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: vi.fn(),
}));
vi.mock('../src/middleware/require-helpdesk-agent.js', () => ({
  userHoldsActiveHelpdeskAgentKey: vi.fn(async (userId: string) => agentKey.holders.has(userId)),
}));

import { resetMockDb, setRows, type Call } from './helpers/table-mock-db.js';
import {
  askerPassesOrgReadGate,
  loadAskerVisibility,
  preflightAccess,
} from '../src/services/visibility.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const ASKER = 'aaaaaaaa-0000-4000-8000-000000000001';
const CREATOR = 'cccccccc-0000-4000-8000-000000000003';

const DASH_PRIVATE = 'dddddddd-0000-4000-8000-000000000001';
const DASH_ORG = 'dddddddd-0000-4000-8000-000000000002';
const DASH_OWN = 'dddddddd-0000-4000-8000-000000000003';
const DASH_ELSEWHERE = 'dddddddd-0000-4000-8000-000000000004';

const CUSTOMER = 'eeeeeeee-0000-4000-8000-000000000001';
const CUSTOMER_LEGACY = 'eeeeeeee-0000-4000-8000-000000000002';
const CUSTOMER_ELSEWHERE = 'eeeeeeee-0000-4000-8000-000000000003';

const BOOKING = 'ffffffff-0000-4000-8000-000000000001';
const OWNER_CALENDAR = 'ffffffff-0000-4000-8000-0000000000c1';

type Row = Record<string, unknown>;

function matching(rows: Row[], ...fields: string[]) {
  return (call: Call) => rows.filter((r) => fields.every((f) => call.params.includes(r[f])));
}

function seedAsker(role: string, isSuperuser = false) {
  setRows('users', matching([{ id: ASKER, org_id: ORG, is_superuser: isSuperuser, kind: 'human', created_by: null }], 'id'));
  setRows('organization_memberships', matching([{ org_id: ORG, user_id: ASKER }], 'user_id'));
  setRows('account_group_memberships', matching([{ scope_id: ORG, legacy_role: role, user_id: ASKER }], 'user_id'));
  setRows('project_memberships', []);
}

function seedEntities() {
  setRows(
    'bench_dashboards',
    matching(
      [
        { id: DASH_PRIVATE, organization_id: ORG, visibility: 'private', created_by: CREATOR },
        { id: DASH_ORG, organization_id: ORG, visibility: 'organization', created_by: CREATOR },
        { id: DASH_OWN, organization_id: ORG, visibility: 'private', created_by: ASKER },
        { id: DASH_ELSEWHERE, organization_id: OTHER_ORG, visibility: 'organization', created_by: CREATOR },
      ],
      'id',
    ),
  );
  setRows(
    'helpdesk_users',
    matching(
      [
        { id: CUSTOMER, org_id: ORG },
        { id: CUSTOMER_LEGACY, org_id: null },
        { id: CUSTOMER_ELSEWHERE, org_id: OTHER_ORG },
      ],
      'id',
    ),
  );
  // bookSlot() puts a public booking on the page owner's default calendar,
  // created_by the owner, with the visitor recorded by name and email only.
  setRows(
    'book_events',
    matching([{ id: BOOKING, organization_id: ORG, calendar_id: OWNER_CALENDAR, created_by: CREATOR }], 'id'),
  );
  setRows(
    'book_calendars',
    matching([{ id: OWNER_CALENDAR, owner_user_id: CREATOR, calendar_type: 'personal' }], 'id'),
  );
  setRows('book_event_attendees', []);
}

const ITEMS = [
  { entity_type: 'bench.dashboard', entity_id: DASH_PRIVATE },
  { entity_type: 'bench.dashboard', entity_id: DASH_ORG },
  { entity_type: 'bench.dashboard', entity_id: DASH_OWN },
  { entity_type: 'bench.dashboard', entity_id: DASH_ELSEWHERE },
  { entity_type: 'helpdesk.user', entity_id: CUSTOMER },
  { entity_type: 'helpdesk.user', entity_id: CUSTOMER_LEGACY },
  { entity_type: 'helpdesk.user', entity_id: CUSTOMER_ELSEWHERE },
  { entity_type: 'book.event', entity_id: BOOKING },
];

async function check(entityType: string, entityId: string) {
  return preflightAccess(ASKER, entityType, entityId, { scopeOrgId: ORG });
}

describe('bench.dashboard', () => {
  beforeEach(() => {
    resetMockDb();
    agentKey.holders.clear();
    seedEntities();
  });

  it("refuses another member's Private dashboard to a member", async () => {
    seedAsker('member');
    expect(await check('bench.dashboard', DASH_PRIVATE)).toEqual({
      allowed: false,
      reason: 'bench_private_not_owner',
      entity_org_id: ORG,
    });
  });

  it('allows the creator, org admins and SuperUsers to read a Private dashboard', async () => {
    seedAsker('member');
    expect(await check('bench.dashboard', DASH_OWN)).toMatchObject({ allowed: true });
    seedAsker('admin');
    expect(await check('bench.dashboard', DASH_PRIVATE)).toMatchObject({ allowed: true });
    seedAsker('member', true);
    expect(await check('bench.dashboard', DASH_PRIVATE)).toMatchObject({ allowed: true });
  });

  it('allows an Organization dashboard to any member, and nothing from another org', async () => {
    seedAsker('member');
    expect(await check('bench.dashboard', DASH_ORG)).toMatchObject({ allowed: true });
    expect(await check('bench.dashboard', DASH_ELSEWHERE)).toEqual({ allowed: false, reason: 'not_found' });
    expect(await check('bench.dashboard', 'not-a-uuid')).toEqual({ allowed: false, reason: 'not_found' });
  });
});

describe('helpdesk.user', () => {
  beforeEach(() => {
    resetMockDb();
    agentKey.holders.clear();
    seedEntities();
  });

  it('refuses a customer account to a member without a helpdesk agent key, and to viewers', async () => {
    seedAsker('member');
    expect(await check('helpdesk.user', CUSTOMER)).toEqual({
      allowed: false,
      reason: 'helpdesk_agent_required',
      entity_org_id: ORG,
    });
    seedAsker('viewer');
    agentKey.holders.add(ASKER); // a key never makes a viewer an agent
    expect(await check('helpdesk.user', CUSTOMER)).toMatchObject({ allowed: false, reason: 'helpdesk_agent_required' });
  });

  it('allows helpdesk agents: org admins, and members with a live agent key', async () => {
    seedAsker('admin');
    expect(await check('helpdesk.user', CUSTOMER)).toMatchObject({ allowed: true, entity_org_id: ORG });
    seedAsker('member');
    agentKey.holders.add(ASKER);
    expect(await check('helpdesk.user', CUSTOMER)).toMatchObject({ allowed: true });
  });

  it('refuses a legacy account with no org and an account in another org, even to an admin', async () => {
    seedAsker('admin');
    expect(await check('helpdesk.user', CUSTOMER_LEGACY)).toEqual({ allowed: false, reason: 'not_found' });
    expect(await check('helpdesk.user', CUSTOMER_ELSEWHERE)).toEqual({ allowed: false, reason: 'not_found' });
  });
});

describe('book.event for a public booking', () => {
  beforeEach(() => {
    resetMockDb();
    agentKey.holders.clear();
    seedEntities();
  });

  it("is visible to the booking-page owner and not to another member, org admins included", async () => {
    seedAsker('member');
    expect(await check('book.event', BOOKING)).toMatchObject({ allowed: false, reason: 'book_event_not_visible' });
    seedAsker('admin');
    expect(await check('book.event', BOOKING)).toMatchObject({ allowed: false, reason: 'book_event_not_visible' });
    // The owner: the same row with the asker as its creator.
    setRows(
      'book_events',
      matching([{ id: BOOKING, organization_id: ORG, calendar_id: OWNER_CALENDAR, created_by: ASKER }], 'id'),
    );
    seedAsker('member');
    expect(await check('book.event', BOOKING)).toMatchObject({ allowed: true });
  });
});

// The read gate Bolt checks for org-level events (entity_type
// 'org.read_gate'), the way applyReadGate checks an entity's gate.
describe('askerPassesOrgReadGate', () => {
  const campaignGate = { permission: 'blast.campaign.get', viewerFloor: true };
  const periodGate = { permission: 'bearing.period.list', viewerFloor: false };

  beforeEach(() => {
    resetMockDb();
    env.BBB_PERMISSIONS_ENFORCE = 'off';
  });

  it('refuses a guest a gate with the viewer floor, and allows a viewer', async () => {
    seedAsker('guest');
    expect(await askerPassesOrgReadGate(ASKER, ORG, campaignGate)).toBe(false);
    seedAsker('viewer');
    expect(await askerPassesOrgReadGate(ASKER, ORG, campaignGate)).toBe(true);
  });

  it('lets a guest through a gate without the floor unless permissions are enforced', async () => {
    seedAsker('guest');
    expect(await askerPassesOrgReadGate(ASKER, ORG, periodGate)).toBe(true);
    env.BBB_PERMISSIONS_ENFORCE = 'on';
    // No permission context grants it.
    expect(await askerPassesOrgReadGate(ASKER, ORG, periodGate)).toBe(false);
  });

  it('refuses anyone outside the org and lets a SuperUser through', async () => {
    seedAsker('admin');
    expect(await askerPassesOrgReadGate(ASKER, OTHER_ORG, campaignGate)).toBe(false);
    env.BBB_PERMISSIONS_ENFORCE = 'on';
    seedAsker('guest', true);
    expect(await askerPassesOrgReadGate(ASKER, ORG, campaignGate)).toBe(true);
  });
});

describe('checkMany agrees with preflightAccess', () => {
  beforeEach(() => {
    resetMockDb();
    agentKey.holders.clear();
    seedEntities();
  });

  for (const [role, keyHolder] of [
    ['member', false],
    ['member', true],
    ['viewer', false],
    ['admin', false],
  ] as const) {
    it(`for role ${role}${keyHolder ? ' with an agent key' : ''}`, async () => {
      seedAsker(role);
      if (keyHolder) agentKey.holders.add(ASKER);
      const view = await loadAskerVisibility(ASKER, ORG);
      const many = await view!.checkMany(ITEMS);
      const single = [];
      for (const item of ITEMS) single.push(await check(item.entity_type, item.entity_id));
      expect(many).toEqual(single);
      expect(many.some((r) => r.allowed)).toBe(true);
      expect(many.some((r) => !r.allowed)).toBe(true);
    });
  }
});
