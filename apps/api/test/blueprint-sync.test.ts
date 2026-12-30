import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postTaskSyncToBlueprint } from '../src/lib/blueprint-sync.js';

// The task to Blueprint sync is best-effort, but a refusal other than 404
// (for example a payload the other service does not accept yet) is logged
// so it does not go unnoticed.

const TASK = '00000000-0000-4000-8000-0000000004a1';
const ORG = '00000000-0000-4000-8000-00000000000a';

let warn: ReturnType<typeof vi.spyOn>;
let status: number;
const fetchMock = vi.fn(async () => new Response('{}', { status }));

beforeEach(() => {
  status = 200;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  warn.mockRestore();
});

describe('postTaskSyncToBlueprint', () => {
  it('sends the task, its org and the changed fields', async () => {
    await postTaskSyncToBlueprint('http://blueprint-api:4015/v1', 'secret', {
      task_id: TASK,
      org_id: ORG,
      title: 'New',
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://blueprint-api:4015/v1/internal/sync-from-task');
    expect(JSON.parse(String(init.body))).toEqual({ task_id: TASK, org_id: ORG, title: 'New' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a refused payload', async () => {
    status = 400;
    await postTaskSyncToBlueprint('http://b', 'secret', { task_id: TASK, org_id: ORG, title: 'x' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('HTTP 400');
  });

  it('stays quiet on 404', async () => {
    status = 404;
    await postTaskSyncToBlueprint('http://b', 'secret', { task_id: TASK, org_id: ORG, title: 'x' });
    expect(warn).not.toHaveBeenCalled();
  });
});
