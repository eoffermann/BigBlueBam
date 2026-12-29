/**
 * Web presence contract:
 *  - the tab sends a status-less presence.update heartbeat (never an
 *    automatic 'idle', which the server now treats as a chosen "Away");
 *  - presence.changed patches cached DM counterparts and member rows in place.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const { sent, handlers } = vi.hoisted(() => ({
  sent: [] as unknown[],
  handlers: new Map<string, (e: { type: string; payload: unknown }) => void>(),
}));
vi.mock('../src/lib/websocket', () => ({
  ws: {
    sendMessage: (m: unknown) => sent.push(m),
    on: (type: string, h: (e: { type: string; payload: unknown }) => void) => {
      handlers.set(type, h);
      return () => handlers.delete(type);
    },
  },
}));
vi.mock('../src/stores/auth.store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'me', active_org_id: 'o' } }),
}));

import { applyPresenceChange, usePresence, type PresenceView } from '../src/hooks/use-presence';

const view = (over: Partial<PresenceView> = {}): PresenceView => ({
  user_id: 'u2',
  status: 'dnd',
  custom_status_text: 'Focus',
  custom_status_emoji: null,
  in_call_channel_id: null,
  last_seen_at: '2026-12-28T12:00:00.000Z',
  ...over,
});

afterEach(() => {
  sent.length = 0;
  handlers.clear();
});

describe('usePresence', () => {
  it('sends a status-less heartbeat and never an automatic idle', () => {
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    vi.useFakeTimers();
    try {
      renderHook(() => usePresence(), { wrapper });
      expect(sent).toEqual([{ type: 'presence.update' }]);
      vi.advanceTimersByTime(10 * 60 * 1000); // ten quiet minutes
      expect(sent).toEqual([{ type: 'presence.update' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies presence.changed events to the cache', () => {
    const qc = new QueryClient();
    qc.setQueryData(['channels', 'o'], [{ id: 'c1', type: 'dm', dm_other_participant: { id: 'u2', presence: 'online' } }]);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => usePresence(), { wrapper });
    handlers.get('presence.changed')?.({ type: 'presence.changed', payload: view() });
    const list = qc.getQueryData<Array<{ dm_other_participant: Record<string, unknown> }>>(['channels', 'o']);
    expect(list?.[0].dm_other_participant).toMatchObject({ presence: 'dnd', custom_status_text: 'Focus' });
  });
});

describe('applyPresenceChange', () => {
  it('patches member rows and single channels, leaving unrelated entries untouched', () => {
    const qc = new QueryClient();
    const other = { id: 'm1', user_id: 'u3', presence: 'online' };
    qc.setQueryData(['channels', 'c1', 'members'], [other, { id: 'm2', user_id: 'u2', presence: 'online' }]);
    qc.setQueryData(['channels', 'dm-slug'], { id: 'c2', dm_other_participant: { id: 'u2', presence: 'offline' } });
    const untouched = [{ id: 'c9', type: 'public' }];
    qc.setQueryData(['channels', 'o'], untouched);

    applyPresenceChange(qc, view({ status: 'in_call', in_call_channel_id: 'c5' }));

    const members = qc.getQueryData<Array<Record<string, unknown>>>(['channels', 'c1', 'members']);
    expect(members?.[0]).toBe(other);
    expect(members?.[1]).toMatchObject({ presence: 'in_call', custom_status_text: 'Focus' });
    expect(qc.getQueryData<{ dm_other_participant: Record<string, unknown> }>(['channels', 'dm-slug'])?.dm_other_participant)
      .toMatchObject({ presence: 'in_call' });
    expect(qc.getQueryData(['channels', 'o'])).toBe(untouched);
  });
});
