/**
 * Who may see a helpdesk ticket: the facts both the visibility service
 * (visibility.service.ts preflightHelpdeskTicket, single and bulk checks)
 * and the unified activity gate (activity-unified.service.ts) read, as SQL
 * fragments so the two cannot drift.
 *
 * The rule:
 *   - The ticket's org is its project's org when it is linked to a project,
 *     otherwise its requester's org (tickets.helpdesk_user_id ->
 *     helpdesk_users.org_id). A ticket whose org cannot be told (a legacy
 *     requester with no org) is in no org. The asker must be a member of
 *     that org (or a SuperUser viewing it); anything else is not_found.
 *   - Within that org it is visible to:
 *       * helpdesk agents of the org (packages/shared helpdesk-agent.ts:
 *         owner, admin, SuperUser, or a member holding a live helpdesk
 *         agent key issued for that org; a key for another org does not
 *         count; require-helpdesk-agent.ts liveHelpdeskAgentKeySql);
 *       * participants of role member or above in the org: a Bam user who
 *         has posted on the ticket as an agent (ticket_messages author_type
 *         'agent'), or the assignee of the Bam task the ticket is linked to
 *         (tickets carry no assignee of their own). A Viewer or Guest never
 *         qualifies this way;
 *       * for a ticket linked to a project, members of that project (any
 *         role, Viewers included, as before).
 *
 * There is no requester mapping to a Bam user (helpdesk_users has no Bam
 * user column, so a customer is never the Bam asker) and no ticket watcher
 * or follower table, so neither appears here.
 */
import { sql, type SQL } from 'drizzle-orm';

/**
 * The ticket's org. Expects `t` (tickets), `<p>` (projects LEFT JOINed on
 * t.project_id) and `<hu>` (helpdesk_users LEFT JOINed on
 * t.helpdesk_user_id) in scope.
 */
export function ticketOrgSql(p = 'p', hu = 'hu'): SQL {
  return sql.raw(`(CASE WHEN t.project_id IS NOT NULL THEN ${p}.org_id ELSE ${hu}.org_id END)`);
}

/** The FROM clause ticketOrgSql expects, for ticket alias `t`. */
export function ticketFromSql(p = 'p', hu = 'hu'): SQL {
  return sql.raw(
    `tickets t LEFT JOIN projects ${p} ON ${p}.id = t.project_id LEFT JOIN helpdesk_users ${hu} ON ${hu}.id = t.helpdesk_user_id`,
  );
}

/**
 * SQL boolean: `userId`'s role in org `orgSql` is member or above, read as
 * membershipOrgRole (@bigbluebam/shared) reads it: the user has an org-scope
 * group row whose group is a custom group (no built-in role, counts as
 * member) or a built-in group other than Viewer and Guest. No group row at
 * all counts as guest, so it is false. Callers check the org membership
 * itself separately.
 */
export function notViewerOrGuestSql(userId: string, orgSql: SQL): SQL {
  return sql`EXISTS (
      SELECT 1 FROM account_group_memberships fagm
        JOIN permission_groups fpg ON fpg.id = fagm.group_id
       WHERE fagm.user_id = ${userId}
         AND fagm.scope_type = 'org'
         AND fagm.scope_id = ${orgSql}
         AND (fpg.legacy_role IS NULL OR fpg.legacy_role NOT IN ('viewer', 'guest'))
    )`;
}

/**
 * SQL boolean: `userId` is a participant of ticket `t` (posted on it as an
 * agent, or assigned its linked task) AND holds the role member or above in
 * the ticket's org. The floor keeps a Viewer or Guest (including a former
 * agent demoted to one, or a Guest someone assigned the linked task) from
 * reaching the ticket and its attachment links this way; a member who lost
 * agent status keeps the tickets they took part in. SuperUsers, owners and
 * admins reach every ticket of the org as helpdesk agents anyway.
 */
export function ticketParticipantSql(userId: string, p = 'p', hu = 'hu'): SQL {
  return sql`(
    (
      EXISTS (
        SELECT 1 FROM ticket_messages tm
         WHERE tm.ticket_id = t.id
           AND tm.author_type = 'agent'
           AND tm.author_id = ${userId}
      )
      OR EXISTS (
        SELECT 1 FROM tasks tt
         WHERE tt.id = t.task_id
           AND tt.assignee_id = ${userId}
      )
    )
    AND ${notViewerOrGuestSql(userId, ticketOrgSql(p, hu))}
  )`;
}

/** SQL boolean: `userId` is a member of the project ticket `t` is linked to. */
export function ticketProjectMemberSql(userId: string): SQL {
  return sql`(
    t.project_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM project_memberships tpm
       WHERE tpm.project_id = t.project_id
         AND tpm.user_id = ${userId}
    )
  )`;
}
