/**
 * Headers for any call to the voice agent other than GET /health. The voice
 * agent refuses every other route without the shared internal secret in
 * X-Internal-Secret (apps/voice-agent/src/internal_auth.py): 401 without
 * it, 503 when the voice agent has none configured.
 *
 * Reads process.env directly (the same value env.ts validates) so that
 * admin.routes.ts can use it without loading env.ts.
 */
export function voiceAgentHeaders(): Record<string, string> {
  const secret = process.env.INTERNAL_SERVICE_SECRET ?? '';
  return secret
    ? { 'Content-Type': 'application/json', 'X-Internal-Secret': secret }
    : { 'Content-Type': 'application/json' };
}
