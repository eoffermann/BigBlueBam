/**
 * createErrorHandler: a value Postgres refuses as malformed (SQLSTATE 22P02,
 * e.g. a non-uuid path param reaching a uuid column) is a 400, not a 500, on
 * every service that uses the shared handler. Other database errors stay 500.
 */
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { createErrorHandler, isInvalidTextRepresentation } from '../src/index.js';

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'PostgresError', code, severity: 'ERROR' });
}

async function appThrowing(err: unknown) {
  const app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ serviceName: 'test' }));
  app.get('/boom/:id', async () => {
    throw err;
  });
  await app.ready();
  return app;
}

describe('isInvalidTextRepresentation', () => {
  it('matches a bare postgres-js 22P02 error', () => {
    expect(isInvalidTextRepresentation(pgError('22P02', 'invalid input syntax for type uuid: "x"'))).toBe(true);
  });

  it('matches 22P02 wrapped in cause (Drizzle query errors)', () => {
    const wrapped = new Error('Failed query: delete from ...', {
      cause: pgError('22P02', 'invalid input syntax for type uuid: "x"'),
    });
    expect(isInvalidTextRepresentation(wrapped)).toBe(true);
  });

  it('does not match other SQLSTATEs or plain errors', () => {
    expect(isInvalidTextRepresentation(pgError('23505', 'duplicate key'))).toBe(false);
    expect(isInvalidTextRepresentation(new Error('nope'))).toBe(false);
    expect(isInvalidTextRepresentation(null)).toBe(false);
  });
});

describe('createErrorHandler and 22P02', () => {
  it('answers 400 VALIDATION_ERROR for a malformed value', async () => {
    const app = await appThrowing(
      new Error('Failed query', { cause: pgError('22P02', 'invalid input syntax for type uuid: "not-a-uuid"') }),
    );
    const res = await app.inject({ method: 'GET', url: '/boom/not-a-uuid' });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    // The database message (which echoes the input) is not passed through.
    expect(JSON.stringify(body)).not.toContain('invalid input syntax');
    await app.close();
  });

  it('keeps other database errors at 500', async () => {
    const app = await appThrowing(pgError('42703', 'column "x" does not exist'));
    const res = await app.inject({ method: 'GET', url: '/boom/1' });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL_ERROR');
    await app.close();
  });
});
