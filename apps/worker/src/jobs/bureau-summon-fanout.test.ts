import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type Redis from 'ioredis';
import type { Logger } from 'pino';

// The offloaded summon fan-out (rooms larger than bureau-api's inline
// limit) reads target_url back from bureau_summons and sends it to every
// recipient. Recipients navigate there, so the job relays only a
// same-origin suite page path and sends nothing for any other target,
// including rows written before that rule existed.

const SUMMON_ID = 'summon-1';
const ORG_ID = '00000000-0000-4000-8000-0000000000b2';
const SUMMONER_ID = '22222222-2222-4222-8222-222222222222';
const RECIPIENT_ID = '33333333-3333-4333-8333-333333333333';

const executeMock = vi.fn(async (_q: unknown): Promise<unknown[]> => []);
vi.mock('../utils/db.js', () => ({
  getDb: () => ({ execute: executeMock }),
}));
vi.mock('../utils/bolt-events.js', () => ({
  publishBoltEvent: vi.fn(async () => {}),
}));

const { processBureauSummonFanoutJob } = await import('./bureau-summon-fanout.js');

function fakeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    level: 'info',
  } as unknown as Logger;
}

function fakeJob(): Job {
  return {
    id: 'fanout-test',
    data: { summonId: SUMMON_ID, orgId: ORG_ID, summonerId: SUMMONER_ID },
  } as unknown as Job;
}

function summonRow(targetUrl: string): Record<string, unknown> {
  return {
    id: SUMMON_ID,
    org_id: ORG_ID,
    summoner_id: SUMMONER_ID,
    summoner_name: 'Skipper',
    from_room_id: null,
    target_url: targetUrl,
    target_app: 'beacon',
    target_label: 'Rescue Sighting Report',
    livekit_room_hint: null,
    recipients: [{ userId: RECIPIENT_ID, outcome: 'pending' }],
  };
}

async function runWithTarget(targetUrl: string) {
  executeMock.mockReset();
  // First query loads the summon row; any later query (the auto-follow
  // setting) finds nothing.
  executeMock.mockImplementationOnce(async () => [summonRow(targetUrl)]);
  executeMock.mockImplementation(async () => []);
  const publish = vi.fn(async (_channel: string, _message: string) => 1);
  await processBureauSummonFanoutJob(
    fakeJob() as never,
    { publish } as unknown as Redis,
    fakeLogger(),
  );
  return publish.mock.calls.map(
    ([channel, message]) =>
      [channel, JSON.parse(message)] as [
        string,
        { type: string; data: Record<string, unknown> },
      ],
  );
}

describe('processBureauSummonFanoutJob relays only suite pages', () => {
  for (const target of ['javascript:void(0)', '//elsewhere.example/beacon/x', '/files/a.html']) {
    it(`sends nothing for the target ${JSON.stringify(target)}`, async () => {
      expect(await runWithTarget(target)).toEqual([]);
    });
  }

  it('relays an absolute suite URL to the recipient as its path', async () => {
    const sent = await runWithTarget('https://suite.example/beacon/entries/e1?x=1#top');
    const incoming = sent.filter(([, f]) => f.type === 'summon_incoming');
    expect(incoming).toHaveLength(1);
    expect(incoming[0]?.[0]).toBe(`user:${RECIPIENT_ID}`);
    expect(incoming[0]?.[1].data.targetUrl).toBe('/beacon/entries/e1?x=1#top');
  });
});
