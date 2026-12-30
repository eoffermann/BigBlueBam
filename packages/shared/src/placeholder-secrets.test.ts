import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  isPlaceholderSecret,
  findPlaceholderSecrets,
  checkPlaceholderSecrets,
  liveKitSecretPolicy,
} from './placeholder-secrets.js';

const here = dirname(fileURLToPath(import.meta.url));
const envExample = readFileSync(resolve(here, '../../../.env.example'), 'utf8');

/** Active (uncommented) KEY=value lines of .env.example. */
function activeEntries(): Array<[string, string]> {
  return envExample
    .split(/\r?\n/)
    .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i), l.slice(i + 1).trim()];
    });
}

// Every secret a server reads at boot. .env.example must leave all of them
// empty so copying the file can never produce a working, publicly known
// secret: the operator has to generate each one.
const SECRET_NAMES = [
  'POSTGRES_PASSWORD',
  'REDIS_PASSWORD',
  'MINIO_ROOT_PASSWORD',
  'SESSION_SECRET',
  'INTERNAL_HELPDESK_SECRET',
  'INTERNAL_SERVICE_SECRET',
  'BIN_SECRETS_KEY',
  'BLIP_INGEST_PEPPER',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
];

describe('example secrets', () => {
  it('recognises the values the repository used to ship', () => {
    for (const v of [
      'change-me-in-production',
      'generate-a-random-string-at-least-32-chars',
      'changeme-generate-a-32-char-random-string-for-production',
      'dev-bin-secrets-key-change-me-0000000000',
      'blip-dev-ingest-pepper-change-me',
      'devkey',
      'secret',
      'devsecret',
      // forms used in the setup guides
      'your-random-64-char-session-secret',
      '<generate-with: openssl rand -hex 32>',
    ]) {
      expect(isPlaceholderSecret(v)).toBe(true);
    }
  });

  it('accepts generated values and treats empty as unset', () => {
    expect(isPlaceholderSecret(randomBytes(32).toString('hex'))).toBe(false);
    expect(isPlaceholderSecret(randomBytes(24).toString('base64url'))).toBe(false);
    expect(isPlaceholderSecret('')).toBe(false);
    expect(isPlaceholderSecret(undefined)).toBe(false);
  });

  it('findPlaceholderSecrets names only the listed variables that hold an example', () => {
    const values = {
      SESSION_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: 'changeme-generate-a-32-char-random-string-for-production',
      OTHER: 'change-me',
    };
    expect(findPlaceholderSecrets(values, ['SESSION_SECRET', 'INTERNAL_SERVICE_SECRET'])).toEqual([
      'INTERNAL_SERVICE_SECRET',
    ]);
  });

  it('refuses production boot and keeps the value out of the message', () => {
    const value = 'changeme-generate-a-32-char-random-string-for-production';
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'api',
      values: { INTERNAL_SERVICE_SECRET: value },
      nodeEnv: 'production',
      refuse: ['INTERNAL_SERVICE_SECRET'],
      log,
    });
    expect(error).toMatch(/INTERNAL_SERVICE_SECRET/);
    expect(error).toMatch(/Refusing to start/);
    expect(error).not.toContain(value);
  });

  it('only warns outside production', () => {
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'api',
      values: { SESSION_SECRET: 'generate-a-random-string-at-least-32-chars' },
      nodeEnv: 'development',
      refuse: ['SESSION_SECRET'],
      log,
    });
    expect(error).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('warn-only names (an explicit opt-out) never stop a production boot', () => {
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'banter-api',
      values: { LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret' },
      nodeEnv: 'production',
      refuse: [],
      warn: ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'],
      log,
    });
    expect(error).toBeNull();
    expect(log.mock.calls[0]![0]).toMatch(/LIVEKIT_API_KEY, LIVEKIT_API_SECRET/);
  });

  it('the LiveKit development pair stops a production boot by default', () => {
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'banter-api',
      values: { LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret' },
      nodeEnv: 'production',
      ...liveKitSecretPolicy(undefined),
      log,
    });
    expect(error).toMatch(/LIVEKIT_API_KEY, LIVEKIT_API_SECRET/);
    expect(error).toMatch(/Refusing to start/);
  });

  it('LIVEKIT_ALLOW_DEV_KEYS=1 turns the LiveKit refusal into a warning', () => {
    expect(liveKitSecretPolicy('1')).toEqual({
      refuse: [],
      warn: ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'],
    });
    expect(liveKitSecretPolicy('true').refuse).toEqual([]);
    for (const off of [undefined, '', '0', 'false', 'no']) {
      expect(liveKitSecretPolicy(off)).toEqual({
        refuse: ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'],
        warn: [],
      });
    }
  });

  it('a generated LiveKit pair starts in production without the opt-out', () => {
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'bureau-api',
      values: {
        LIVEKIT_API_KEY: `API${randomBytes(8).toString('hex')}`,
        LIVEKIT_API_SECRET: randomBytes(32).toString('hex'),
      },
      nodeEnv: 'production',
      ...liveKitSecretPolicy(undefined),
      log,
    });
    expect(error).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it('a production boot with generated secrets passes silently', () => {
    const log = vi.fn();
    const error = checkPlaceholderSecrets({
      service: 'api',
      values: {
        SESSION_SECRET: randomBytes(32).toString('hex'),
        INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
      },
      nodeEnv: 'production',
      refuse: ['SESSION_SECRET', 'INTERNAL_SERVICE_SECRET'],
      log,
    });
    expect(error).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('docker compose files', () => {
  // The bundled LiveKit server publishes its signalling port, so compose
  // must never hand any service (the SFU's config renderer included) a
  // fallback key pair: every LiveKit key reference is `${VAR:?...}`.
  for (const file of ['docker-compose.yml', 'docker-compose.multi.yml']) {
    it(`${file} requires a real LiveKit key pair`, () => {
      const source = readFileSync(resolve(here, '../../..', file), 'utf8');
      const refs = [...source.matchAll(/\$\{(LIVEKIT_API_(?:KEY|SECRET))(:?[-?=+]?)([^}]*)\}/g)];
      expect(refs.length).toBeGreaterThan(0);
      for (const [whole, , op] of refs) {
        expect({ ref: whole, op }).toEqual({ ref: whole, op: ':?' });
      }
      expect(source).not.toMatch(/LIVEKIT_API_(KEY|SECRET):-/);
    });
  }
});

describe('.env.example', () => {
  it('leaves every secret empty', () => {
    const entries = new Map(activeEntries());
    for (const name of SECRET_NAMES) {
      if (!entries.has(name)) continue; // commented out or absent: nothing shipped
      expect({ name, value: entries.get(name) }).toEqual({ name, value: '' });
    }
  });

  it('ships no active value that the boot check would reject', () => {
    const offenders = activeEntries()
      .filter(([, value]) => isPlaceholderSecret(value))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });
});
