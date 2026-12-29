import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BureauWsClient } from './ws-client.js';

// How the client reacts to the suite's WebSocket close codes (WS_CLOSE in
// @bigbluebam/shared): 4012 RECONNECT (e.g. ROLE_CHANGED) reconnects at the
// base delay; 4001, 4003 and the legacy 4401 are final.

type Listener = (ev: unknown) => void;

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  private listeners = new Map<string, Listener[]>();
  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send() {}
  close() {}
  emit(type: string, ev: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

const silent = { log: () => {}, warn: () => {}, error: () => {} };

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function openClient() {
  const client = new BureauWsClient({ url: 'ws://test/bureau/ws', logger: silent });
  const connected = client.connect();
  connected.catch(() => {});
  const ws = FakeWebSocket.instances[0];
  if (!ws) throw new Error('no socket opened');
  ws.readyState = FakeWebSocket.OPEN;
  ws.emit('open');
  return { client, ws, connected };
}

describe('BureauWsClient close codes', () => {
  it('reconnects at the base delay on 4012 RECONNECT (ROLE_CHANGED)', () => {
    const { client, ws } = openClient();
    ws.emit('close', { code: 4012, reason: 'ROLE_CHANGED' });
    expect(client.getStatus()).toBe('reconnecting');
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    client.disconnect();
  });

  it('falls back to backoff after more than 3 RECONNECT closes within 60 s', () => {
    const { client } = openClient();
    const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1] as FakeWebSocket;
    // Three 4012s: each reconnects at the 1 s base delay.
    for (let i = 1; i <= 3; i++) {
      latest().emit('close', { code: 4012, reason: 'ROLE_CHANGED' });
      vi.advanceTimersByTime(1_000);
      expect(FakeWebSocket.instances).toHaveLength(i + 1);
      latest().readyState = FakeWebSocket.OPEN;
      latest().emit('open');
    }
    // The fourth within the window backs off: nothing after 1 s, a new
    // socket after 2 s.
    latest().emit('close', { code: 4012, reason: 'ROLE_CHANGED' });
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(4);
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(5);
    latest().readyState = FakeWebSocket.OPEN;
    latest().emit('open');
    // Once the window has passed, 4012 is honoured at the base delay again.
    vi.advanceTimersByTime(60_000);
    latest().emit('close', { code: 4012, reason: 'ROLE_CHANGED' });
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(6);
    client.disconnect();
  });

  it.each([4001, 4003, 4401])('does not reconnect on %i', (code) => {
    const { client, ws, connected } = openClient();
    ws.emit('close', { code, reason: code === 4003 ? 'NOT_A_MEMBER' : 'Unauthorized' });
    expect(client.getStatus()).toBe('disconnected');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    return expect(connected).rejects.toThrow(`authentication failed (${code})`);
  });

  it('treats 4003 as final whatever the reason', () => {
    const { client, ws } = openClient();
    ws.emit('close', { code: 4003, reason: 'ROLE_CHANGED' });
    expect(client.getStatus()).toBe('disconnected');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('reconnects with backoff on other closes', () => {
    const { client, ws } = openClient();
    ws.emit('close', { code: 1006, reason: '' });
    expect(client.getStatus()).toBe('reconnecting');
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    client.disconnect();
  });
});
