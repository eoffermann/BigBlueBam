// Decide what the deploy script tells the operator about the first-run setup
// link (/b3/bootstrap#setup_token=<BOOTSTRAP_TOKEN>) when admin creation is
// deferred.
//
// The link is only useful if the token in it is the one the running api has.
// Docker Compose rewrites .env from this run's configuration on every deploy,
// so this run's token is live. Railway only writes secrets when it first
// creates a service; a later run (saved state is redacted, so the token is
// regenerated locally) does not overwrite them. On a Railway run that had a
// configuration from an earlier run, the live token may differ from this
// run's, so the operator is told to read the live value instead.

/**
 * @param {object} p
 * @param {string} p.platformName  'Docker Compose' | 'Railway' | ...
 * @param {string|undefined} p.token  BOOTSTRAP_TOKEN from this run's config
 * @param {string} p.baseUrl  public base URL (no trailing slash needed)
 * @param {boolean} p.hadPriorConfig  a configuration from an earlier run existed
 * @returns {{ kind: 'link', url: string }
 *   | { kind: 'read-live', template: string }
 *   | { kind: 'none' }}
 */
export function planSetupLink({ platformName, token, baseUrl, hadPriorConfig }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const template = `${base}/b3/bootstrap#setup_token=<BOOTSTRAP_TOKEN>`;
  if (!token || token === '[REDACTED]') return { kind: 'none' };
  if (platformName === 'Railway' && hadPriorConfig) return { kind: 'read-live', template };
  return { kind: 'link', url: `${base}/b3/bootstrap#setup_token=${token}` };
}
