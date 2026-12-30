import { checkOutboundUrl } from '@bigbluebam/shared/outbound-url';

// ── Outbound URL validation ────────────────────────────────────────────
// Save-time check for URLs an automation action will request (BOLT-004,
// send_webhook). The rule lives in @bigbluebam/shared/outbound-url so Bolt
// and every other service refuse the same destinations; whatever performs
// the request must use safeFetch from that module. No operator exemption
// applies here: any rule author can set a send_webhook URL, so the check
// passes no `operatorExemption` purpose and reads no allowlist.

/**
 * Validates that a URL is a public internet destination.
 * Returns `{ safe: true }` or `{ safe: false, reason: string }`.
 */
export function validateExternalUrl(rawUrl: string): { safe: true } | { safe: false; reason: string } {
  const r = checkOutboundUrl(rawUrl);
  return r.ok ? { safe: true } : { safe: false, reason: r.reason };
}
