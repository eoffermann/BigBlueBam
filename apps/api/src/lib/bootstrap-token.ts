import { createHash, timingSafeEqual } from 'node:crypto';

export type BootstrapSetupCheck = 'ok' | 'not_configured' | 'mismatch';

/**
 * env preprocess for BOOTSTRAP_TOKEN: surrounding whitespace is dropped (a
 * value pasted with a trailing newline must still match the trimmed token
 * from the setup link) and an empty value counts as unset.
 */
export function normalizeConfiguredSetupToken(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Decide whether a first-run bootstrap request may proceed.
 *
 *  - not_configured: the server has no BOOTSTRAP_TOKEN, so website setup
 *    is closed (the operator uses `cli create-admin` instead).
 *  - mismatch: a token is configured but the request did not present it.
 *  - ok: the request presented the configured token.
 *
 * Both values are hashed to a fixed length first so the comparison takes
 * the same time whatever was submitted.
 */
export function checkBootstrapSetupToken(
  configured: string | undefined,
  presented: string | undefined,
): BootstrapSetupCheck {
  const want = configured?.trim();
  if (!want) return 'not_configured';
  if (!presented) return 'mismatch';
  const a = createHash('sha256').update(want, 'utf8').digest();
  const b = createHash('sha256').update(presented.trim(), 'utf8').digest();
  return timingSafeEqual(a, b) ? 'ok' : 'mismatch';
}
