/**
 * An automation's actions run with the rights of the person who last wrote
 * its trigger, conditions or actions (bolt_automations.actions_updated_by).
 * These tests check which writes record that person and which leave it
 * alone: renaming, enabling and disabling must not change who the actions
 * run as.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSelect = vi.fn();
const mockInsert = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockExecute = vi.fn();
const mockTransaction = vi.fn();

vi.mock('../src/db/index.js', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: mockDelete,
    transaction: mockTransaction,
    execute: mockExecute,
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4006,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    MCP_INTERNAL_URL: 'http://mcp-server:3001',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
  },
}));

function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  obj.limit = vi.fn().mockResolvedValue(result);
  obj.returning = vi.fn().mockResolvedValue(result);
  obj.from = vi.fn().mockReturnValue(obj);
  obj.where = vi.fn().mockReturnValue(obj);
  obj.orderBy = vi.fn().mockReturnValue(obj);
  obj.set = vi.fn().mockReturnValue(obj);
  obj.values = vi.fn().mockReturnValue(obj);
  obj.innerJoin = vi.fn().mockReturnValue(obj);
  obj.leftJoin = vi.fn().mockReturnValue(obj);
  return obj;
}

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const OWNER = '00000000-0000-0000-0000-000000000003';
const ADMIN = '00000000-0000-0000-0000-000000000004';
const SUPERUSER = '00000000-0000-0000-0000-000000000005';
const AUTOMATION_ID = '00000000-0000-0000-0000-000000000050';
const VERSION_ID = '00000000-0000-0000-0000-000000000080';

function automationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: AUTOMATION_ID,
    org_id: ORG_ID,
    project_id: null,
    name: 'Notify on new task',
    description: null,
    enabled: false,
    trigger_source: 'bam',
    trigger_event: 'task.created',
    trigger_filter: null,
    cron_expression: null,
    cron_timezone: 'UTC',
    max_executions_per_hour: 100,
    cooldown_seconds: 0,
    max_chain_depth: 5,
    template_strict: false,
    notify_owner_on_failure: false,
    graph: null,
    graph_mode: null,
    data_version: 1,
    last_executed_at: null,
    created_by: OWNER,
    updated_by: ADMIN,
    actions_updated_by: ADMIN,
    created_at: new Date('2026-04-01'),
    updated_at: new Date('2026-04-01'),
    ...overrides,
  };
}

/** Wire db.transaction and return the tx.update().set() spy. */
function setupTransactionCapturingSet() {
  const set = vi.fn();
  const tx = {
    insert: vi.fn(() => chainable([{}])),
    delete: vi.fn(() => chainable([])),
    select: vi.fn(() => chainable([])),
    update: vi.fn(() => {
      const c = chainable([automationRow()]);
      c.set = vi.fn((values: unknown) => {
        set(values);
        return c;
      });
      return c;
    }),
  };
  mockTransaction.mockImplementation(async (fn: Function) => fn(tx));
  return { set, tx };
}

/** Capture db.update().set() calls made outside a transaction. */
function captureDbUpdateSet() {
  const set = vi.fn();
  mockUpdate.mockImplementation(() => {
    const c = chainable([automationRow()]);
    c.set = vi.fn((values: unknown) => {
      set(values);
      return c;
    });
    return c;
  });
  return set;
}

let svc: typeof import('../src/services/automation.service.js');

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  mockInsert.mockImplementation(() => chainable([{ id: 'version-row' }]));
  svc = await import('../src/services/automation.service.js');
});

describe('who an automation runs as', () => {
  it('records the creator as the author of a new automation', async () => {
    const insertedValues: unknown[] = [];
    const tx = {
      insert: vi.fn(() => {
        const c = chainable([automationRow({ updated_by: OWNER, actions_updated_by: OWNER })]);
        c.values = vi.fn((v: unknown) => {
          insertedValues.push(v);
          return c;
        });
        return c;
      }),
    };
    mockTransaction.mockImplementation(async (fn: Function) => fn(tx));

    await svc.createAutomation(
      {
        name: 'Notify on new task',
        trigger_source: 'bam',
        trigger_event: 'task.created',
        actions: [{ sort_order: 0, mcp_tool: 'banter_post_message' }],
      },
      OWNER,
      ORG_ID,
    );

    expect(insertedValues[0]).toMatchObject({ created_by: OWNER, actions_updated_by: OWNER });
  });

  it('makes the person who saves new actions the author', async () => {
    mockSelect.mockReturnValue(chainable([automationRow({ actions_updated_by: OWNER })]));
    const { set } = setupTransactionCapturingSet();

    await svc.updateAutomation(
      AUTOMATION_ID,
      { actions: [{ sort_order: 0, mcp_tool: 'create_task' }] },
      ADMIN,
      ORG_ID,
    );

    expect(set).toHaveBeenCalledWith(expect.objectContaining({ actions_updated_by: ADMIN }));
  });

  it('makes the person who changes only the trigger or conditions the author', async () => {
    mockSelect.mockReturnValue(chainable([automationRow({ actions_updated_by: OWNER })]));
    const { set } = setupTransactionCapturingSet();

    await svc.updateAutomation(
      AUTOMATION_ID,
      { trigger_event: 'task.updated' },
      ADMIN,
      ORG_ID,
    );
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ actions_updated_by: ADMIN }));

    await svc.updateAutomation(
      AUTOMATION_ID,
      { conditions: [{ sort_order: 0, field: 'task.priority', operator: 'equals', value: 'high' }] },
      ADMIN,
      ORG_ID,
    );
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ actions_updated_by: ADMIN }));
  });

  it('keeps the author when a save changes only the name, description, limits or enabled flag', async () => {
    mockSelect.mockReturnValue(chainable([automationRow()]));
    const { set } = setupTransactionCapturingSet();

    await svc.updateAutomation(
      AUTOMATION_ID,
      {
        name: 'Renamed',
        description: 'New words',
        enabled: true,
        max_executions_per_hour: 10,
        cooldown_seconds: 60,
      },
      SUPERUSER,
      ORG_ID,
    );

    const values = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(values).not.toHaveProperty('actions_updated_by');
    expect(values.updated_by).toBe(SUPERUSER);
  });

  it('keeps the author when someone else enables the automation after an admin edited it', async () => {
    // An admin wrote the actions of an automation a SuperUser created. The
    // SuperUser then turns it on. The actions still run as the admin.
    mockSelect.mockReturnValue(chainable([automationRow({ enabled: false })]));
    const set = captureDbUpdateSet();

    await svc.enableAutomation(AUTOMATION_ID, SUPERUSER, ORG_ID);

    const values = set.mock.calls[0]![0] as Record<string, unknown>;
    expect(values).not.toHaveProperty('actions_updated_by');
    expect(values.enabled).toBe(true);
  });

  it('keeps the author when someone else disables, renames or redescribes the automation', async () => {
    mockSelect.mockReturnValue(chainable([automationRow({ enabled: true })]));
    let set = captureDbUpdateSet();
    await svc.disableAutomation(AUTOMATION_ID, SUPERUSER, ORG_ID);
    expect(set.mock.calls[0]![0]).not.toHaveProperty('actions_updated_by');

    set = captureDbUpdateSet();
    await svc.patchAutomation(
      AUTOMATION_ID,
      { name: 'Renamed', description: 'x', enabled: false },
      SUPERUSER,
      ORG_ID,
    );
    expect(set.mock.calls[0]![0]).not.toHaveProperty('actions_updated_by');
  });

  it('makes the person who restores a version the author', async () => {
    mockSelect.mockReturnValue(
      chainable([
        {
          ...automationRow(),
          id: VERSION_ID,
          automation_id: AUTOMATION_ID,
          version: 3,
          snapshot: { name: 'Old', trigger_source: 'bam', trigger_event: 'task.created' },
        },
      ]),
    );
    const set = captureDbUpdateSet();

    await svc.restoreAutomationVersion(AUTOMATION_ID, VERSION_ID, ADMIN, ORG_ID);

    expect(set).toHaveBeenCalledWith(expect.objectContaining({ actions_updated_by: ADMIN }));
  });

  it('lists exactly the fields that decide what an automation does', () => {
    expect([...svc.DEFINITION_FIELDS].sort()).toEqual(
      [
        'actions',
        'conditions',
        'cron_expression',
        'cron_timezone',
        'project_id',
        'trigger_event',
        'trigger_filter',
        'trigger_source',
      ].sort(),
    );
    expect(svc.changesDefinition({ name: 'x', enabled: true })).toBe(false);
    expect(svc.changesDefinition({ project_id: null })).toBe(true);
  });
});
