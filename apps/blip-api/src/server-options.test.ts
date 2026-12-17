import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { blipServerNetworkOptions, ingestRouteOptions } from './server-options.js';

/**
 * blip-api sits behind nginx. Before this change it had no trustProxy, so every
 * request's ip was the nginx container and the suite-wide per-IP limiter
 * (RATE_LIMIT_MAX per window, 100/min in production) was one shared bucket for
 * every client, ingest included. These tests build a server with blip-api's real
 * network options and the same global limiter registration as server.ts.
 */

const MAX = 3;

async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ ...blipServerNetworkOptions });
  await app.register(rateLimit, { max: MAX, timeWindow: 60_000 });
  app.post('/ingest/v1', ingestRouteOptions, async (_req, reply) => reply.status(202).send({ accepted: 1 }));
  app.get('/v1/apps', async (req) => ({ ip: req.ip }));
  await app.ready();
  return app;
}

describe('blip-api network options', () => {
  it('trusts the X-Forwarded-For set by nginx', async () => {
    const app = await buildServer();
    const res = await app.inject({
      method: 'GET',
      url: '/v1/apps',
      headers: { 'x-forwarded-for': '203.0.113.7' },
      remoteAddress: '10.0.0.2', // the nginx container
    });
    expect(res.json()).toEqual({ ip: '203.0.113.7' });
    await app.close();
  });

  it('keys the global limiter per client, not per proxy', async () => {
    const app = await buildServer();
    const statuses: number[] = [];
    for (let i = 0; i < MAX * 3; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/apps',
        headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
        remoteAddress: '10.0.0.2',
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.every((s) => s === 200)).toBe(true);
    await app.close();
  });

  it('still limits a single client on the REST surface', async () => {
    const app = await buildServer();
    const statuses: number[] = [];
    for (let i = 0; i < MAX + 1; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/apps',
        headers: { 'x-forwarded-for': '203.0.113.9' },
        remoteAddress: '10.0.0.2',
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.slice(0, MAX).every((s) => s === 200)).toBe(true);
    expect(statuses[MAX]).toBe(429);
    await app.close();
  });

  it('does not apply the global per-IP limiter to ingest (its own token buckets apply)', async () => {
    const app = await buildServer();
    const statuses: number[] = [];
    for (let i = 0; i < MAX * 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/ingest/v1',
        payload: { report_type: 'thermals' },
        remoteAddress: '10.0.0.2',
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.every((s) => s === 202)).toBe(true);
    await app.close();
  });
});
