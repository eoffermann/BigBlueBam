import { describe, expect, it } from 'vitest';
import {
  DEVICE_SESSION_EXTEND_INTERVAL_MS,
  DEVICE_SESSION_TTL_MS,
  DeviceAuthFailureLimiter,
  rateLimitKeyFor,
  classifyDeviceSession,
  deviceAuthErrorBody,
  hashDeviceToken,
  isDeviceToken,
  mintDeviceToken,
  nextDeviceSessionExpiry,
  wsRefusalForPermissionCheck,
} from './device-session.js';

describe('wsRefusalForPermissionCheck', () => {
  it('closes a denied permission with the final 4003 code', () => {
    expect(wsRefusalForPermissionCheck('deny')).toEqual({ code: 4003, reason: 'PERMISSION_DENIED' });
  });
  it('lets an allowed check through', () => {
    expect(wsRefusalForPermissionCheck('allow')).toBeNull();
  });
  it('closes an unanswered check as a retryable server error, and a missing session as 4001', () => {
    expect(wsRefusalForPermissionCheck('unavailable')).toEqual({ code: 1011, reason: 'PERMISSION_CHECK_UNAVAILABLE' });
    expect(wsRefusalForPermissionCheck('unauthenticated')).toEqual({ code: 4001, reason: 'Unauthorized' });
  });
});

const NOW = new Date('2026-12-28T12:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

describe('device token format', () => {
  it('mints bbs_ + 43 base64url characters, unique each time', () => {
    const a = mintDeviceToken();
    const b = mintDeviceToken();
    expect(a).toMatch(/^bbs_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(isDeviceToken(a)).toBe(true);
  });

  it('rejects other credentials', () => {
    expect(isDeviceToken('bbam_svc_abc')).toBe(false);
    expect(isDeviceToken('bbs_short')).toBe(false);
    expect(isDeviceToken(`bbs_${'a'.repeat(42)}=`)).toBe(false);
    expect(isDeviceToken(undefined)).toBe(false);
  });

  it('hashes to stable lowercase hex SHA-256', async () => {
    // SHA-256("abc")
    expect(await hashDeviceToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const t = mintDeviceToken();
    expect(await hashDeviceToken(t)).toBe(await hashDeviceToken(t));
  });
});

describe('sliding expiry', () => {
  it('does not move within the hour', () => {
    const fresh = later(DEVICE_SESSION_TTL_MS - DEVICE_SESSION_EXTEND_INTERVAL_MS + 1000);
    expect(nextDeviceSessionExpiry(fresh, NOW)).toBeNull();
  });

  it('moves to now + 30 days once an hour has passed', () => {
    const stale = later(DEVICE_SESSION_TTL_MS - DEVICE_SESSION_EXTEND_INTERVAL_MS);
    expect(nextDeviceSessionExpiry(stale, NOW)?.getTime()).toBe(NOW.getTime() + DEVICE_SESSION_TTL_MS);
  });
});

describe('rate-limit keying', () => {
  const hash = (v: string) => `h${v.length}${'0'.repeat(40)}`;

  it('keys device-token requests per token and everything else per IP', () => {
    const t = mintDeviceToken();
    expect(rateLimitKeyFor(`Bearer ${t}`, '1.2.3.4', hash)).toMatch(/^dev:/);
    expect(rateLimitKeyFor('Bearer bbam_abc', '1.2.3.4', hash)).toBe('1.2.3.4');
    expect(rateLimitKeyFor(undefined, '1.2.3.4', hash)).toBe('1.2.3.4');
  });

  it('caps failed device-token checks per IP within the window', () => {
    const limiter = new DeviceAuthFailureLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.isBlocked('ip', t0)).toBe(false);
    limiter.recordFailure('ip', t0);
    limiter.recordFailure('ip', t0);
    expect(limiter.isBlocked('ip', t0)).toBe(false);
    limiter.recordFailure('ip', t0);
    expect(limiter.isBlocked('ip', t0)).toBe(true);
    expect(limiter.isBlocked('other', t0)).toBe(false);
    expect(limiter.isBlocked('ip', t0 + 60_000)).toBe(false);
  });
});

describe('classifyDeviceSession', () => {
  const live = { expires_at: later(1000), user_is_active: true };

  it('accepts a live session', () => {
    expect(classifyDeviceSession({ session: live, revocation: null }, NOW)).toEqual({ ok: true });
  });

  it('reports an expired session', () => {
    expect(
      classifyDeviceSession({ session: { ...live, expires_at: NOW }, revocation: null }, NOW),
    ).toEqual({ ok: false, code: 'SESSION_EXPIRED' });
  });

  it('reports a disabled account', () => {
    expect(
      classifyDeviceSession({ session: { ...live, user_is_active: false }, revocation: null }, NOW),
    ).toEqual({ ok: false, code: 'ACCOUNT_DISABLED' });
  });

  it('reports a revoked session until it would have expired', () => {
    expect(classifyDeviceSession({ session: null, revocation: { expires_at: later(1000) } }, NOW)).toEqual(
      { ok: false, code: 'SESSION_REVOKED' },
    );
    expect(classifyDeviceSession({ session: null, revocation: { expires_at: later(-1) } }, NOW)).toEqual({
      ok: false,
      code: 'SESSION_EXPIRED',
    });
  });

  it('reports an unknown token', () => {
    expect(classifyDeviceSession({ session: null, revocation: null }, NOW)).toEqual({
      ok: false,
      code: 'INVALID_TOKEN',
    });
  });

  it('builds the standard error envelope', () => {
    expect(deviceAuthErrorBody('SESSION_REVOKED', 'req1')).toEqual({
      error: {
        code: 'SESSION_REVOKED',
        message: 'Device session was signed out; sign in again',
        details: [],
        request_id: 'req1',
      },
    });
  });
});
