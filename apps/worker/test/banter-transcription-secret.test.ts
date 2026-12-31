import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import {
  processBanterTranscriptionJob,
  type BanterTranscriptionJobData,
} from '../src/jobs/banter-transcription.job.js';

// The voice agent's POST /transcribe takes the shared internal secret in
// X-Internal-Secret (apps/voice-agent/src/internal_auth.py). The worker's
// banter-transcription job is its caller, so it must send it; with no
// secret configured the job fails without calling the voice agent.

const SECRET = 't'.repeat(64);

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function job(): Job<BanterTranscriptionJobData> {
  return {
    id: 'transcription-1',
    name: 'transcribe',
    data: {
      call_id: '00000000-0000-4000-8000-0000000000c1',
      recording_url: 'http://minio:9000/bigbluebam-uploads/recordings/rescue-sighting.ogg',
      org_id: '00000000-0000-4000-8000-0000000000c2',
    },
  } as unknown as Job<BanterTranscriptionJobData>;
}

const saved = {
  secret: process.env.INTERNAL_SERVICE_SECRET,
  voice: process.env.VOICE_AGENT_URL,
  banter: process.env.BANTER_API_INTERNAL_URL,
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

describe('banter-transcription job sends the internal secret to the voice agent', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.VOICE_AGENT_URL = 'http://voice-agent:4003';
    process.env.BANTER_API_INTERNAL_URL = 'http://banter-api:4002';
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'queued' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restore('INTERNAL_SERVICE_SECRET', saved.secret);
    restore('VOICE_AGENT_URL', saved.voice);
    restore('BANTER_API_INTERNAL_URL', saved.banter);
  });

  it('posts to /transcribe with X-Internal-Secret', async () => {
    process.env.INTERNAL_SERVICE_SECRET = SECRET;
    await processBanterTranscriptionJob(job(), logger);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://voice-agent:4003/transcribe');
    const headers = new Headers(init.headers);
    expect(headers.get('x-internal-secret')).toBe(SECRET);
    expect(JSON.parse(String(init.body))).toMatchObject({
      recording_url: 'http://minio:9000/bigbluebam-uploads/recordings/rescue-sighting.ogg',
      callback_url: 'http://banter-api:4002/v1/internal/transcription-callback',
    });
  });

  it('fails without calling the voice agent when no secret is configured', async () => {
    restore('INTERNAL_SERVICE_SECRET', undefined);
    await expect(processBanterTranscriptionJob(job(), logger)).rejects.toThrow(/INTERNAL_SERVICE_SECRET/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails the job when the voice agent refuses the request', async () => {
    process.env.INTERNAL_SERVICE_SECRET = SECRET;
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"code":"UNAUTHORIZED"}}', { status: 401 }));
    await expect(processBanterTranscriptionJob(job(), logger)).rejects.toThrow(/401/);
  });
});
