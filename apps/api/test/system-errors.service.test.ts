import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// #487: the api's one system_errors writer (writeSystemError) clips every text column and applies
// the caller's onInsertError policy; the error-handler hook and both internal routes go through it.
// The database is mocked: `values` records each inserted row.

const SECRET = 'system-errors-test-secret-0123456789abcdef';

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    SESSION_SECRET: 'a'.repeat(32),
    INTERNAL_SERVICE_SECRET: SECRET,
  },
}));

const { values, insert } = vi.hoisted(() => {
  const values = vi.fn().mockResolvedValue(undefined);
  return { values, insert: vi.fn(() => ({ values })) };
});
vi.mock('../src/db/index.js', () => ({ db: { insert } }));

const USER = '44444444-4444-4444-8444-444444444444';
const ORG = '11111111-1111-4111-8111-111111111111';
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: { user?: unknown }) => {
    request.user = { id: USER, active_org_id: ORG };
  },
}));

const { writeSystemError, recordSystemError, clipSystemErrorRow, SYSTEM_ERROR_LIMITS } = await import(
  '../src/services/system-errors.service.js'
);
const { systemErrors } = await import('../src/db/schema/system-errors.js');
const { default: routes } = await import('../src/routes/internal-system-errors.routes.js');

const long = (n: number, ch = 'x') => ch.repeat(n + 25);

function lastRow() {
  expect(values).toHaveBeenCalled();
  return values.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  values.mockResolvedValue(undefined);
});

describe('clipSystemErrorRow', () => {
  it('clips every text column to its width', () => {
    const row = clipSystemErrorRow({
      service: long(SYSTEM_ERROR_LIMITS.service, 's'),
      request_id: long(SYSTEM_ERROR_LIMITS.request_id, 'r'),
      method: long(SYSTEM_ERROR_LIMITS.method, 'm'),
      route: long(SYSTEM_ERROR_LIMITS.route, 'p'),
      error_code: long(SYSTEM_ERROR_LIMITS.error_code, 'e'),
      message: long(SYSTEM_ERROR_LIMITS.message, 'g'),
      stack: long(SYSTEM_ERROR_LIMITS.stack, 't'),
    });
    expect(row.service).toBe('s'.repeat(SYSTEM_ERROR_LIMITS.service));
    expect(row.request_id).toBe('r'.repeat(SYSTEM_ERROR_LIMITS.request_id));
    expect(row.method).toBe('m'.repeat(SYSTEM_ERROR_LIMITS.method));
    expect(row.route).toBe('p'.repeat(SYSTEM_ERROR_LIMITS.route));
    expect(row.error_code).toBe('e'.repeat(SYSTEM_ERROR_LIMITS.error_code));
    expect(row.message).toBe('g'.repeat(SYSTEM_ERROR_LIMITS.message));
    expect(row.stack).toBe('t'.repeat(SYSTEM_ERROR_LIMITS.stack));
  });

  it('matches the Drizzle varchar widths of migration 0181', () => {
    const cols = systemErrors as unknown as Record<string, { length?: number }>;
    for (const col of ['service', 'request_id', 'method', 'route', 'error_code'] as const) {
      expect(SYSTEM_ERROR_LIMITS[col], col).toBe(cols[col]?.length);
    }
  });

  it('leaves short values alone and fills the defaults', () => {
    const row = clipSystemErrorRow({ service: 'api', message: '' });
    expect(row).toEqual({
      service: 'api',
      request_id: null,
      user_id: null,
      org_id: null,
      method: null,
      route: null,
      status_code: null,
      error_code: null,
      message: '(no message)',
      stack: null,
      payload: {},
    });
  });
});

describe('writeSystemError', () => {
  it('inserts the clipped row into system_errors', async () => {
    await writeSystemError({ service: 'api', message: 'boom', route: long(255) }, { policy: 'swallow' });
    expect(insert).toHaveBeenCalledWith(systemErrors);
    expect((lastRow().route as string).length).toBe(255);
  });

  it("policy 'swallow': an insert failure neither throws nor logs", async () => {
    values.mockRejectedValueOnce(new Error('db down'));
    await expect(writeSystemError({ service: 'api', message: 'boom' }, { policy: 'swallow' })).resolves.toBeUndefined();
  });

  it("policy 'log': an insert failure writes one warn line with the caller's message", async () => {
    const dbErr = new Error('db down');
    values.mockRejectedValueOnce(dbErr);
    const log = { warn: vi.fn() };
    await expect(
      writeSystemError({ service: 'api', message: 'boom' }, { policy: 'log', log, message: 'x: insert failed' }),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith({ err: dbErr }, 'x: insert failed');
  });

  it("policy 'log': a successful insert logs nothing, and a throwing logger does not escape", async () => {
    const log = { warn: vi.fn() };
    await writeSystemError({ service: 'api', message: 'ok' }, { policy: 'log', log, message: 'm' });
    expect(log.warn).not.toHaveBeenCalled();

    values.mockRejectedValueOnce(new Error('db down'));
    const bad = {
      warn: () => {
        throw new Error('logger broke');
      },
    };
    await expect(
      writeSystemError({ service: 'api', message: 'boom' }, { policy: 'log', log: bad, message: 'm' }),
    ).resolves.toBeUndefined();
  });
});

describe('recordSystemError (error-handler hook)', () => {
  const ctx = {
    request_id: long(80, 'r'),
    internal_error_id: 'ie-1',
    service: long(40, 's'),
    method: 'GET',
    route: long(255, 'p'),
    status_code: 500,
    user_id: USER,
    org_id: ORG,
  };

  it('clips every column, stringifies a numeric code and records the error name', async () => {
    const err = Object.assign(new Error(long(4000, 'g')), { code: 12345 });
    err.stack = long(16000, 't');
    await recordSystemError(err, ctx);
    const row = lastRow();
    expect(row.service).toHaveLength(40);
    expect(row.request_id).toHaveLength(80);
    expect(row.route).toHaveLength(255);
    expect(row.message).toHaveLength(4000);
    expect(row.stack).toHaveLength(16000);
    expect(row.error_code).toBe('12345');
    expect(row.payload).toEqual({ internal_error_id: 'ie-1', name: 'Error' });
  });

  it('clips a long error code instead of failing the insert', async () => {
    const err = Object.assign(new Error('x'), { code: long(80, 'E') });
    await recordSystemError(err, ctx);
    expect(lastRow().error_code).toBe('E'.repeat(80));
  });

  it('swallows an insert failure', async () => {
    values.mockRejectedValueOnce(new Error('db down'));
    await expect(recordSystemError(new Error('x'), ctx)).resolves.toBeUndefined();
  });
});

describe('internal system-errors routes', () => {
  let app: FastifyInstance;
  let warn: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    warn = vi.fn();
    app.addHook('onRequest', async (request) => {
      request.log = { ...request.log, warn } as unknown as typeof request.log;
    });
    await app.register(routes, { prefix: '/internal' });
    await app.ready();
  });

  const headers = { 'x-internal-service-secret': SECRET };
  const body = {
    service: 'bond-api',
    request_id: 'req-1',
    user_id: USER,
    org_id: ORG,
    method: 'POST',
    route: '/deals',
    status_code: 500,
    error_code: 'BOOM',
    message: 'it broke',
    stack: 'at x',
    payload: { a: 1 },
  };

  it('/record writes the row through the shared writer and returns 204', async () => {
    const res = await app.inject({ method: 'POST', url: '/internal/system-errors/record', headers, payload: body });
    expect(res.statusCode).toBe(204);
    expect(insert).toHaveBeenCalledWith(systemErrors);
    expect(lastRow()).toEqual(body);
    expect(warn).not.toHaveBeenCalled();
  });

  it('/record still refuses a caller without the internal secret', async () => {
    const res = await app.inject({ method: 'POST', url: '/internal/system-errors/record', payload: body });
    expect(res.statusCode).toBe(401);
    expect(values).not.toHaveBeenCalled();
  });

  it('/record logs the same warn line and returns 204 when the insert fails', async () => {
    const dbErr = new Error('db down');
    values.mockRejectedValueOnce(dbErr);
    const res = await app.inject({ method: 'POST', url: '/internal/system-errors/record', headers, payload: body });
    expect(res.statusCode).toBe(204);
    expect(warn).toHaveBeenCalledWith({ err: dbErr }, 'system-errors/record: insert failed');
  });

  it('/record returns 204 with the invalid-payload warn line and no insert', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/system-errors/record',
      headers,
      payload: { service: '' },
    });
    expect(res.statusCode).toBe(204);
    expect(values).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[1]).toBe('system-errors/record: invalid payload');
  });

  it('/record-browser prefixes the service, clips it, and takes user and org from the session', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/system-errors/record-browser',
      payload: {
        service: 'b'.repeat(30),
        message: 'red label',
        user_id: '99999999-9999-4999-8999-999999999999',
      },
    });
    expect(res.statusCode).toBe(204);
    const row = lastRow();
    expect(row.service).toBe(`frontend/${'b'.repeat(30)}`.slice(0, 40));
    expect(row.service).toHaveLength(39);
    expect(row.user_id).toBe(USER);
    expect(row.org_id).toBe(ORG);
    expect(row.message).toBe('red label');
  });

  it('/record-browser logs the same warn line and returns 204 when the insert fails', async () => {
    const dbErr = new Error('db down');
    values.mockRejectedValueOnce(dbErr);
    const res = await app.inject({
      method: 'POST',
      url: '/internal/system-errors/record-browser',
      payload: { service: 'b3', message: 'x' },
    });
    expect(res.statusCode).toBe(204);
    expect(warn).toHaveBeenCalledWith({ err: dbErr }, 'system-errors/record-browser: insert failed');
  });
});
