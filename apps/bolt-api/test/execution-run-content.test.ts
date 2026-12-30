import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Run history access at the service level.
//
// 1. Run content (the trigger event copy, condition values read from it,
//    step parameters and responses) is shown only to the automation's owner
//    and the person its actions run as. Ingest records a member's automation
//    runs on events that member may read, including their own DMs, so an org
//    admin who is neither person sees the run with that content left out.
// 2. Members only see runs of automations they own or that run as them; the
//    list and trace queries carry that filter.

const dbQueue: unknown[] = [];
const whereCalls: unknown[] = [];

function makeChain(finalValue: unknown) {
  const chain: any = {};
  for (const m of ['select', 'from', 'innerJoin', 'leftJoin', 'orderBy', 'limit', 'groupBy', 'offset', 'values', 'returning', 'set']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.where = vi.fn((arg: unknown) => {
    whereCalls.push(arg);
    return chain;
  });
  chain.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
    Promise.resolve(finalValue).then(resolve, reject);
  return chain;
}

vi.mock('../src/db/index.js', () => ({
  db: {
    select: vi.fn(() => makeChain(dbQueue.shift() ?? [])),
    insert: vi.fn(() => makeChain(dbQueue.shift() ?? [])),
    update: vi.fn(() => makeChain([])),
    delete: vi.fn(() => makeChain([])),
  },
  connection: { end: vi.fn() },
}));

import {
  getExecution,
  listExecutions,
  listOrgExecutions,
  retryExecution,
} from '../src/services/execution.service.js';
import { getTraceByEventId, listRecentEvents } from '../src/services/event-trace.service.js';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const MEMBER_A = '00000000-0000-0000-0000-0000000000a1';
const MEMBER_B = '00000000-0000-0000-0000-0000000000b1';
const ADMIN = { id: '00000000-0000-0000-0000-0000000000ad', role: 'admin', is_superuser: false };
const SUPERUSER = { id: '00000000-0000-0000-0000-00000000005e', role: 'member', is_superuser: true };
const OWNER_A = { id: MEMBER_A, role: 'member', is_superuser: false };
const OTHER_MEMBER = { id: MEMBER_B, role: 'member', is_superuser: false };

const AUTOMATION_ID = '00000000-0000-0000-0000-00000000a0a0';
const EXECUTION_ID = '00000000-0000-0000-0000-00000000e0e0';
const EVENT_ID = '00000000-0000-0000-0000-00000000ee01';
const DM_TEXT = 'dm text only the two participants may read';

function dmExecution(status = 'success') {
  return {
    id: EXECUTION_ID,
    automation_id: AUTOMATION_ID,
    status,
    trigger_event: {
      message: { content: DM_TEXT },
      channel: { type: 'dm' },
      _event_id: EVENT_ID,
      _source: 'banter',
      _event_type: 'message.posted',
    },
    event_id: EVENT_ID,
    started_at: new Date('2026-12-01T00:00:00Z'),
    completed_at: new Date('2026-12-01T00:00:01Z'),
    duration_ms: 1000,
    conditions_met: true,
    condition_log: [
      { field: 'event.message.content', operator: 'contains', expected: 'dm', actual: DM_TEXT, result: true },
    ],
    evaluation_trace: [
      {
        rule_id: AUTOMATION_ID,
        rule_name: 'Forward my DMs',
        matched: true,
        conditions: [
          { condition_id: null, operator: 'contains', field: 'event.message.content', expected: 'dm', actual: DM_TEXT, result: true },
        ],
        actions: [],
      },
    ],
    error_message: null,
    error_step: null,
    created_at: new Date('2026-12-01T00:00:00Z'),
  };
}

function dmStep() {
  return {
    id: '00000000-0000-0000-0000-00000000f0f0',
    execution_id: EXECUTION_ID,
    action_id: '00000000-0000-0000-0000-00000000c0c0',
    step_index: 0,
    mcp_tool: 'banter_post_message',
    parameters_resolved: { content: DM_TEXT },
    status: 'success',
    response: { echoed: DM_TEXT },
    error_message: null,
    duration_ms: 12,
    executed_at: new Date('2026-12-01T00:00:01Z'),
  };
}

const automationOfA = { org_id: ORG_ID, created_by: MEMBER_A, actions_updated_by: null };

function render(where: unknown): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(where as SQL);
}

beforeEach(() => {
  dbQueue.length = 0;
  whereCalls.length = 0;
});

describe('run content is shown only to the owner and the person the actions run as', () => {
  for (const [label, viewer] of [
    ['an org admin who is not in the DM', ADMIN],
    ['a SuperUser who is not in the DM', SUPERUSER],
  ] as const) {
    it(`GET /executions/:id as ${label} leaves out the event copy, condition values and step detail`, async () => {
      dbQueue.push([dmExecution()], [automationOfA], [dmStep()]);
      const result = await getExecution(EXECUTION_ID, ORG_ID, viewer);
      expect(result).not.toBeNull();
      expect(JSON.stringify(result)).not.toContain(DM_TEXT);
      expect(result!.content_hidden).toBe(true);
      expect(result!.trigger_event).toEqual({
        _event_id: EVENT_ID,
        _source: 'banter',
        _event_type: 'message.posted',
        _payload_omitted: true,
      });
      expect(result!.steps[0]!.detail_hidden).toBe(true);
      expect(result!.steps[0]!.parameters_resolved).toBeNull();
      expect(result!.steps[0]!.response).toBeNull();
      // What the run did is still visible.
      expect(result!.status).toBe('success');
      expect(result!.steps[0]!.mcp_tool).toBe('banter_post_message');
      expect((result!.condition_log as any[])[0].result).toBe(true);
      expect((result!.condition_log as any[])[0].expected).toBe('dm');
    });
  }

  it('the automation owner sees the full run', async () => {
    dbQueue.push([dmExecution()], [automationOfA], [dmStep()]);
    const result = await getExecution(EXECUTION_ID, ORG_ID, OWNER_A);
    expect(result!.content_hidden).toBe(false);
    expect(JSON.stringify(result!.trigger_event)).toContain(DM_TEXT);
    expect(result!.steps[0]!.detail_hidden).toBe(false);
    expect(result!.steps[0]!.parameters_resolved).toEqual({ content: DM_TEXT });
  });

  it('the person the actions run as sees the full run', async () => {
    dbQueue.push(
      [dmExecution()],
      [{ org_id: ORG_ID, created_by: MEMBER_B, actions_updated_by: MEMBER_A }],
      [dmStep()],
    );
    const result = await getExecution(EXECUTION_ID, ORG_ID, OWNER_A);
    expect(result!.content_hidden).toBe(false);
    expect(JSON.stringify(result)).toContain(DM_TEXT);
  });

  it('GET /executions as an org admin leaves out content of runs they do not own, keeps their own', async () => {
    dbQueue.push(
      [{ id: AUTOMATION_ID }, { id: '00000000-0000-0000-0000-00000000a0a1' }],
      [
        { execution: dmExecution(), automation_name: 'A', created_by: MEMBER_A, actions_updated_by: null },
        {
          execution: { ...dmExecution(), id: '00000000-0000-0000-0000-00000000e0e1' },
          automation_name: 'Admin own',
          created_by: ADMIN.id,
          actions_updated_by: null,
        },
      ],
    );
    const result = await listOrgExecutions({ orgId: ORG_ID, viewer: ADMIN });
    expect(result.data).toHaveLength(2);
    expect(result.data[0]!.content_hidden).toBe(true);
    expect(JSON.stringify(result.data[0])).not.toContain(DM_TEXT);
    expect(result.data[1]!.content_hidden).toBe(false);
    expect(JSON.stringify(result.data[1])).toContain(DM_TEXT);
  });

  it('GET /automations/:id/executions as an org admin leaves out the content', async () => {
    dbQueue.push([{ id: AUTOMATION_ID, created_by: MEMBER_A, actions_updated_by: null }], [dmExecution()]);
    const result = await listExecutions({ automationId: AUTOMATION_ID, orgId: ORG_ID, viewer: ADMIN });
    expect(result.data[0]!.content_hidden).toBe(true);
    expect(JSON.stringify(result)).not.toContain(DM_TEXT);
  });

  it('GET /automations/:id/executions as the owner shows the content', async () => {
    dbQueue.push([{ id: AUTOMATION_ID, created_by: MEMBER_A, actions_updated_by: null }], [dmExecution()]);
    const result = await listExecutions({ automationId: AUTOMATION_ID, orgId: ORG_ID, viewer: OWNER_A });
    expect(result.data[0]!.content_hidden).toBe(false);
    expect(JSON.stringify(result)).toContain(DM_TEXT);
  });

  it('POST /executions/:id/retry by an org admin returns the new run without the event copy', async () => {
    dbQueue.push(
      [dmExecution('failed')],
      [automationOfA],
      [{ max_executions_per_hour: 100 }],
      [{ count: 0 }],
      // insert ... returning
      [{ ...dmExecution('running'), id: '00000000-0000-0000-0000-00000000e0e2' }],
    );
    const result = await retryExecution(EXECUTION_ID, ORG_ID, ADMIN);
    expect(result.content_hidden).toBe(true);
    expect(JSON.stringify(result)).not.toContain(DM_TEXT);
  });

  it('GET /events/:id/trace as an org admin leaves out the condition values', async () => {
    dbQueue.push(
      [
        {
          execution: dmExecution(),
          automation_name: 'A',
          org_id: ORG_ID,
          created_by: MEMBER_A,
          actions_updated_by: null,
        },
      ],
      [dmStep()],
    );
    const trace = await getTraceByEventId(EVENT_ID, ORG_ID, ADMIN);
    expect(trace).toHaveLength(1);
    expect(trace[0]!.content_hidden).toBe(true);
    expect(JSON.stringify(trace)).not.toContain(DM_TEXT);
    expect(trace[0]!.rules[0]!.conditions[0]!.result).toBe(true);
    expect(trace[0]!.rules[0]!.conditions[0]!.actual).toBeNull();
  });

  it('GET /events/:id/trace as the owner shows the condition values', async () => {
    dbQueue.push(
      [
        {
          execution: dmExecution(),
          automation_name: 'A',
          org_id: ORG_ID,
          created_by: MEMBER_A,
          actions_updated_by: null,
        },
      ],
      [dmStep()],
    );
    const trace = await getTraceByEventId(EVENT_ID, ORG_ID, OWNER_A);
    expect(trace[0]!.content_hidden).toBe(false);
    expect(trace[0]!.rules[0]!.conditions[0]!.actual).toBe(DM_TEXT);
  });
});

describe('members only see runs of automations they own or that run as them', () => {
  function expectOwnerFilter(where: unknown, userId: string) {
    const q = render(where);
    expect(q.sql).toContain('"created_by"');
    expect(q.sql).toContain('"actions_updated_by"');
    expect(q.params).toContain(userId);
  }

  it('GET /executions as a member filters the automations to theirs', async () => {
    dbQueue.push([]);
    const result = await listOrgExecutions({ orgId: ORG_ID, viewer: OTHER_MEMBER });
    expect(result.data).toEqual([]);
    expect(whereCalls).toHaveLength(1);
    expectOwnerFilter(whereCalls[0], MEMBER_B);
  });

  it('GET /executions as an org admin does not filter by owner', async () => {
    dbQueue.push([]);
    await listOrgExecutions({ orgId: ORG_ID, viewer: ADMIN });
    expect(render(whereCalls[0]).sql).not.toContain('"created_by"');
  });

  it('GET /automations/:id/executions as a member who does not own it is refused', async () => {
    dbQueue.push([{ id: AUTOMATION_ID, created_by: MEMBER_A, actions_updated_by: null }]);
    await expect(
      listExecutions({ automationId: AUTOMATION_ID, orgId: ORG_ID, viewer: OTHER_MEMBER }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('GET /executions/:id as a member who does not own it returns nothing', async () => {
    dbQueue.push([dmExecution()], [automationOfA], [dmStep()]);
    expect(await getExecution(EXECUTION_ID, ORG_ID, OTHER_MEMBER)).toBeNull();
  });

  it('POST /executions/:id/retry by a member who does not own it is not found', async () => {
    dbQueue.push([dmExecution('failed')], [automationOfA]);
    await expect(retryExecution(EXECUTION_ID, ORG_ID, OTHER_MEMBER)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('GET /events/:id/trace as a member filters to their automations', async () => {
    dbQueue.push([]);
    await getTraceByEventId(EVENT_ID, ORG_ID, OTHER_MEMBER);
    expectOwnerFilter(whereCalls[0], MEMBER_B);
  });

  it('GET /events/recent as a member filters to their automations', async () => {
    dbQueue.push([]);
    await listRecentEvents({ orgId: ORG_ID, viewer: OTHER_MEMBER });
    expectOwnerFilter(whereCalls[0], MEMBER_B);
  });

  it('GET /events/recent as an org admin does not filter by owner', async () => {
    dbQueue.push([]);
    await listRecentEvents({ orgId: ORG_ID, viewer: ADMIN });
    expect(render(whereCalls[0]).sql).not.toContain('"created_by"');
  });
});
