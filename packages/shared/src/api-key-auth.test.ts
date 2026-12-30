import { describe, it, expect, vi } from 'vitest';
import {
  API_KEY_LEGACY_VERIFY_MAX,
  LegacyApiKeyAttempts,
  apiKeyAllowsProject,
  apiKeyLookupHash,
  apiKeyPinnedOrg,
  apiKeyPrefix,
  apiKeyRequestRefusal,
  impersonatedApiKeyScope,
  isApiKeyUsable,
  matchApiKey,
  rotatedPredecessorExpiry,
} from './index.js';

const DAY = 86_400_000;
const NOW = new Date('2026-12-01T00:00:00Z');

function row(id: string, token: string, extra: Record<string, unknown> = {}) {
  return {
    apiKey: { id, key_hash: `hash:${token}`, key_prefix: token.slice(0, 8), ...extra },
    user: { is_active: true },
  };
}

const verify = vi.fn(async (hash: string, token: string) => hash === `hash:${token}`);

describe('apiKeyLookupHash', () => {
  it('is the hex SHA-256 of the full token', async () => {
    const h = await apiKeyLookupHash('bbam_svc_abc');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await apiKeyLookupHash('bbam_svc_abc')).toBe(h);
    expect(await apiKeyLookupHash('bbam_svc_abd')).not.toBe(h);
    expect(apiKeyPrefix('bbam_svc_abc')).toBe('bbam_svc');
  });
});

describe('isApiKeyUsable', () => {
  it('accepts a live key', () => {
    expect(isApiKeyUsable({ id: 'k', key_hash: '', key_prefix: '' }, NOW)).toBe(true);
  });
  it('rejects an expired key', () => {
    expect(
      isApiKeyUsable({ id: 'k', key_hash: '', key_prefix: '', expires_at: new Date(NOW.getTime() - 1) }, NOW),
    ).toBe(false);
  });
  it('keeps a rotated key working inside its grace window', () => {
    expect(
      isApiKeyUsable(
        {
          id: 'k',
          key_hash: '',
          key_prefix: '',
          expires_at: null,
          rotated_at: new Date(NOW.getTime() - DAY),
          rotation_grace_expires_at: new Date(NOW.getTime() + DAY),
        },
        NOW,
      ),
    ).toBe(true);
  });
  it('stops a rotated key with no expiry once its grace window ends', () => {
    expect(
      isApiKeyUsable(
        {
          id: 'k',
          key_hash: '',
          key_prefix: '',
          expires_at: null,
          rotated_at: new Date(NOW.getTime() - 30 * DAY),
          rotation_grace_expires_at: new Date(NOW.getTime() - 23 * DAY),
        },
        NOW,
      ),
    ).toBe(false);
  });
  it('never lets a grace window extend an expired key', () => {
    expect(
      isApiKeyUsable(
        {
          id: 'k',
          key_hash: '',
          key_prefix: '',
          expires_at: new Date(NOW.getTime() - DAY),
          rotated_at: new Date(NOW.getTime() - 2 * DAY),
          rotation_grace_expires_at: new Date(NOW.getTime() + 5 * DAY),
        },
        NOW,
      ),
    ).toBe(false);
  });
});

describe('rotatedPredecessorExpiry', () => {
  it('ends the predecessor at the grace end, or its own earlier expiry', () => {
    const grace = new Date(NOW.getTime() + 7 * DAY);
    expect(rotatedPredecessorExpiry(null, grace)).toEqual(grace);
    expect(rotatedPredecessorExpiry(new Date(NOW.getTime() + 30 * DAY), grace)).toEqual(grace);
    const soon = new Date(NOW.getTime() + DAY);
    expect(rotatedPredecessorExpiry(soon, grace)).toEqual(soon);
  });
});

describe('matchApiKey', () => {
  it('checks only the row whose key_lookup matches the token', async () => {
    verify.mockClear();
    const token = 'bbam_svc_new_style_token';
    const lookup = await apiKeyLookupHash(token);
    const others = Array.from({ length: 20 }, (_, i) =>
      row(`other-${i}`, `bbam_svc_other_${i}`, { key_lookup: `${i}`.padStart(64, '0') }),
    );
    const mine = row('mine', token, { key_lookup: lookup });
    const m = await matchApiKey({ token, lookup, candidates: [...others, mine], verify, now: NOW });
    expect(m?.candidate.apiKey.id).toBe('mine');
    expect(m?.legacy).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('runs no Argon2 check for a made-up token when only new-style rows exist', async () => {
    verify.mockClear();
    const token = 'bbam_svc_made_up_value';
    const lookup = await apiKeyLookupHash(token);
    const rows = Array.from({ length: 64 }, (_, i) =>
      row(`k${i}`, `bbam_svc_real_${i}`, { key_lookup: `${i}`.padStart(64, 'a') }),
    );
    expect(await matchApiKey({ token, lookup, candidates: rows, verify, now: NOW })).toBeNull();
    expect(verify).not.toHaveBeenCalled();
  });

  it('finds every legacy service-account key in a shared prefix bucket', async () => {
    const tokens = [1, 2, 3, 4, 5].map((i) => `bbam_svc_legacy_${i}`);
    const rows = tokens.map((t, i) => row(`k${i}`, t));
    for (const [i, token] of tokens.entries()) {
      const m = await matchApiKey({ token, lookup: await apiKeyLookupHash(token), candidates: rows, verify, now: NOW });
      expect(m?.candidate.apiKey.id).toBe(`k${i}`);
      expect(m?.legacy).toBe(true);
    }
  });

  it('bounds the legacy checks for a made-up token and skips dead rows', async () => {
    verify.mockClear();
    const rows = [
      row('dead', 'bbam_svc_dead', { expires_at: new Date(NOW.getTime() - 1) }),
      ...Array.from({ length: 30 }, (_, i) => row(`k${i}`, `bbam_svc_legacy_${i}`)),
    ];
    const token = 'bbam_svc_made_up_value';
    expect(await matchApiKey({ token, lookup: await apiKeyLookupHash(token), candidates: rows, verify, now: NOW })).toBeNull();
    expect(verify).toHaveBeenCalledTimes(API_KEY_LEGACY_VERIFY_MAX);
    expect(verify.mock.calls.some(([hash]) => hash === 'hash:bbam_svc_dead')).toBe(false);
  });

  it('runs no further Argon2 checks for a token already checked against every legacy key', async () => {
    const attempts = new LegacyApiKeyAttempts();
    const rows = Array.from({ length: 10 }, (_, i) => row(`k${i}`, `bbam_svc_legacy_${i}`));
    const token = 'bbam_svc_stale_runner_token';
    const lookup = await apiKeyLookupHash(token);
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      verify.mockClear();
      expect(await matchApiKey({ token, lookup, candidates: rows, verify, now: NOW, attempts })).toBeNull();
      counts.push(verify.mock.calls.length);
    }
    expect(counts).toEqual([API_KEY_LEGACY_VERIFY_MAX, 10 - API_KEY_LEGACY_VERIFY_MAX, 0]);
  });

  it('keeps authenticating other legacy keys while one token keeps failing', async () => {
    const attempts = new LegacyApiKeyAttempts();
    const rows = [row('k', 'bbam_svc_legacy_live')];
    const bad = 'bbam_svc_wrong';
    for (let i = 0; i < 50; i++) {
      await matchApiKey({ token: bad, lookup: await apiKeyLookupHash(bad), candidates: rows, verify, now: NOW, attempts });
    }
    const good = 'bbam_svc_legacy_live';
    const m = await matchApiKey({ token: good, lookup: await apiKeyLookupHash(good), candidates: rows, verify, now: NOW, attempts });
    expect(m?.candidate.apiKey.id).toBe('k');
  });

  it('reaches a legacy key past the first window on a later request', async () => {
    const attempts = new LegacyApiKeyAttempts();
    // Twelve dormant keys come first (most recently used), the live key last.
    const rows = [
      ...Array.from({ length: 12 }, (_, i) => row(`dormant${i}`, `bbam_svc_dormant_${i}`)),
      row('live', 'bbam_svc_live_runner'),
    ];
    const token = 'bbam_svc_live_runner';
    const lookup = await apiKeyLookupHash(token);
    const results: Array<string | null> = [];
    for (let i = 0; i < 2; i++) {
      verify.mockClear();
      const m = await matchApiKey({ token, lookup, candidates: rows, verify, now: NOW, attempts });
      results.push(m ? m.candidate.apiKey.id : null);
      expect(verify.mock.calls.length).toBeLessThanOrEqual(API_KEY_LEGACY_VERIFY_MAX);
    }
    expect(results).toEqual([null, 'live']);
  });

  it('forgets a token after its entry expires or the cache is full', () => {
    const attempts = new LegacyApiKeyAttempts(1_000, 2);
    attempts.record('a', ['k1'], 0);
    expect(attempts.tried('a', 500).has('k1')).toBe(true);
    expect(attempts.tried('a', 1_500).size).toBe(0);
    attempts.record('a', ['k1'], 2_000);
    attempts.record('b', ['k1'], 2_000);
    attempts.record('c', ['k1'], 2_000);
    expect(attempts.tried('a', 2_000).size).toBe(0);
    expect(attempts.tried('c', 2_000).has('k1')).toBe(true);
  });

  it('rejects a rotated predecessor after its grace window', async () => {
    const token = 'bbam_svc_predecessor';
    const lookup = await apiKeyLookupHash(token);
    const rows = [
      row('old', token, {
        key_lookup: lookup,
        expires_at: null,
        rotated_at: new Date(NOW.getTime() - 30 * DAY),
        rotation_grace_expires_at: new Date(NOW.getTime() - 23 * DAY),
      }),
    ];
    expect(await matchApiKey({ token, lookup, candidates: rows, verify, now: NOW })).toBeNull();
  });

  it('rejects a key whose user is inactive', async () => {
    const token = 'bbam_inactive_user_key';
    const lookup = await apiKeyLookupHash(token);
    const r = row('k', token, { key_lookup: lookup });
    r.user.is_active = false;
    expect(await matchApiKey({ token, lookup, candidates: [r], verify, now: NOW })).toBeNull();
  });
});

describe('impersonatedApiKeyScope', () => {
  it("keeps the impersonator's key scope, and none for a web session", () => {
    expect(impersonatedApiKeyScope({ api_key_scope: 'read_write' })).toBe('read_write');
    expect(impersonatedApiKeyScope({ api_key_scope: null })).toBeNull();
    expect(impersonatedApiKeyScope(null)).toBeNull();
  });
});

describe('apiKeyRequestRefusal', () => {
  const opts = { projectRestrictionSupported: false };
  it('limits read keys to safe methods', () => {
    expect(apiKeyRequestRefusal({ scope: 'read' }, { method: 'GET' }, opts)).toBeNull();
    expect(apiKeyRequestRefusal({ scope: 'read' }, { method: 'HEAD' }, opts)).toBeNull();
    expect(apiKeyRequestRefusal({ scope: 'read' }, { method: 'POST' }, opts)?.code).toBe('API_KEY_READ_ONLY');
    expect(apiKeyRequestRefusal({ scope: 'read' }, { method: 'DELETE' }, opts)?.code).toBe('API_KEY_READ_ONLY');
  });
  it('lets a read key use a POST route that only reads', () => {
    expect(
      apiKeyRequestRefusal({ scope: 'read' }, { method: 'POST', routeConfig: { readScopeAllowed: true } }, opts),
    ).toBeNull();
  });
  it('lets read_write and admin keys write', () => {
    expect(apiKeyRequestRefusal({ scope: 'read_write' }, { method: 'POST' }, opts)).toBeNull();
    expect(apiKeyRequestRefusal({ scope: 'admin' }, { method: 'DELETE' }, opts)).toBeNull();
  });
  it('refuses project-restricted keys where the service cannot confine them', () => {
    expect(
      apiKeyRequestRefusal({ scope: 'read_write', project_ids: ['p'] }, { method: 'GET' }, opts)?.code,
    ).toBe('API_KEY_PROJECT_RESTRICTED');
    expect(
      apiKeyRequestRefusal({ scope: 'read_write', project_ids: ['p'] }, { method: 'GET' }, { projectRestrictionSupported: true }),
    ).toBeNull();
    expect(apiKeyRequestRefusal({ scope: 'read_write', project_ids: [] }, { method: 'GET' }, opts)).toBeNull();
  });
});

describe('apiKeyAllowsProject and apiKeyPinnedOrg', () => {
  it('allows listed projects only when restricted', () => {
    expect(apiKeyAllowsProject(null, 'q')).toBe(true);
    expect(apiKeyAllowsProject([], 'q')).toBe(true);
    expect(apiKeyAllowsProject(['p'], 'p')).toBe(true);
    expect(apiKeyAllowsProject(['p'], 'q')).toBe(false);
  });
  it('pins non-SuperUser keys to their org', () => {
    expect(apiKeyPinnedOrg({ org_id: 'a' }, { is_superuser: false })).toBe('a');
    expect(apiKeyPinnedOrg({ org_id: 'a' }, { is_superuser: true })).toBeNull();
  });
});
