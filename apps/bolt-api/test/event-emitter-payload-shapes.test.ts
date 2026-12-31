import { describe, it, expect, vi } from 'vitest';

// Subjects are read from payloads as the emitters really send them, not only
// as the catalog writes them:
//   - board-api (lib/bolt-events.ts buildBoardEventPayload) and blast-api
//     (lib/bolt-events.ts buildCampaignEventPayload, services/tracking.service.ts,
//     services/webhook.service.ts) send flat dotted keys such as
//     { 'board.id': ... } and { 'contact.id': ... }. Their subject is the
//     same board or contact, and an automation whose owner may read it runs.
//   - when a payload carries a subject both flat and nested, both are checked.
//   - bearing kr.deleted (routes/key-results.ts) names the deleted key result
//     as key_result.id; like kr.id it can no longer be checked, so the event
//     is checked against its goal.

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
  },
}));

const ORG = '00000000-0000-4000-8000-000000000001';
const BOARD = '00000000-0000-4000-8000-0000000000b1';
const OTHER_BOARD = '00000000-0000-4000-8000-0000000000b2';
const PROJECT = '00000000-0000-4000-8000-0000000000f1';
const CAMPAIGN = '00000000-0000-4000-8000-0000000000c1';
const CONTACT = '00000000-0000-4000-8000-0000000000c2';
const GOAL = '00000000-0000-4000-8000-0000000000e1';
const KR = '00000000-0000-4000-8000-0000000000e2';
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const COLLABORATOR = '00000000-0000-4000-8000-0000000000a2';

const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any;

/** board.created exactly as buildBoardEventPayload builds it. */
const boardCreated = {
  source: 'board',
  eventType: 'board.created',
  payload: {
    'board.id': BOARD,
    'board.url': `http://localhost/board/${BOARD}`,
    'board.element_count': 0,
    'board.collaborator_count': 0,
    'board.name': 'Private planning board',
    'board.visibility': 'private',
    'board.project_id': PROJECT,
    'board.template_id': null,
    'board.created_by': OWNER,
    'actor.id': OWNER,
    'org.id': ORG,
  },
};

/** engagement.opened exactly as buildEngagementEventPayload builds it. */
const engagementOpened = {
  source: 'blast',
  eventType: 'engagement.opened',
  payload: {
    'campaign.id': CAMPAIGN,
    'campaign.name': 'Spring launch',
    'campaign.url': `http://localhost/blast/campaigns/${CAMPAIGN}`,
    'actor.id': OWNER,
    'org.id': ORG,
    'contact.id': CONTACT,
    'contact.email': 'customer@example.com',
    'engagement.event_type': 'opened',
    'engagement.occurred_at': '2026-12-31T00:00:00.000Z',
  },
};

function preflightFetch(allowed: (userId: string, type: string, id: string) => boolean) {
  return vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}');
    return new Response(
      JSON.stringify({ allowed: allowed(body.asker_user_id, body.entity_type, body.entity_id) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
}

describe('subjects in payloads as the emitters send them', () => {
  it('reads the board of a board event sent with flat dotted keys', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects(boardCreated);
    expect(out.complete).toBe(true);
    expect(out.subjects).toContainEqual({ type: 'board.board', id: BOARD });
  });

  it('reads the recipient contact of a Blast engagement event sent with flat dotted keys', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects(engagementOpened);
    expect(out.complete).toBe(true);
    expect(out.subjects).toEqual([{ type: 'bond.contact', id: CONTACT }]);
  });

  it('runs a board automation for a user who may read the board and not for one who may not', async () => {
    const { createEventVisibilityChecker } = await import('../src/services/event-visibility.js');
    const fetchImpl = preflightFetch((user, type) => type === 'org' || user === COLLABORATOR);
    const checker = createEventVisibilityChecker({ orgId: ORG, event: boardCreated, logger, fetchImpl });
    expect(await checker.userCanSeeEvent(COLLABORATOR)).toBe(true);
    expect(await checker.userCanSeeEvent(OWNER)).toBe(false);
  });

  it('checks both ids when a payload names a subject flat and nested', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects({
      source: 'board',
      eventType: 'board.updated',
      payload: { 'board.id': BOARD, board: { id: OTHER_BOARD } },
    });
    expect(out.subjects).toContainEqual({ type: 'board.board', id: BOARD });
    expect(out.subjects).toContainEqual({ type: 'board.board', id: OTHER_BOARD });
  });

  it('checks bearing kr.deleted against its goal, not the deleted key result', async () => {
    const { extractEventSubjects } = await import('../src/services/event-visibility.js');
    const out = extractEventSubjects({
      source: 'bearing',
      eventType: 'kr.deleted',
      payload: {
        key_result: { id: KR, goal_id: GOAL, title: 'Ship it' },
        goal: { id: GOAL, title: 'Q1' },
        id: KR,
        goal_id: GOAL,
      },
    });
    expect(out.complete).toBe(true);
    expect(out.subjects).toEqual([{ type: 'bearing.goal', id: GOAL }]);
  });
});
