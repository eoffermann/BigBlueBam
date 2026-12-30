// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useBlipTail, WS_CLOSE_NOT_ALLOWED } from '../src/hooks/use-blip-tail';

// The live tail reconnects with backoff after a dropped connection, and stops
// for good when the server closes 4003 (the caller may not read the stream),
// since reconnecting would only be refused again.

class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  serverClose(code: number) {
    this.onclose?.({ code });
  }
}

describe('Blip live tail close handling', () => {
  const RealWebSocket = globalThis.WebSocket;
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = RealWebSocket;
  });

  it('does not reconnect after a 4003 close and reports that access is refused', () => {
    const { result } = renderHook(() => useBlipTail({ trackedAppId: 'app-1', reportType: 'log' }));
    expect(FakeSocket.instances).toHaveLength(1);
    act(() => FakeSocket.instances[0]!.serverClose(WS_CLOSE_NOT_ALLOWED));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(result.current.connected).toBe(false);
    expect(result.current.error).toMatch(/permission/i);
  });

  it('reconnects after a dropped connection', () => {
    renderHook(() => useBlipTail({ trackedAppId: 'app-1', reportType: 'log' }));
    act(() => FakeSocket.instances[0]!.serverClose(1006));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
