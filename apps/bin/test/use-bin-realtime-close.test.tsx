// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useBinRealtime, WS_CLOSE_NOT_ALLOWED } from '../src/hooks/use-bin-realtime';

// Live structured-data editing reconnects with backoff after a dropped
// connection, and stops for good when the server closes 4003 (the caller may
// not read the asset), since reconnecting would only be refused again.

class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send() {}
  close() {}
  serverClose(code: number) {
    this.onclose?.({ code });
  }
}

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe('Bin realtime close handling', () => {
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

  it('does not reconnect after a 4003 close', () => {
    renderHook(() => useBinRealtime('asset-1'), { wrapper });
    expect(FakeSocket.instances).toHaveLength(1);
    act(() => FakeSocket.instances[0]!.serverClose(WS_CLOSE_NOT_ALLOWED));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('reconnects after a dropped connection', () => {
    renderHook(() => useBinRealtime('asset-1'), { wrapper });
    act(() => FakeSocket.instances[0]!.serverClose(1006));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
