import { describe, it, expect } from 'vitest';
import {
  INTERNAL_ADDRESS_KEYS,
  findInternalAddressProblems,
  internalAddressCheckApplies,
  isDockerOnlyUrl,
  reportInternalAddressProblems,
} from '../src/internal-addresses.js';
// The deploy guard that generates the key list has its own copy of the host
// rule; both must agree or the boot check and the guard disagree on a value.
import { isDockerOnlyUrl as guardIsDockerOnlyUrl } from '../../../scripts/check-internal-urls.mjs';

const RAILWAY = { RAILWAY_ENVIRONMENT_ID: 'env-1' };
const BOOK_KEYS = INTERNAL_ADDRESS_KEYS['book-api'] ?? [];

function allSet(keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.map((k) => [k, `http://${k.toLowerCase()}.railway.internal:8080`]));
}

describe('internal address boot check', () => {
  it('runs only on Railway or when forced on, and can be forced off', () => {
    expect(internalAddressCheckApplies({})).toBe(false);
    expect(internalAddressCheckApplies(RAILWAY)).toBe(true);
    expect(internalAddressCheckApplies({ BBB_CHECK_INTERNAL_ADDRESSES: '1' })).toBe(true);
    expect(internalAddressCheckApplies({ ...RAILWAY, BBB_CHECK_INTERNAL_ADDRESSES: '0' })).toBe(
      false,
    );
  });

  it('finds nothing under Docker Compose, where the fallbacks are correct', () => {
    expect(findInternalAddressProblems('book-api', {})).toEqual([]);
  });

  it('book-api must have its Bond address (the calendar sync gap of 2026-12-30)', () => {
    expect(BOOK_KEYS).toContain('BOND_API_INTERNAL_URL');
    expect(INTERNAL_ADDRESS_KEYS.worker).toContain('BOOK_API_INTERNAL_URL');
  });

  it('reports unset and Docker-only keys on Railway, and nothing when all are set', () => {
    expect(findInternalAddressProblems('book-api', { ...RAILWAY, ...allSet(BOOK_KEYS) })).toEqual(
      [],
    );
    const env = {
      ...RAILWAY,
      ...allSet(BOOK_KEYS),
      BOND_API_INTERNAL_URL: '',
      BBB_API_INTERNAL_URL: 'http://api:4000',
    };
    expect(findInternalAddressProblems('book-api', env)).toEqual([
      { key: 'BBB_API_INTERNAL_URL', problem: 'docker-only-host' },
      { key: 'BOND_API_INTERNAL_URL', problem: 'unset' },
    ]);
  });

  it('an unknown service has nothing to check', () => {
    expect(findInternalAddressProblems('no-such-service', RAILWAY)).toEqual([]);
  });

  it('logs one error naming the keys, never their values', () => {
    const calls: Array<{ obj: object; msg: string }> = [];
    const log = { error: (obj: object, msg: string) => calls.push({ obj, msg }) };
    const env = {
      ...RAILWAY,
      ...allSet(BOOK_KEYS),
      BBB_API_INTERNAL_URL: 'http://secret-host:1',
      BOND_API_INTERNAL_URL: undefined,
    };
    const problems = reportInternalAddressProblems('book-api', log, env);
    expect(problems).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.msg).toMatch(/^INTERNAL ADDRESS MISSING: book-api/);
    expect(calls[0]?.msg).toContain('BOND_API_INTERNAL_URL (unset)');
    expect(JSON.stringify(calls)).not.toContain('secret-host');
  });

  it('logs nothing when there is nothing wrong', () => {
    const calls: unknown[] = [];
    reportInternalAddressProblems('book-api', { error: () => calls.push(1) }, {});
    expect(calls).toEqual([]);
  });

  it('agrees with the deploy guard on which hosts are Docker-only', () => {
    const cases = [
      'http://api:4000',
      'http://localhost:4000',
      'http://LOCALHOST',
      'https://book-api',
      'http://book-api.railway.internal:8080',
      'https://bigbluebam.com/b3',
      'http://10.0.0.1:80',
      'not a url',
      '',
    ];
    for (const url of cases) expect(isDockerOnlyUrl(url), url).toBe(guardIsDockerOnlyUrl(url));
  });
});
