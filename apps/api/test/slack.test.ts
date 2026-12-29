import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------- mocks ----------
const { mockDb } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  return { mockDb };
});

vi.mock('../src/db/index.js', () => ({
  db: mockDb,
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    PUBLIC_URL: 'http://localhost/b3',
    DATABASE_URL: 'postgres://test',
    NODE_ENV: 'test',
    PORT: 4000,
    HOST: '0.0.0.0',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
  },
}));

// Patch global fetch for slack webhook posts
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { postToSlack } from '../src/services/slack-notify.service.js';

// ---------- helpers ----------
function chainSelect(rows: unknown[]) {
  const limitFn = vi.fn().mockResolvedValue(rows);
  const whereFn = vi.fn().mockReturnValue({ limit: limitFn });
  const fromFn = vi.fn().mockReturnValue({ where: whereFn });
  mockDb.select.mockReturnValue({ from: fromFn });
  return { fromFn, whereFn, limitFn };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200 });
});

describe('postToSlack', () => {
  it('is a no-op when no integration row exists', async () => {
    chainSelect([]);
    await postToSlack('project-1', { event_type: 'task.created', text: 'hello' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is a no-op when integration.enabled is false', async () => {
    chainSelect([
      {
        webhook_url: 'https://example.com/hook',
        enabled: false,
        notify_on_task_created: true,
        notify_on_task_completed: true,
        notify_on_sprint_started: true,
        notify_on_sprint_completed: true,
      },
    ]);
    await postToSlack('project-1', { event_type: 'task.created', text: 'hello' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('respects the notify_on_task_created flag', async () => {
    chainSelect([
      {
        webhook_url: 'https://example.com/hook',
        enabled: true,
        notify_on_task_created: false,
        notify_on_task_completed: true,
        notify_on_sprint_started: true,
        notify_on_sprint_completed: true,
      },
    ]);
    await postToSlack('project-1', { event_type: 'task.created', text: 'hello' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts to the webhook when enabled and event flag is on', async () => {
    chainSelect([
      {
        webhook_url: 'https://example.com/hook',
        enabled: true,
        notify_on_task_created: true,
        notify_on_task_completed: true,
        notify_on_sprint_started: true,
        notify_on_sprint_completed: true,
      },
    ]);
    await postToSlack('project-1', { event_type: 'task.created', text: 'hello' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://example.com/hook');
    expect((opts as { method: string }).method).toBe('POST');
    const body = JSON.parse((opts as { body: string }).body);
    expect(body.text).toBe('hello');
  });

  it('never throws when fetch rejects (fire-and-forget)', async () => {
    chainSelect([
      {
        webhook_url: 'https://example.com/hook',
        enabled: true,
        notify_on_task_created: true,
        notify_on_task_completed: true,
        notify_on_sprint_started: true,
        notify_on_sprint_completed: true,
      },
    ]);
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(
      postToSlack('project-1', { event_type: 'task.created', text: 'hello' }),
    ).resolves.toBeUndefined();
  });

  it('does not post to a stored webhook URL on a private address', async () => {
    chainSelect([
      {
        webhook_url: 'http://169.254.169.254/latest',
        enabled: true,
        notify_on_task_created: true,
        notify_on_task_completed: true,
        notify_on_sprint_started: true,
        notify_on_sprint_completed: true,
      },
    ]);
    await postToSlack('project-1', { event_type: 'task.created', text: 'hello' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Slash command route tests live in slack-slash-command.test.ts.
