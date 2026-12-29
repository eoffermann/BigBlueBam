/**
 * Web Banter fixes, asserted at the request level (stubbed fetch) so a wrong
 * URL, body or a missing call fails here: reactions, unread badges,
 * mark-read, private channel create, the pins panel query, and the
 * preference toggles the client now honours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useToggleReaction } from '../src/hooks/use-reactions';
import { applyUnreadSummary, useUnreadCounts } from '../src/hooks/use-unread';
import { newestTopLevelMessageId, useMarkChannelRead } from '../src/hooks/use-mark-read';
import { useCreateChannel } from '../src/hooks/use-channels';
import { usePinnedMessages } from '../src/hooks/use-messages';
import { isSendKey, resolveClientPreferences } from '../src/hooks/use-preferences';

let fetchMock: ReturnType<typeof vi.fn>;
let responseBody: unknown = { data: [] };

beforeEach(() => {
  responseBody = { data: [] };
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => responseBody }));
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

function requests() {
  return fetchMock.mock.calls.map((call) => {
    const [url, init] = call as [unknown, { method?: string; body?: string } | undefined];
    return {
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
  });
}

describe('reactions', () => {
  it('useToggleReaction → POST /banter/api/v1/messages/:id/reactions { emoji }', async () => {
    const { result } = renderHook(() => useToggleReaction(), { wrapper: makeWrapper() });
    result.current.mutate({ channelId: 'c1', messageId: 'm1', emoji: '👍' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const req = requests().at(-1);
    expect(req?.method).toBe('POST');
    expect(req?.url).toContain('/banter/api/v1/messages/m1/reactions');
    expect(req?.url).not.toContain('/channels/');
    expect(req?.body).toEqual({ emoji: '👍' });
  });
});

describe('unread badges', () => {
  it('useUnreadCounts → GET /banter/api/v1/me/unread (not /me/unreads)', async () => {
    responseBody = { data: { total_unread: 0, channels: [] } };
    renderHook(() => useUnreadCounts(), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const req = requests().at(-1);
    expect(req?.url).toMatch(/\/banter\/api\/v1\/me\/unread(\?|$)/);
  });

  it('applies listed counts and clears channels read elsewhere', () => {
    const set = vi.fn();
    const clear = vi.fn();
    applyUnreadSummary(
      { total_unread: 3, channels: [{ channel_id: 'a', unread_count: 3 }] },
      { a: { messages: 1, mentions: 0 }, b: { messages: 2, mentions: 0 } },
      set,
      clear,
    );
    expect(set).toHaveBeenCalledWith('a', 3, 0);
    expect(clear).toHaveBeenCalledWith('b');
    expect(clear).not.toHaveBeenCalledWith('a');
  });
});

describe('mark read', () => {
  const messages = [
    { id: 'old', created_at: '2026-12-28T10:00:00Z' },
    { id: 'newest', created_at: '2026-12-28T12:00:00Z' },
    { id: 'reply', created_at: '2026-12-28T13:00:00Z', thread_parent_id: 'old' },
  ];

  it('picks the newest top-level message, ignoring thread replies', () => {
    expect(newestTopLevelMessageId(messages)).toBe('newest');
    expect(newestTopLevelMessageId([])).toBeNull();
  });

  it('POSTs /channels/:id/mark-read with that message while the channel is open', async () => {
    renderHook(() => useMarkChannelRead('c1', messages), { wrapper: makeWrapper() });
    await waitFor(() =>
      expect(requests().some((r) => r.url.includes('/banter/api/v1/channels/c1/mark-read'))).toBe(true),
    );
    const req = requests().find((r) => r.url.includes('/mark-read'));
    expect(req?.method).toBe('POST');
    expect(req?.body).toEqual({ message_id: 'newest' });
  });
});

describe('channel create', () => {
  it('sends type: private (the server ignores is_private)', async () => {
    responseBody = { data: { id: 'c9' } };
    const { result } = renderHook(() => useCreateChannel(), { wrapper: makeWrapper() });
    result.current.mutate({ name: 'secret', is_private: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const req = requests().at(-1);
    expect(req?.body).toEqual({ name: 'secret', type: 'private' });
  });
});

describe('pins panel', () => {
  it('usePinnedMessages → GET /banter/api/v1/channels/:id/pins', async () => {
    renderHook(() => usePinnedMessages('c1'), { wrapper: makeWrapper() });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requests().at(-1)?.url).toContain('/banter/api/v1/channels/c1/pins');
  });
});

describe('preferences the client honours', () => {
  const key = (k: string, mods: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) => ({
    key: k,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...mods,
  });

  it('Enter sends by default; with enter_sends_message off, Ctrl/Cmd+Enter sends', () => {
    expect(isSendKey(key('Enter'), true)).toBe(true);
    expect(isSendKey(key('Enter', { shiftKey: true }), true)).toBe(false);
    expect(isSendKey(key('Enter'), false)).toBe(false);
    expect(isSendKey(key('Enter', { ctrlKey: true }), false)).toBe(true);
    expect(isSendKey(key('Enter', { metaKey: true }), false)).toBe(true);
    expect(isSendKey(key('a'), true)).toBe(false);
  });

  it('server values override defaults; junk keeps the default', () => {
    expect(
      resolveClientPreferences({ enter_sends_message: false, compact_mode: true, show_typing_indicators: 'no' }),
    ).toEqual({ enter_sends_message: false, show_typing_indicators: true, compact_mode: true });
    expect(resolveClientPreferences(undefined).enter_sends_message).toBe(true);
  });
});
