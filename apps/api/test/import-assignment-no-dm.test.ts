import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// An import run that assigns a task (runImport, update strategy, assignee
// email mapped) goes through the real import service and the real
// updateTask. The assignee gets the email and the bell row, but no Banter DM:
// an import is not a person assigning work.

const { mockDb, mockQueueAdd, ids } = vi.hoisted(() => {
  const ids = {
    project: 'bbbbbbbb-0000-4000-8000-000000000001',
    phase: 'ffffffff-0000-4000-8000-000000000001',
    task: 'aaaaaaaa-0000-4000-8000-000000000001',
    actor: 'cccccccc-0000-4000-8000-000000000001',
    assignee: 'dddddddd-0000-4000-8000-000000000001',
    org: 'eeeeeeee-0000-4000-8000-000000000001',
  };
  const mockQueueAdd: Record<string, ReturnType<typeof vi.fn>> = {};
  const mockDb = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(async () => []),
  };
  return { mockDb, mockQueueAdd, ids };
});

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation((name: string) => {
    if (!mockQueueAdd[name]) mockQueueAdd[name] = vi.fn().mockResolvedValue({ id: 'job-1' });
    return { add: mockQueueAdd[name] };
  }),
}));
vi.mock('ioredis', () => ({ default: vi.fn().mockImplementation(() => ({})) }));
vi.mock('../src/db/index.js', () => ({ db: mockDb, connection: { end: vi.fn() } }));
vi.mock('../src/services/task-references.service.js', () => ({
  findForeignTaskReferences: vi.fn(async () => []),
  assertTaskReferencesInProject: vi.fn(async () => undefined),
  assertTaskUpdateReferences: vi.fn(async () => undefined),
}));
vi.mock('../src/services/realtime.service.js', () => ({ broadcastToProject: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/services/activity.service.js', () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/services/slack-notify.service.js', () => ({
  postToSlack: vi.fn().mockResolvedValue(undefined),
  taskDeepLink: vi.fn().mockReturnValue('/b3/tasks/task-1'),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn().mockReturnValue(undefined) }));
vi.mock('../src/lib/blueprint-sync.js', () => ({ postTaskSyncToBlueprint: vi.fn(async () => undefined) }));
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

import { runImport } from '../src/services/import.service.js';
import { enrichTask, loadActor, loadOrg } from '../src/services/bolt-event-enricher.service.js';
import { enqueueFeedFanin } from '../src/services/feed-queue.js';
import { phases } from '../src/db/schema/phases.js';
import { tasks } from '../src/db/schema/tasks.js';
import { users } from '../src/db/schema/users.js';

const fakeTask = {
  id: ids.task,
  project_id: ids.project,
  human_id: 'IMP-1',
  parent_task_id: null,
  title: 'Imported work',
  assignee_id: ids.assignee,
  labels: [],
  custom_fields: {},
};

let fetchUrls: string[] = [];

/** A select chain answered once awaited, at .where(), .limit() or .orderBy(). */
function chainFor(answer: () => unknown[]) {
  const c: Record<string, unknown> = {};
  for (const k of ['where', 'limit', 'orderBy', 'innerJoin', 'leftJoin']) c[k] = vi.fn(() => c);
  c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
    Promise.resolve().then(answer).then(res, rej);
  return c;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchUrls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetchUrls.push(url);
      return new Response('{}', { status: 201 });
    }),
  );
  mockDb.select.mockImplementation((fields: Record<string, unknown> | undefined) => ({
    from: (table: unknown) =>
      chainFor(() => {
        if (table === phases) return [{ id: ids.phase, project_id: ids.project, is_start: true, position: 0 }];
        if (table === tasks && fields && 'human_id' in fields) {
          return [{ id: ids.task, human_id: 'IMP-1', title: 'Imported work' }];
        }
        if (table === tasks && fields && 'assignee_id' in fields) return [{ assignee_id: null }];
        if (table === users && fields && 'notification_prefs' in fields) {
          return [
            { id: ids.assignee, kind: 'human', notification_prefs: {} },
            { id: ids.actor, kind: 'human', notification_prefs: {} },
          ];
        }
        if (table === users) return [{ id: ids.assignee, email: 'assignee@example.com' }];
        return [{ org_id: ids.org }];
      }),
  }));
  const returning = vi.fn().mockResolvedValue([fakeTask]);
  mockDb.update.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning })) })) });

  vi.mocked(enrichTask).mockResolvedValue({
    task: fakeTask,
    project: { id: ids.project, name: 'Imported Project' },
    phase: null,
    sprint: null,
    epic: null,
    assignee: { id: ids.assignee, email: 'assignee@example.com', name: 'Assignee' },
    reporter: null,
  } as never);
  vi.mocked(loadActor).mockResolvedValue({ id: ids.actor, name: 'Importer' } as never);
  vi.mocked(loadOrg).mockResolvedValue({ id: ids.org, name: 'Org' } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('import run that assigns a task', () => {
  it('sends the email and bell row but no Banter DM', async () => {
    const result = await runImport(
      ids.project,
      {
        rows: [{ Ref: 'IMP-1', Feature: 'Imported work', Owner: 'assignee@example.com' }],
        mapping: { title: 'Feature', human_id: 'Ref', assignee_email: 'Owner' },
        options: { duplicate_strategy: 'update' },
      } as never,
      ids.actor,
    );
    expect(result.updated).toBe(1);

    // The assignment block ran to its end (the feed entry is its last step).
    await vi.waitFor(() => expect(vi.mocked(enqueueFeedFanin)).toHaveBeenCalled(), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 50));

    expect(mockQueueAdd['email']?.mock.calls.length ?? 0).toBe(1);
    expect(mockQueueAdd['notifications']?.mock.calls.length ?? 0).toBe(1);
    expect(fetchUrls.filter((u) => u.endsWith('/v1/internal/dm'))).toEqual([]);
  });
});
