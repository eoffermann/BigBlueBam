// The guest media reader only serves a Bin asset of the review link's org:
// the bin_assets lookup is scoped to that org, so a review that references
// another org's Bin file serves nothing.

import { describe, it, expect, vi } from 'vitest';

const { seen, ORG_LINK, ORG_OTHER, BIN } = vi.hoisted(() => ({
  seen: [] as unknown[][],
  ORG_LINK: '11111111-1111-4111-8111-111111111111',
  ORG_OTHER: '22222222-2222-4222-8222-222222222222',
  BIN: '33333333-3333-4333-8333-333333333333',
}));

vi.mock('../../src/env.js', () => ({
  env: { S3_ENDPOINT: 'http://x', S3_REGION: 'r', S3_BUCKET: 'b', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 's' },
}));
vi.mock('@bigbluebam/storage', () => ({
  createBootstrapDriver: () => ({
    stat: vi.fn(async () => ({ size: 3 })),
    getStream: vi.fn(async () => ({ stream: null, contentType: 'video/mp4', size: 3 })),
  }),
}));
vi.mock('../../src/db/index.js', () => {
  const params = (q: unknown) =>
    ((q as { queryChunks?: unknown[] }).queryChunks ?? []).filter((c) => typeof c === 'string');
  const db = {
    execute: vi.fn(async (q: unknown) => {
      const p = params(q);
      seen.push(p);
      // The Bin file lives in ORG_OTHER.
      return p.includes(ORG_OTHER)
        ? [{ object_key: 'k', content_type: 'video/mp4', scan_status: 'clean', scan_override_at: null }]
        : [];
    }),
  };
  return { db, readDb: db };
});

import { streamBinMedia, statBinMedia } from '../../src/lib/bin-media.js';

describe('Bay guest media is scoped to the link org', () => {
  it("serves nothing when the Bin file is outside the link's org", async () => {
    expect(await streamBinMedia(BIN, ORG_LINK, 'original')).toBeNull();
    expect(await statBinMedia(BIN, ORG_LINK, 'original')).toBeNull();
    for (const p of seen) expect(p).toContain(ORG_LINK);
  });

  it('serves a Bin file of the same org', async () => {
    const r = await streamBinMedia(BIN, ORG_OTHER, 'original');
    expect(r?.contentType).toBe('video/mp4');
  });
});
