import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';

// Contract: queue one platform email (no org_id) per active human SuperUser,
// skipping *.internal sentinel and service addresses, with an escaped html
// part; with no recipients, queue nothing and say so in the log.

const executeMock = vi.fn(async (_q: unknown): Promise<unknown[]> => []);
vi.mock('./db.js', () => ({
  getDb: () => ({ execute: executeMock }),
}));

const { alertSuperusers } = await import('./alert-superusers.js');

function fakeLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

const addMock = vi.fn(async (..._a: unknown[]) => ({}));
const queue = { add: addMock };

beforeEach(() => {
  executeMock.mockReset();
  addMock.mockClear();
});

describe('alertSuperusers', () => {
  it('queues one platform email per SuperUser, deduped by address', async () => {
    executeMock.mockResolvedValue([{ email: 'a@example.com' }, { email: 'b@example.com' }, { email: 'a@example.com' }]);
    const n = await alertSuperusers({ subject: 'Calls are down', text: 'Renew <now> & then check' }, fakeLogger(), queue);
    expect(n).toBe(2);
    expect(addMock).toHaveBeenCalledTimes(2);
    const [name, data] = addMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe('system-alert');
    expect(data.to).toBe('a@example.com');
    expect(data.subject).toBe('Calls are down');
    expect(data.text).toBe('Renew <now> & then check');
    expect(data.html).toContain('Renew &lt;now&gt; &amp; then check');
    expect(data).not.toHaveProperty('org_id');
  });

  it('selects only active human SuperUsers and skips .internal addresses', async () => {
    executeMock.mockResolvedValue([]);
    await alertSuperusers({ subject: 's', text: 't' }, fakeLogger(), queue);
    const q = JSON.stringify(executeMock.mock.calls[0]?.[0]);
    expect(q).toContain('is_superuser = true');
    expect(q).toContain('is_active = true');
    expect(q).toContain("kind = 'human'");
    expect(q).toContain(".internal");
  });

  it('queues nothing and warns when there is no SuperUser to alert', async () => {
    executeMock.mockResolvedValue([]);
    const logger = fakeLogger();
    const n = await alertSuperusers({ subject: 's', text: 't' }, logger, queue);
    expect(n).toBe(0);
    expect(addMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });
});
