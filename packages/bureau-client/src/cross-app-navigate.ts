/**
 * crossAppNavigate — SPA-boundary-aware navigation for the SDK.
 *
 * Every host SPA's `navigate` adapter is pushState + a synthetic
 * popstate: perfect for routes INSIDE that SPA, physically incapable of
 * loading a DIFFERENT app's bundle. An invite/summon/hunt that points
 * at another app (`/banter/… → /b3/…`) therefore used to update the URL
 * bar and render nothing — the destination app never loaded (Railway
 * invite testing, 2026-06-12).
 *
 * This wrapper is the single choke point through which every SDK
 * navigation flows (ring accept, summon join, hunt jump, force-invite
 * pull, bring follow): same-app targets go through the host adapter as
 * before; cross-app targets get a real document load.
 *
 * Every one of those targets comes from another user, relayed by
 * bureau-api. The only legitimate target is a page of this suite on this
 * origin, so the URL is first reduced to a same-origin path by
 * safeNavigateTarget (the same rule bureau-api applies before relaying);
 * anything else is dropped and nothing navigates.
 *
 * The "app" is the first path segment (`/b3/…` → `b3`), matching how
 * nginx mounts the suite's SPAs.
 */

import { toSuiteNavPath } from '@bigbluebam/shared';

export function firstPathSegment(pathname: string): string {
  return pathname.split('/').filter(Boolean)[0] ?? '';
}

/**
 * Reduce a server-relayed navigation URL to a same-origin path
 * (`/app/...?query#hash`), or null when it is not a page of one of this
 * suite's apps: any non-http(s) scheme, protocol-relative or backslash
 * forms, control characters, or a same-origin path outside the app mounts
 * (see toSuiteNavPath). An absolute http(s) URL keeps only its path,
 * query and fragment, so the result always stays on the current origin.
 */
export function safeNavigateTarget(rawUrl: unknown): string | null {
  return toSuiteNavPath(rawUrl);
}

export function crossAppNavigate(
  hostNavigate: (url: string) => void,
  rawUrl: string,
  // Injectable for tests — jsdom's window.location is non-configurable.
  assign: (url: string) => void = (url) => window.location.assign(url),
): void {
  const relative = safeNavigateTarget(rawUrl);
  if (!relative) return;

  // Crossing an SPA boundary: pushState can't load the other app's
  // bundle, so a full document load is the only correct move. The
  // destination SPA boots, its bureau-client mounts, presence
  // updates, and the docked box auto-joins the destination room.
  const targetPath = relative.split(/[?#]/, 1)[0] ?? '';
  if (firstPathSegment(targetPath) !== firstPathSegment(window.location.pathname)) {
    assign(relative);
    return;
  }

  // Same app: the host's router owns it (no reload, state preserved).
  hostNavigate(relative);
}
