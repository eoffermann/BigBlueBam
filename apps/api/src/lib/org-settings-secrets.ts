/**
 * Secrets inside organizations.settings (the org SMTP relay password at
 * settings.smtp.password, and any other credential-like string stored in the
 * JSONB) are write-only from a client's point of view. Every response that
 * carries an organization row goes through toPublicOrg, which removes each
 * secret value and puts a `<key>_set` boolean beside it so a UI can show
 * "a password is saved" without ever seeing it. Example:
 *
 *   settings.smtp = { host, user, password: '...' }
 *   -> settings.smtp = { host, user, password_set: true }
 *
 * A client that reads settings and writes them back whole (PATCH /org,
 * PATCH /v1/platform/orgs/:id) sends the redacted copy. Before such a write
 * is stored, mergeStoredOrgSecrets puts the stored secret values back
 * wherever the incoming copy left them out, so a round trip never wipes a
 * saved credential. Sending a new string replaces a secret; sending an empty
 * string clears it.
 *
 * Secret values are only ever read server-side from the stored row (the
 * SMTP resolver, the worker), never from a response.
 */

/** Fixed mask some forms echo back to mean "keep the stored value". */
export const ORG_SECRET_MASK = '••••••••';

/**
 * A settings key holds a secret when its name is, or ends in, one of these
 * words (case-insensitive, `_` separated). Only string values count, so a
 * boolean flag such as `require_token: true` is left alone, and names like
 * `allowed_api_key_scopes` or `members_can_create_api_keys` do not match.
 */
const SECRET_KEY_RE =
  /(^|_)(password|passwd|pass|secret|token|api_key|apikey|private_key|access_key|secret_key|credentials?)$/i;

export function isOrgSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

const SET_SUFFIX = '_set';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (isPlainObject(value)) return redactObject(value);
  return value;
}

function redactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isOrgSecretKey(key) && typeof value === 'string') {
      out[`${key}${SET_SUFFIX}`] = value.length > 0;
      continue;
    }
    out[key] = redactValue(value);
  }
  return out;
}

/**
 * Copy of an organizations.settings value with every secret removed and
 * replaced by a `<key>_set` boolean. Non-object input is returned as is.
 */
export function redactOrgSettings<T>(settings: T): T {
  if (!isPlainObject(settings)) return settings;
  return redactObject(settings) as T;
}

/**
 * Copy of an organization row (or any object with a `settings` field) that
 * is safe to send to a client. Use it for every response that carries an
 * organization's settings.
 */
export function toPublicOrg<T extends { settings?: unknown }>(org: T): T {
  if (!org || !('settings' in org)) return org;
  return { ...org, settings: redactOrgSettings(org.settings) };
}

function mergeObject(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    // Drop the `<key>_set` markers a client echoes back from a redacted read.
    if (
      key.endsWith(SET_SUFFIX) &&
      typeof value === 'boolean' &&
      isOrgSecretKey(key.slice(0, -SET_SUFFIX.length))
    ) {
      continue;
    }
    // The fixed mask means "keep what is stored".
    if (isOrgSecretKey(key) && value === ORG_SECRET_MASK) {
      const kept = stored?.[key];
      if (typeof kept === 'string') out[key] = kept;
      continue;
    }
    if (isPlainObject(value)) {
      const storedChild = stored?.[key];
      out[key] = mergeObject(value, isPlainObject(storedChild) ? storedChild : undefined);
      continue;
    }
    out[key] = value;
  }
  // Put back every stored secret the incoming copy left out.
  if (stored) {
    for (const [key, value] of Object.entries(stored)) {
      if (isOrgSecretKey(key) && typeof value === 'string' && !(key in out)) {
        out[key] = value;
      }
    }
  }
  return out;
}

/**
 * The settings object to store when a client writes `incoming` over the
 * stored `stored` settings. Stored secrets the client left out (because it
 * only ever saw the redacted copy) are kept; `<key>_set` markers are
 * dropped; a new string replaces a secret and an empty string clears it.
 * Removing a whole sub-object removes the secrets inside it.
 */
export function mergeStoredOrgSecrets(
  incoming: Record<string, unknown>,
  stored: unknown,
): Record<string, unknown> {
  return mergeObject(incoming, isPlainObject(stored) ? stored : undefined);
}
