import { describe, it, expect, vi, beforeEach } from 'vitest';

// An auto-finalizing recurring schedule finalizes every invoice it
// generates, and finalizing is an admin/owner step. Members can run plain
// (draft-only) schedules, but only a caller who may finalize can turn
// auto-finalize on or edit a schedule that has it on.

const { mockSelect, mockUpdate } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, update: mockUpdate, insert: vi.fn(), delete: vi.fn() },
  connection: { end: vi.fn() },
}));
vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  for (const m of ['from', 'where', 'orderBy', 'set', 'values', 'innerJoin', 'leftJoin']) {
    obj[m] = vi.fn().mockReturnValue(obj);
  }
  obj.limit = vi.fn().mockResolvedValue(result);
  obj.returning = vi.fn().mockResolvedValue(result);
  return obj;
}

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const SCHEDULE_ID = '00000000-0000-0000-0000-000000000500';

function schedule(overrides: Record<string, unknown> = {}) {
  return {
    id: SCHEDULE_ID,
    organization_id: ORG_ID,
    status: 'active',
    auto_finalize: false,
    cadence: 'monthly',
    ...overrides,
  };
}

describe('recurring schedules and auto-finalize', () => {
  let svc: typeof import('../src/services/recurring-invoice.service.js');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    svc = await import('../src/services/recurring-invoice.service.js');
  });

  it('refuses a caller who may not finalize turning auto-finalize on', async () => {
    mockSelect.mockReturnValueOnce(chainable([schedule()])).mockReturnValueOnce(chainable([]));
    await expect(
      svc.updateRecurring(SCHEDULE_ID, ORG_ID, { auto_finalize: true }, { canFinalize: false }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a caller who may not finalize editing an auto-finalizing schedule', async () => {
    mockSelect
      .mockReturnValueOnce(chainable([schedule({ auto_finalize: true })]))
      .mockReturnValueOnce(chainable([]));
    await expect(
      svc.updateRecurring(SCHEDULE_ID, ORG_ID, { name: 'Renamed' }, { canFinalize: false }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('lets a member edit a draft-only schedule', async () => {
    mockSelect.mockReturnValue(chainable([schedule()]));
    mockUpdate.mockReturnValue(chainable([schedule({ name: 'Renamed' })]));
    await svc.updateRecurring(SCHEDULE_ID, ORG_ID, { name: 'Renamed' }, { canFinalize: false });
    expect(mockUpdate).toHaveBeenCalled();
  });

  it('lets an admin turn auto-finalize on', async () => {
    mockSelect.mockReturnValue(chainable([schedule()]));
    mockUpdate.mockReturnValue(chainable([schedule({ auto_finalize: true })]));
    await svc.updateRecurring(SCHEDULE_ID, ORG_ID, { auto_finalize: true }, { canFinalize: true });
    expect(mockUpdate).toHaveBeenCalled();
  });

  it('assertMayAutoFinalize throws a 403 only when the caller may not finalize', () => {
    expect(() => svc.assertMayAutoFinalize(false)).toThrow();
    expect(() => svc.assertMayAutoFinalize(true)).not.toThrow();
  });
});
