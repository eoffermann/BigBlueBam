import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The voice agent posts offline transcription results to
// POST /v1/internal/transcription-callback. The route takes the shared
// internal service secret in X-Internal-Secret, which the voice agent now
// sends (apps/voice-agent/src/callback_auth.py, only to
// BANTER_API_INTERNAL_URL). With the secret the segments are stored;
// without it, or with a wrong one, the call is refused and nothing is
// written.

const SECRET = 'v'.repeat(64);
const CALL = '00000000-0000-4000-8000-0000000000b1';
const STARTER = '00000000-0000-4000-8000-0000000000b2';

const h = vi.hoisted(() => ({
  writeTranscriptSegment: vi.fn(async () => undefined),
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    INTERNAL_SERVICE_SECRET: 'v'.repeat(64),
  },
}));
vi.mock('../src/db/index.js', () => {
  const chain: any = {};
  for (const k of ['from', 'where']) chain[k] = vi.fn(() => chain);
  chain.limit = vi.fn(async () => [{ started_by: '00000000-0000-4000-8000-0000000000b2' }]);
  return { db: { select: vi.fn(() => chain) }, connection: { end: vi.fn() } };
});
vi.mock('../src/services/activity-feed.js', () => ({ postActivityFeedMessage: vi.fn() }));
vi.mock('../src/services/transcription.js', () => ({ writeTranscriptSegment: h.writeTranscriptSegment }));
vi.mock('../src/services/internal-dm.js', () => ({
  InternalDmError: class extends Error {},
  sendInternalDm: vi.fn(),
}));

import internalRoutes from '../src/routes/internal.routes.js';

const payload = {
  call_id: CALL,
  status: 'completed',
  segments: [
    { text: 'Rescue boat sighted', start: 0, end: 1.5, confidence: 0.9 },
    { text: 'Light the signal fire', start: 1.5, end: 3 },
  ],
};

describe('transcription callback takes the internal secret the voice agent sends', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(internalRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => h.writeTranscriptSegment.mockClear());

  it('stores the segments when X-Internal-Secret matches', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/internal/transcription-callback',
      headers: { 'x-internal-secret': SECRET },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(h.writeTranscriptSegment).toHaveBeenCalledTimes(2);
    expect(h.writeTranscriptSegment.mock.calls[0]![0]).toMatchObject({ call_id: CALL, speaker_id: STARTER });
  });

  it('refuses the callback without the secret', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/internal/transcription-callback', payload });
    expect(res.statusCode).toBe(401);
    expect(h.writeTranscriptSegment).not.toHaveBeenCalled();
  });

  it('refuses the callback with a wrong secret', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/internal/transcription-callback',
      headers: { 'x-internal-secret': 'w'.repeat(64) },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(h.writeTranscriptSegment).not.toHaveBeenCalled();
  });
});
