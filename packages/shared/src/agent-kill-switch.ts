/**
 * The agent kill switch (agent_policies.enabled = false) for every service
 * that accepts bbam_ API keys: the Bam api and each product api.
 *
 * An org admin who disables an agent expects it to stop everywhere, not only
 * in the MCP tool wrapper. So each auth plugin's API-key path reads the
 * key holder's agent_policies row (one EXISTS subquery on the candidate
 * lookup) and refuses the key with this 403 when the policy is disabled.
 * Only agent and service accounts have policy rows, so human keys are never
 * affected.
 *
 * Places that apply it (keep this list in sync):
 *   apps/api/src/plugins/auth.ts, apps/api/src/routes/ical.routes.ts,
 *   apps/helpdesk-api/src/lib/agent-auth.ts, apps/helpdesk-api/src/routes/agent.routes.ts
 *   (helpdesk agent keys answer 401 instead), and apps/<product>-api/src/plugins/auth.ts
 *   for banter, bay, beacon, bearing, bench, bill, bin, blank, blast, blip,
 *   blueprint, board, bolt, bond, book, brief and bureau.
 */

export const AGENT_DISABLED_CODE = 'AGENT_DISABLED';

/** The 403 body for an API key whose agent an org admin has disabled. */
export function agentDisabledBody(requestId: string) {
  return {
    error: {
      code: AGENT_DISABLED_CODE,
      message: 'This agent has been disabled by an org admin',
      details: [],
      request_id: requestId,
    },
  };
}
