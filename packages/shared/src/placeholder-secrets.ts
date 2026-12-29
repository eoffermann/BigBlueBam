/**
 * Example secret values must never run a production server.
 *
 * .env.example used to ship fixed, public values for the session and
 * internal service secrets, and several env schemas and compose files fall
 * back to well-known development values (LiveKit's devkey/secret, the Bin
 * and Blip development keys). Anyone who reads the public repository knows
 * them. Every server calls checkPlaceholderSecrets() while loading its
 * environment: in production a listed secret that still holds an example
 * value stops the boot; elsewhere it logs a warning.
 */

/** Exact example and development values shipped by this repository. */
const KNOWN_PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  'change-me-in-production',
  'generate-a-random-string-at-least-32-chars',
  'changeme-generate-a-32-char-random-string-for-production',
  'dev-bin-secrets-key-change-me-0000000000',
  'blip-dev-ingest-pepper-change-me',
  'devkey',
  'devsecret',
  'secret',
]);

/**
 * Wording that marks a value as an example someone forgot to replace,
 * including the `your-...` and `<generate-...>` forms used in the guides.
 */
const PLACEHOLDER_PATTERN = /change-?me|generate-a-|replace-?me|placeholder|^your[-_]|^<[^>]*>$/i;

/** True when the value is one of the repository's example secrets. */
export function isPlaceholderSecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length === 0) return false;
  return KNOWN_PLACEHOLDER_VALUES.has(v.toLowerCase()) || PLACEHOLDER_PATTERN.test(v);
}

/** Names from `names` whose value in `values` is an example secret. */
export function findPlaceholderSecrets(
  values: Readonly<Record<string, unknown>>,
  names: readonly string[],
): string[] {
  return names.filter((name) => isPlaceholderSecret(values[name]));
}

export interface PlaceholderSecretCheck {
  /** Service name used in messages, for example 'api' or 'banter-api'. */
  service: string;
  /** Environment values to inspect (process.env or the parsed env). */
  values: Readonly<Record<string, unknown>>;
  /** NODE_ENV of the process. Only 'production' refuses to boot. */
  nodeEnv: string | undefined;
  /** Secrets that stop a production boot when they hold an example value. */
  refuse: readonly string[];
  /**
   * Secrets that only log a warning, even in production, because the
   * operator has explicitly allowed the development value (for example
   * LiveKit's devkey/secret with LIVEKIT_ALLOW_DEV_KEYS=1).
   */
  warn?: readonly string[];
  /** Where warnings go. Defaults to console.warn. */
  log?: (message: string) => void;
}

/** The LiveKit pair every LiveKit server and token minter shares. */
export const LIVEKIT_SECRET_NAMES = ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'] as const;

/**
 * How a service that mints LiveKit tokens treats a development LiveKit
 * pair (devkey/secret). Anyone who has the public pair can mint a token for
 * any room on a LiveKit server that accepts it, so by default the pair goes
 * in `refuse` (a production boot stops). A local, non-public stack that
 * wants the development pair sets LIVEKIT_ALLOW_DEV_KEYS=1, which moves it
 * to `warn`.
 */
export function liveKitSecretPolicy(allowDevKeys: unknown): {
  refuse: string[];
  warn: string[];
} {
  const allowed = typeof allowDevKeys === 'string' && /^(1|true|yes)$/i.test(allowDevKeys.trim());
  return allowed
    ? { refuse: [], warn: [...LIVEKIT_SECRET_NAMES] }
    : { refuse: [...LIVEKIT_SECRET_NAMES], warn: [] };
}

/**
 * Returns an error message when a production process should refuse to
 * start, otherwise null. Warnings for non-fatal cases are logged here. The
 * message names the variables and never includes their values.
 */
export function checkPlaceholderSecrets(check: PlaceholderSecretCheck): string | null {
  const log = check.log ?? ((m: string) => console.warn(m));
  const production = check.nodeEnv === 'production';
  const refused = findPlaceholderSecrets(check.values, check.refuse);
  const warned = findPlaceholderSecrets(check.values, check.warn ?? []);
  const fix = 'Generate a real value for each (for example: openssl rand -hex 32) and restart.';

  if (warned.length > 0) {
    log(
      `[${check.service}] ${warned.join(', ')} still hold a public example value. ` +
        `Anyone who reads the repository knows it. ${fix}`,
    );
  }

  if (refused.length === 0) return null;

  const message =
    `[${check.service}] ${refused.join(', ')} still hold a public example value from ` +
    `.env.example or a development default. ${fix}`;
  if (production) {
    return `${message} Refusing to start with NODE_ENV=production.`;
  }
  log(`${message} This is allowed only outside production.`);
  return null;
}
