// ---------------------------------------------------------------------------
// URL builders for deep-links into the Beacon SPA.
//
// Used by Bolt event payloads and anywhere else we need to hand a user
// (or an automation rule) a canonical link to a Beacon entry. The base URL
// is env.PUBLIC_URL (the bare site root) with the `/beacon` SPA mount appended.
// ---------------------------------------------------------------------------

import { env } from '../env.js';

function base(): string {
  return `${env.PUBLIC_URL.replace(/\/$/, '')}/beacon`;
}

/**
 * Deep-link to a Beacon entry. Pass the beacon's UUID for links that leave
 * the app (Bolt payloads, notifications): slugs are unique only inside one
 * org (migration 0409), so a slug link resolves in whichever org is active
 * when it is opened, while a UUID link always opens the same beacon.
 */
export function beaconUrl(slugOrId: string): string {
  return `${base()}/${slugOrId}`;
}
