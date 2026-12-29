import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Server halves of the web Banter fixes: message lists return real reactions,
// has_link_preview is set when a message has a URL, and channel browse
// honours ?search=.

const { selectResult } = vi.hoisted(() => ({ selectResult: { current: [] as unknown[] } }));

function chain() {
  const c = Object.assign(Promise.resolve(selectResult.current), {
    from: () => c,
    where: () => c,
    orderBy: () => c,
    limit: async () => selectResult.current,
  });
  return c;
}
vi.mock('../src/db/index.js', () => ({
  db: { select: () => chain() },
  connection: { end: vi.fn() },
}));

import { loadReactionSummaries } from '../src/lib/message-reactions.js';
import { containsUrl, shouldShowLinkPreview } from '../src/lib/link-preview-flag.js';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
const read = (p: string) => readFileSync(join(srcDir, p), 'utf8');

beforeEach(() => {
  selectResult.current = [];
});

describe('reactions in message lists', () => {
  it('groups a page of reactions by message and emoji, with counts, users and me', async () => {
    selectResult.current = [
      { message_id: 'm1', user_id: 'u1', emoji: '👍' },
      { message_id: 'm1', user_id: 'me', emoji: '👍' },
      { message_id: 'm1', user_id: 'u2', emoji: '🎉' },
      { message_id: 'm2', user_id: 'u3', emoji: '👍' },
    ];
    const map = await loadReactionSummaries(['m1', 'm2'], 'me');
    expect(map.get('m1')).toEqual([
      { emoji: '👍', count: 2, users: ['u1', 'me'], me: true },
      { emoji: '🎉', count: 1, users: ['u2'], me: false },
    ]);
    expect(map.get('m2')).toEqual([{ emoji: '👍', count: 1, users: ['u3'], me: false }]);
  });

  it('does not query for an empty page', async () => {
    expect((await loadReactionSummaries([], 'me')).size).toBe(0);
  });

  it.each(['routes/message.routes.ts', 'routes/thread.routes.ts'])(
    '%s no longer hard-codes reactions: []',
    (file) => {
      const src = read(file);
      // A property line, not a comment mentioning the old behaviour.
      expect(src).not.toMatch(/^\s*reactions:\s*\[\],?\s*$/m);
      expect(src).toContain('loadReactionSummaries(');
    },
  );
});

describe('link preview flag', () => {
  it('detects http(s) URLs only', () => {
    expect(containsUrl('see https://example.com/a')).toBe(true);
    expect(containsUrl('<a href="http://x.test">x</a>')).toBe(true);
    expect(containsUrl('no links here, just example.com')).toBe(false);
  });

  it("follows the org's enable_link_previews (default on)", async () => {
    selectResult.current = [];
    expect(await shouldShowLinkPreview('o1', 'https://example.com')).toBe(true);
    selectResult.current = [{ enabled: false }];
    expect(await shouldShowLinkPreview('o1', 'https://example.com')).toBe(false);
    selectResult.current = [{ enabled: true }];
    expect(await shouldShowLinkPreview('o1', 'plain text')).toBe(false);
  });

  it('message create, edit and thread reply all set has_link_preview', () => {
    expect(read('routes/message.routes.ts').match(/has_link_preview: await shouldShowLinkPreview/g)?.length).toBe(2);
    expect(read('routes/thread.routes.ts')).toContain('has_link_preview: await shouldShowLinkPreview');
  });
});

describe('channel browse search', () => {
  it('filters by name, display name or topic when ?search= is given', () => {
    const src = read('routes/channel.routes.ts');
    const start = src.indexOf("'/v1/channels/browse'");
    const block = src.slice(start, start + 1800);
    expect(block).toContain('ilike(banterChannels.name, pattern)');
    expect(block).toContain('ilike(banterChannels.display_name, pattern)');
    expect(block).toContain('ilike(banterChannels.topic, pattern)');
  });
});
