// API key scope ladder. A browser session has no key scope (null) and is not
// limited by it; a key's scope must reach the level a route needs.
// requireScope (plugins/auth.ts) refuses a route with this rule, and code
// that only decides what to return (the share-link list) asks it directly.

export const SCOPE_HIERARCHY = ['read', 'read_write', 'admin'] as const;

/**
 * True when the caller has no API key scope (null), or one at least
 * `minScope`. Anything that is not a known scope reaches no level.
 */
export function hasApiKeyScope(apiKeyScope: string | null | undefined, minScope: string): boolean {
  if (apiKeyScope === null) return true;
  const scopeLevel = SCOPE_HIERARCHY.indexOf(apiKeyScope as (typeof SCOPE_HIERARCHY)[number]);
  const requiredLevel = SCOPE_HIERARCHY.indexOf(minScope as (typeof SCOPE_HIERARCHY)[number]);
  return scopeLevel >= requiredLevel;
}
