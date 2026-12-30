import { checkOutboundUrl } from '@bigbluebam/shared/outbound-url';

/**
 * Webhook URL validation for AGENTIC_TODO §20 Wave 5.
 *
 * Same destination rule as every other outbound request
 * (@bigbluebam/shared/outbound-url), plus https:// is REQUIRED when
 * NODE_ENV === 'production'. http:// stays permitted in development and
 * test so local harnesses can target plain-HTTP mock receivers; a receiver
 * on a private network is allowed only when an operator lists its hostname
 * in BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS (read for agent webhooks only).
 *
 * This is the save-time check. The worker's dispatcher applies the full
 * rule again at delivery time (DNS answers included) and never follows
 * redirects.
 */

export interface WebhookUrlValidationResult {
  safe: boolean;
  reason?: string;
}

export function validateWebhookUrl(
  rawUrl: string,
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
): WebhookUrlValidationResult {
  const r = checkOutboundUrl(rawUrl, { requireHttps: nodeEnv === 'production', operatorExemption: 'webhook' });
  if (!r.ok) {
    return {
      safe: false,
      reason: r.reason === 'Only https URLs are allowed' ? 'https:// is required in production' : r.reason,
    };
  }
  return { safe: true };
}
