import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// updateTask's assignment notification (email, Banter DM, bell row):
//   - only when the assignee actually changes;
//   - none of the three when the assignee turned off "Task assigned to me"
//     (users.notification_prefs.assigned === false);
//   - no Banter DM for import runs, or when the actor is an agent or a
//     service account (email and bell still go out);
//   - the DM is sent as the actor (actor_user_id -> banter from_user_id).

const { mockDb, mockQueueAdd, rows } = vi.hoisted(() => {
  const rows = {
    previousAssignee: null as string | null,
    assigneePrefs: {} as Record<string, unknown>,
    actorKind: 'human' as string,
  };
  const mockQueueAdd: Record<string, ReturnType<typeof vi.fn>> = {};
  const mockDb = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(),
  };
  return { mockDb, mockQueueAdd, rows };
});

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation((name: string) => {
    if (!mockQueueAdd[name]) mockQueueAdd[name] = vi.fn().mockResolvedValue({ id: 'job-1' });
    return { add: mockQueueAdd[name] };
  }),
}));
vi.mock('ioredis', () => ({ default: vi.fn().mockImplementation(() => ({})) }));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/realtime.service.js', () => ({ broadcastToProject: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/services/slack-notify.service.js', () => ({
  postToSlack: vi.fn().mockResolvedValue(undefined),
  taskDeepLink: vi.fn().mockReturnValue('/b3/tasks/task-1'),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn().mockReturnValue(undefined) }));
vi.mock('../src/services/feed-queue.js', () => ({
  enqueueFeedFanin: vi.fn().mockResolvedValue(undefined),
  feedFaninForTask: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/services/bolt-event-enricher.service.js', () => ({
  enrichTask: vi.fn(),
  loadActor: vi.fn(),
  loadOrg: vi.fn(),
  loadPhase: vi.fn().mockResolvedValue(null),
}));
vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
  },
}));

import { updateTask } from '../src/services/task.service.js';
import { enrichTask, loadActor, loadOrg } from '../src/services/bolt-event-enricher.service.js';
import { publishBoltEvent } from '../src/lib/bolt-events.js';
import { enqueueFeedFanin } from '../src/services/feed-queue.js';
import { planAssignmentNotification } from '../src/services/notification-fanout.service.js';

const TASK_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const PROJECT_ID = 'bbbbbbbb-0000-4000-8000-000000000001';
const ACTOR_ID = 'cccccccc-0000-4000-8000-000000000001';
const ASSIGNEE_ID = 'dddddddd-0000-4000-8000-000000000001';
const ORG_ID = 'eeeeeeee-0000-4000-8000-000000000001';

const fakeTask = {
  id: TASK_ID,
  project_id: PROJECT_ID,
  human_id: 'TST-1',
  parent_task_id: null,
  title: 'Fix the login bug',
  assignee_id: ASSIGNEE_ID,
  labels: [],
  custom_fields: {},
};

let fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  rows.previousAssignee = null;
  rows.assigneePrefs = {};
  rows.actorKind = 'human';
  fetchCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      fetchCalls.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 201 });
    }),
  );

  // Every select is answered by what it asks for.
  mockDb.select.mockImplementation((fields: Record<string, unknown> | undefined) => {
    const answer = () => {
      if (fields && 'notification_prefs' in fields) {
        return [
          { id: ASSIGNEE_ID, kind: 'human', notification_prefs: rows.assigneePrefs },
          { id: ACTOR_ID, kind: rows.actorKind, notification_prefs: {} },
        ];
      }
      if (fields && 'assignee_id' in fields) return [{ assignee_id: rows.previousAssignee }];
      return [{ org_id: ORG_ID }];
    };
    const limit = vi.fn(async () => answer());
    const where = vi.fn(() => ({ limit }));
    return { from: vi.fn(() => ({ where })) };
  });
  const returning = vi.fn().mockResolvedValue([fakeTask]);
  mockDb.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning })) })) });

  vi.mocked(enrichTask).mockResolvedValue({
    task: fakeTask,
    project: { id: PROJECT_ID, name: 'Test Project' },
    phase: null,
    sprint: null,
    epic: null,
    assignee: { id: ASSIGNEE_ID, email: 'assignee@example.com', name: 'Assignee User' },
    reporter: null,
  } as never);
  vi.mocked(loadActor).mockResolvedValue({ id: ACTOR_ID, name: 'Actor User' } as never);
  vi.mocked(loadOrg).mockResolvedValue({ id: ORG_ID, name: 'Test Org' } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Wait until the fire-and-forget event block has run to its end. */
async function settle(expectAssignmentBlock: boolean) {
  await vi.waitFor(() => expect(vi.mocked(publishBoltEvent)).toHaveBeenCalled(), { timeout: 2000 });
  if (expectAssignmentBlock) {
    await vi.waitFor(() => expect(vi.mocked(enqueueFeedFanin)).toHaveBeenCalled(), { timeout: 2000 });
  }
  await new Promise((r) => setTimeout(r, 50));
}

const emails = () => mockQueueAdd['email']?.mock.calls.length ?? 0;
const bells = () => mockQueueAdd['notifications']?.mock.calls.length ?? 0;
const dms = () => fetchCalls.filter((c) => c.url.endsWith('/v1/internal/dm'));

describe('task assignment notification', () => {
  it('sends email, a Banter DM as the actor, and the bell row on a new assignment', async () => {
    await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID);
    await settle(true);
    expect(emails()).toBe(1);
    expect(bells()).toBe(1);
    expect(dms()).toHaveLength(1);
    expect(dms()[0]!.body).toMatchObject({ from_user_id: ACTOR_ID, to_user_id: ASSIGNEE_ID, org_id: ORG_ID });
  });

  it('sends nothing when the assignee did not change', async () => {
    rows.previousAssignee = ASSIGNEE_ID;
    await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID);
    await settle(false);
    expect(emails()).toBe(0);
    expect(bells()).toBe(0);
    expect(dms()).toHaveLength(0);
  });

  it('sends nothing, and adds no Banter Feed entry, when the assignee turned off "Task assigned to me"', async () => {
    rows.assigneePrefs = { assigned: false };
    await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID);
    await settle(false);
    expect(emails()).toBe(0);
    expect(bells()).toBe(0);
    expect(dms()).toHaveLength(0);
    expect(vi.mocked(enqueueFeedFanin)).not.toHaveBeenCalled();
  });

  it('adds the Banter Feed "assigned to me" entry when the preference is on', async () => {
    await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID);
    await settle(true);
    expect(vi.mocked(enqueueFeedFanin)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueFeedFanin).mock.calls[0]![0]).toMatchObject({
      direct_recipients: [expect.objectContaining({ user_id: ASSIGNEE_ID, category: 'bam.task.assigned_to_me' })],
    });
  });

  it('skips only the DM for an import run', async () => {
    await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID, undefined, undefined, { viaImport: true });
    await settle(true);
    expect(emails()).toBe(1);
    expect(bells()).toBe(1);
    expect(dms()).toHaveLength(0);
  });

  it('skips only the DM when the actor is an agent or a service account', async () => {
    for (const kind of ['agent', 'service']) {
      vi.clearAllMocks();
      fetchCalls = [];
      rows.actorKind = kind;
      await updateTask(TASK_ID, { assignee_id: ASSIGNEE_ID }, ACTOR_ID);
      await settle(true);
      expect(emails(), kind).toBe(1);
      expect(bells(), kind).toBe(1);
      expect(dms(), kind).toHaveLength(0);
    }
  });
});

describe('planAssignmentNotification', () => {
  it('treats a missing preference as on', () => {
    expect(planAssignmentNotification({ assigneePrefs: {}, actorKind: 'human', viaImport: false })).toEqual({
      channels: ['email', 'banter_dm'],
      bell: true,
    });
    expect(planAssignmentNotification({ assigneePrefs: null, actorKind: null, viaImport: false })).toEqual({
      channels: ['email', 'banter_dm'],
      bell: true,
    });
  });

  it('turns everything off only for an explicit false', () => {
    expect(planAssignmentNotification({ assigneePrefs: { assigned: false }, actorKind: 'human', viaImport: false })).toEqual({
      channels: [],
      bell: false,
    });
    expect(
      planAssignmentNotification({ assigneePrefs: { assigned: true }, actorKind: 'human', viaImport: false }).bell,
    ).toBe(true);
  });
});
