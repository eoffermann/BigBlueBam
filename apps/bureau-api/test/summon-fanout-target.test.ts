// fanOutSummon relays summon_incoming to each recipient, whose browser then
// navigates to the target. It is also reached from grantAccessAndSummon with
// a target read back from the stored row, so it applies the same-origin
// suite path rule itself: a suite page is relayed as its path, anything else
// is not relayed at all.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/env.js', () => ({
  env: { NODE_ENV: 'test', REDIS_URL: 'redis://localhost:6379' },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where']) chain[m] = () => chain;
  chain.limit = async () => [];
  return { db: chain, connection: { end: vi.fn() } };
});

vi.mock('../src/services/cross-app-access.service.js', () => ({ resolveAccess: vi.fn() }));
vi.mock('../src/lib/bureau-events.js', () => ({
  emitSummonIssued: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/services/presence-publisher.service.js', () => ({
  publishUserTarget: vi.fn().mockResolvedValue(undefined),
}));

import { fanOutSummon } from '../src/services/summon.service.js';

const publish = vi.fn(async () => 1);
const redis = { publish } as never;

function baseArgs(targetUrl: string) {
  return {
    redis,
    summonId: 'summon-1',
    orgId: 'org-1',
    summonerId: 'skipper',
    summonerName: 'Skipper',
    targetUrl,
    targetApp: 'board' as const,
    recipients: [{ userId: 'gilligan', name: 'Gilligan', outcome: 'pending' as const }],
  };
}

beforeEach(() => {
  publish.mockClear();
});

describe('fanOutSummon target', () => {
  it('relays a suite page to the recipient as its path', async () => {
    await fanOutSummon(baseArgs('https://suite.example/board/b1?x=1') as never);
    expect(publish).toHaveBeenCalledTimes(1);
    const [channel, payload] = publish.mock.calls[0] as unknown as [string, string];
    expect(channel).toBe('user:gilligan');
    expect(JSON.parse(payload).data.targetUrl).toBe('/board/b1?x=1');
  });

  it('relays nothing when the target is not a suite page', async () => {
    await fanOutSummon(baseArgs('javascript:void(0)') as never);
    expect(publish).not.toHaveBeenCalled();
  });

  it('relays nothing when the target is a same-origin path outside the apps', async () => {
    await fanOutSummon(baseArgs('/files/org/a.html') as never);
    expect(publish).not.toHaveBeenCalled();
  });
});
