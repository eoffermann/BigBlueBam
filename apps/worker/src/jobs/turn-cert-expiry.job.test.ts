import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { TurnCertProbe } from './turn-cert-expiry.job.js';

// Contract: probe the TURN-TLS endpoint daily; report LIVEKIT_TURN_CERT_EXPIRING
// inside the 14-day window and LIVEKIT_TURN_UNREACHABLE on handshake failure,
// each deduped per distinct state; stay silent when healthy or unconfigured.
// The TLS probe and the db are injected/mocked — no network, no postgres.

const executeMock = vi.fn(async (_q: unknown): Promise<unknown[]> => []);
vi.mock('../utils/db.js', () => ({
  getDb: () => ({ execute: executeMock }),
}));
const alertMock = vi.fn(async (_a: { subject: string; text: string }, _l: unknown) => 1);
vi.mock('../utils/alert-superusers.js', () => ({
  alertSuperusers: (a: { subject: string; text: string }, l: unknown) => alertMock(a, l),
}));

const { processTurnCertExpiryJob, alertKeyFor } = await import('./turn-cert-expiry.job.js');

/** The previous system_errors row the dedupe SELECT returns. */
function previousRow(payload: Record<string, unknown>) {
  executeMock.mockImplementation(async (q: unknown) => {
    const s = JSON.stringify(q);
    if (s.includes('SELECT')) return [{ payload }];
    return [];
  });
}
const inserted = () => executeMock.mock.calls.map((c) => JSON.stringify(c[0])).some((s) => s.includes('INSERT'));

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

function fakeJob(target?: string): Job {
  return { id: 'cert-test', data: { target } } as unknown as Job;
}

const probeReturning = (result: TurnCertProbe) => async () => result;

beforeEach(() => {
  executeMock.mockClear();
  executeMock.mockImplementation(async () => []);
  alertMock.mockClear();
  alertMock.mockImplementation(async () => 1);
});

describe('processTurnCertExpiryJob', () => {
  it('no-ops when no target is configured (LAN deploys without TURN)', async () => {
    await processTurnCertExpiryJob(
      fakeJob(undefined) as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 60, serial: 'S', validTo: 'x' }),
    );
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('stays silent while the certificate is comfortably valid', async () => {
    await processTurnCertExpiryJob(
      fakeJob('turn.example.com:34567') as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 60, serial: 'S', validTo: '2099-01-01' }),
    );
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('reports LIVEKIT_TURN_CERT_EXPIRING inside the 14-day window with renewal steps', async () => {
    await processTurnCertExpiryJob(
      fakeJob('turn.example.com:34567') as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 9, serial: 'SER1', validTo: '2026-06-21' }),
    );
    expect(executeMock).toHaveBeenCalledTimes(2); // dedupe SELECT + INSERT
    const insert = JSON.stringify(executeMock.mock.calls[1]?.[0]);
    expect(insert).toContain('LIVEKIT_TURN_CERT_EXPIRING');
    expect(insert).toContain('LIVEKIT_TURN_CERT_PEM');
    expect(insert).toContain('expires in 9 day');
  });

  it('reports LIVEKIT_TURN_UNREACHABLE when the TLS handshake fails', async () => {
    await processTurnCertExpiryJob(
      fakeJob('turn.example.com:34567') as never,
      fakeLogger(),
      probeReturning({ ok: false, error: 'ECONNREFUSED' }),
    );
    const insert = JSON.stringify(executeMock.mock.calls[1]?.[0]);
    expect(insert).toContain('LIVEKIT_TURN_UNREACHABLE');
    expect(insert).toContain('ECONNREFUSED');
  });

  it('dedupes a persisting condition (same serial + days-left)', async () => {
    previousRow({ dedupe_key: 'expiring:SER1:9', alert_key: 'expiring:SER1' });
    await processTurnCertExpiryJob(
      fakeJob('turn.example.com:34567') as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 9, serial: 'SER1', validTo: '2026-06-21' }),
    );
    expect(inserted()).toBe(false);
    expect(alertMock).not.toHaveBeenCalled();
  });

  it('re-reports as the countdown advances (different days-left = new state)', async () => {
    executeMock.mockImplementation(async (q: unknown) => {
      const s = JSON.stringify(q);
      if (s.includes('SELECT')) {
        return [{ payload: { dedupe_key: 'expiring:SER1:9' } }];
      }
      return [];
    });
    await processTurnCertExpiryJob(
      fakeJob('turn.example.com:34567') as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 8, serial: 'SER1', validTo: '2026-06-21' }),
    );
    const calls = executeMock.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(calls.some((s) => s.includes('INSERT'))).toBe(true);
  });

  it('skips malformed targets without touching the db', async () => {
    alertMock.mockClear();
    await processTurnCertExpiryJob(
      fakeJob('not-a-target') as never,
      fakeLogger(),
      probeReturning({ ok: true, daysLeft: 1, serial: 'S', validTo: 'x' }),
    );
    expect(executeMock).not.toHaveBeenCalled();
    expect(alertMock).not.toHaveBeenCalled();
  });
});

// Contract: a row alone is only visible on the SuperUser Logs page, so each
// change of alert level (entering the window, the last 3 days, expired, a new
// handshake error) also emails the SuperUsers, once. Countdown days in between
// write rows but do not email.
describe('processTurnCertExpiryJob SuperUser alerts', () => {
  const job = () => fakeJob('turn.example.com:34567') as never;

  it('maps probe results to alert levels', () => {
    expect(alertKeyFor({ ok: true, daysLeft: 9, serial: 'S' })).toBe('expiring:S');
    expect(alertKeyFor({ ok: true, daysLeft: 3, serial: 'S' })).toBe('final:S');
    expect(alertKeyFor({ ok: true, daysLeft: 0, serial: 'S' })).toBe('final:S');
    expect(alertKeyFor({ ok: true, daysLeft: -1, serial: 'S' })).toBe('expired:S');
    expect(alertKeyFor({ ok: false, error: 'ECONNREFUSED' })).toBe('unreachable:ECONNREFUSED');
  });

  it('emails once on entering the warning window', async () => {
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: 9, serial: 'SER1', validTo: 'x' }));
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0]?.[0].subject).toContain('expires in 9 day');
    expect(alertMock.mock.calls[0]?.[0].text).toContain('LIVEKIT_TURN_CERT_PEM');
  });

  it('writes the countdown row but does not email again at the same level', async () => {
    previousRow({ dedupe_key: 'expiring:SER1:9', alert_key: 'expiring:SER1' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: 8, serial: 'SER1', validTo: 'x' }));
    expect(inserted()).toBe(true);
    expect(alertMock).not.toHaveBeenCalled();
  });

  it('emails again when the last 3 days begin', async () => {
    previousRow({ dedupe_key: 'expiring:SER1:4', alert_key: 'expiring:SER1' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: 3, serial: 'SER1', validTo: 'x' }));
    expect(alertMock).toHaveBeenCalledTimes(1);
  });

  it('emails that calls are down once the certificate has expired', async () => {
    previousRow({ dedupe_key: 'expiring:SER1:0', alert_key: 'final:SER1' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: -2, serial: 'SER1', validTo: 'x' }));
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0]?.[0].subject).toContain('has expired');
    expect(alertMock.mock.calls[0]?.[0].text).toContain('EXPIRED 2 day(s) ago');
  });

  it('stays quiet on later days of the same expiry', async () => {
    previousRow({ dedupe_key: 'expiring:SER1:-2', alert_key: 'expired:SER1' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: -3, serial: 'SER1', validTo: 'x' }));
    expect(alertMock).not.toHaveBeenCalled();
  });

  it('emails once for a standing condition recorded before alerts existed', async () => {
    previousRow({ dedupe_key: 'unreachable:ECONNREFUSED' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: false, error: 'ECONNREFUSED' }));
    expect(inserted()).toBe(true);
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0]?.[0].subject).toContain('failed its TLS check');
  });

  it('a new certificate serial counts as a new level', async () => {
    previousRow({ dedupe_key: 'expiring:OLD:-5', alert_key: 'expired:OLD' });
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: 10, serial: 'NEW', validTo: 'x' }));
    expect(alertMock).toHaveBeenCalledTimes(1);
  });

  it('does not fail the job when the alert email cannot be queued', async () => {
    alertMock.mockImplementation(async () => {
      throw new Error('redis down');
    });
    const logger = fakeLogger();
    await expect(
      processTurnCertExpiryJob(job(), logger, probeReturning({ ok: true, daysLeft: -1, serial: 'S', validTo: 'x' })),
    ).resolves.toBeUndefined();
    expect(inserted()).toBe(true);
    expect(logger.error).toHaveBeenCalled();
  });

  it('does not email while the certificate is healthy', async () => {
    await processTurnCertExpiryJob(job(), fakeLogger(), probeReturning({ ok: true, daysLeft: 60, serial: 'S', validTo: 'x' }));
    expect(alertMock).not.toHaveBeenCalled();
  });
});
