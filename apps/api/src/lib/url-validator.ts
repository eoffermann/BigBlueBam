import { checkOutboundUrl, type OutboundUrlPolicy } from '@bigbluebam/shared/outbound-url';

// ── Outbound URL validation ────────────────────────────────────────────
// Save-time check for URLs the server will later request (Slack webhooks,
// LLM provider endpoints, system settings). The rule itself lives in
// @bigbluebam/shared/outbound-url so every service applies the same one;
// the request-time check (DNS answers, redirects) is safeFetch from the
// same module and is what the sinks use.

/**
 * Validates that a URL is a public internet destination.
 * Returns `{ safe: true }` or `{ safe: false, reason: string }`.
 *
 * Pass `{ operatorExemption: 'llm' }` only for LLM provider endpoints, so
 * hosts listed in BBB_OUTBOUND_ALLOWED_LLM_HOSTS are accepted there and
 * nowhere else.
 */
export function validateExternalUrl(
  rawUrl: string,
  policy: OutboundUrlPolicy = {},
): { safe: true } | { safe: false; reason: string } {
  const r = checkOutboundUrl(rawUrl, policy);
  return r.ok ? { safe: true } : { safe: false, reason: r.reason };
}
