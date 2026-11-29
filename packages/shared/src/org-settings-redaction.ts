/**
 * The one rule for what of `organizations.settings` may leave the API (#449).
 *
 * `organizations.settings` is a free-form JSONB bag. Some of it is secret: the
 * per-org SMTP relay password (`settings.smtp.password`) is stored in clear text
 * because the worker needs it to log in to the relay, and an org admin can put
 * any other key in there through the generic PATCH /org merge patch. Every
 * response that carries an org row or its settings goes through
 * `publicOrgView` / `redactOrgSettings`, so a member, a read-scope API key or
 * an MCP agent never sees a stored credential. The admin SMTP form reads the
 * masked form from the dedicated GET /org/smtp-settings route instead.
 *
 * Secret values are REMOVED from the response, not masked. A client that reads
 * GET /org and sends the settings object back through PATCH /org (a deep JSON
 * merge patch, #444) leaves an absent key untouched, so the stored password
 * survives the round trip. A mask string, echoed back, would overwrite it; for
 * the same reason `stripMaskedSecrets` drops the mask sentinel from any patch.
 *
 * Pure and browser-safe: no node imports.
 */

/** The placeholder the admin SMTP form shows for a stored password. */
export const SECRET_MASK = '••••••••';

/**
 * Settings paths known to hold a secret. Listed explicitly so the intent is
 * readable; `isSecretSettingsKey` below also catches secret-looking keys an
 * admin or a future feature adds without touching this file.
 */
export const ORG_SETTINGS_SECRET_PATHS: ReadonlyArray<readonly string[]> = [['smtp', 'password']];

/**
 * A settings key whose name says it holds a credential: password, passwd,
 * secret, token, api_key / apikey, private_key, credential(s), or any of those
 * as a `_`-separated suffix (client_secret, webhook_secret, access_token,
 * signing_secret, smtp_password, ...). Matched on the whole key or its suffix
 * only, so a permission flag such as `members_can_create_api_keys` (plural,
 * a boolean) is not treated as a secret.
 */
const SECRET_KEY_RE =
  /(?:^|[_-])(?:password|passwd|pwd|secret|token|api_?key|private_?key|credentials?)$/i;

export function isSecretSettingsKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExplicitSecretPath(path: readonly string[]): boolean {
  return ORG_SETTINGS_SECRET_PATHS.some(
    (p) => p.length === path.length && p.every((seg, i) => seg === path[i]),
  );
}

/** A value under a secret key is withheld unless it is a flag, a count or empty. */
function holdsSecretValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean' || typeof value === 'number') return false;
  if (typeof value === 'string') return value.length > 0;
  return true;
}

function redactValue(value: unknown, path: string[]): unknown {
  if (Array.isArray(value)) return value.map((v, i) => redactValue(v, [...path, String(i)]));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    if ((isExplicitSecretPath(childPath) || isSecretSettingsKey(key)) && holdsSecretValue(child)) {
      continue;
    }
    out[key] = redactValue(child, childPath);
  }
  return out;
}

/**
 * A copy of `settings` with every stored secret removed, at any depth. Returns
 * the input unchanged when it is not an object (null stays null).
 */
export function redactOrgSettings<T>(settings: T): T {
  if (!isPlainObject(settings)) return settings;
  return redactValue(settings, []) as T;
}

/**
 * The client-facing view of an organization row: the row with its `settings`
 * redacted. Every API response that returns an org row uses this.
 */
export function publicOrgView<T extends object>(org: T): T {
  if (!('settings' in org)) return org;
  return { ...org, settings: redactOrgSettings((org as { settings?: unknown }).settings) };
}

/**
 * Drop every secret-keyed value equal to the mask sentinel from a settings
 * merge patch, so a client that echoes the masked form back can never store
 * the mask over the real secret. Absent keys are kept by the merge patch.
 */
export function stripMaskedSecrets<T>(patch: T): T {
  if (Array.isArray(patch)) return patch.map((v) => stripMaskedSecrets(v)) as T;
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === SECRET_MASK && isSecretSettingsKey(key)) continue;
    out[key] = stripMaskedSecrets(value);
  }
  return out as T;
}
