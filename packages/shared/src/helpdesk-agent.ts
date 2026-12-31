/**
 * Who may work the helpdesk ticket queue of an org as staff: read every
 * customer ticket, see customer contact details and post replies that the
 * customer sees.
 *
 * This is the one rule. It is applied on every way in to the helpdesk agent
 * surface:
 *   - apps/api internal-helpdesk.routes.ts, before it forwards a request
 *     (GET /internal/helpdesk/queue, GET /tickets/:id,
 *     POST /tickets/:id/messages);
 *   - apps/helpdesk-api agent.routes.ts tryInternalProxyAuth, which
 *     re-derives every fact from the database instead of trusting the Bam
 *     API's word;
 *   - apps/helpdesk-api direct X-Agent-Key calls (agent.routes.ts
 *     requireAgentAuth, and lib/agent-auth.ts requireAgentAuth for the
 *     dedupe route), in the org the request acts in. A valid key proves who
 *     the caller is; it does not by itself make them an agent of that org.
 *
 * A user is a helpdesk agent in an org when they are active and:
 *   - a platform SuperUser (who may already view any org), or
 *   - an owner or admin of the org, or
 *   - a member of the org who holds a live per-agent helpdesk key (an
 *     unrevoked, unexpired helpdesk_agent_api_keys row, issued by an
 *     operator with `cli create-helpdesk-agent-key`). That key is the
 *     explicit helpdesk agent designation for ordinary members.
 * A helpdesk agent key is not tied to an org: helpdesk_agent_api_keys has no
 * org column, so a key makes its holder a helpdesk agent in every org where
 * they are a member (owner/admin need no key; viewer/guest never count).
 * Binding a key to one org needs an org_id column on that table (a
 * migration) and an org argument on the CLI; until then, issue a key only
 * to someone trusted with the queues of all their orgs.
 * Viewers and guests are never helpdesk agents, key or not. The org role is
 * the membership's role as membershipOrgRole (org-role.ts) resolves it: a
 * custom permission group (no built-in role) counts as `member`, and a
 * membership with no org-scope group row counts as `guest`. A null role
 * (the caller could not resolve one) also counts as `guest`. Any other role
 * string is refused.
 */
export interface HelpdeskAgentFacts {
  /** Platform SuperUser. */
  isSuperuser: boolean;
  /** Has a membership in the org (in an org that is not deleted). */
  isMember: boolean;
  /** The membership's org role (membershipOrgRole), or null when unknown. */
  orgRole: string | null;
  /** Holds at least one unrevoked, unexpired helpdesk agent key. */
  hasActiveAgentKey: boolean;
}

export const HELPDESK_AGENT_ADMIN_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

export function isHelpdeskAgent(facts: HelpdeskAgentFacts): boolean {
  if (facts.isSuperuser) return true;
  if (!facts.isMember) return false;
  const role = facts.orgRole ?? 'guest';
  if (HELPDESK_AGENT_ADMIN_ROLES.has(role)) return true;
  if (role === 'member') return facts.hasActiveAgentKey;
  return false;
}

/**
 * The message both services send when the rule refuses a caller. It points
 * at the platform operator because a helpdesk agent key is issued only with
 * `cli create-helpdesk-agent-key` on the server; org owners and admins have
 * no screen or API that issues one.
 */
export const HELPDESK_AGENT_REQUIRED_MESSAGE =
  'Only helpdesk agents can work support tickets. Org owners and admins are helpdesk agents; a member also needs a helpdesk agent key, which only a platform operator can issue.';
