/**
 * Who may author automations and who may see what they ran on.
 *
 * This is the one place that encodes those two rules for bolt-api. Every
 * route that creates, changes or reads the run history of an automation
 * calls into it, and the checks here are explicit role checks that hold
 * whether or not the permissions resolver (BBB_PERMISSIONS_ENFORCE) blocks.
 *
 *   Authoring (create, duplicate, instantiate a template, edit):
 *     members, admins and owners of the org, and SuperUsers. Viewers and
 *     guests never author automations; an automation subscribes to org
 *     events, so authoring one is a member-level capability.
 *
 *   Run history (executions, their trigger events and step results, the
 *   event trace): the automation's owner (created_by), the person its
 *   actions run as (actions_updated_by, else the owner), org admins and
 *   owners, and SuperUsers. An owner or author who has since become a
 *   viewer or guest loses access along with authoring rights.
 *
 *   The org-wide execution list (GET /executions) is open to viewers as
 *   well, as the bolt.execution.list grant says (guests stay refused). It
 *   is narrowed by the run-history rule above, so a viewer's list holds
 *   no runs.
 *
 *   Run content (the trigger event copy, condition values read from it, and
 *   step parameters and responses): only the owner and the person the
 *   actions run as. Org admins and SuperUsers who are neither see the runs
 *   with that content left out (canSeeRunContent, lib/run-content.ts).
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type SQL } from 'drizzle-orm';
import { boltAutomations } from '../db/schema/index.js';

export interface AccessUser {
  id: string;
  role: string;
  is_superuser: boolean;
}

const AUTHOR_ROLES: ReadonlySet<string> = new Set(['member', 'admin', 'owner']);

/** Roles that may call the org-wide execution list (bolt.execution.list). */
const RUN_LIST_ROLES: ReadonlySet<string> = new Set(['viewer', 'member', 'admin', 'owner']);

/** Org admins and owners, and SuperUsers. */
export function isOrgAdmin(user: AccessUser): boolean {
  return user.is_superuser || user.role === 'admin' || user.role === 'owner';
}

/** Members and above (and SuperUsers) may author automations. */
export function canAuthorAutomations(user: AccessUser): boolean {
  return user.is_superuser || AUTHOR_ROLES.has(user.role);
}

/**
 * Viewers and above (and SuperUsers) may call the org-wide execution list.
 * What it returns is still narrowed by automationRunsVisibleTo.
 */
export function canListRunHistory(user: AccessUser): boolean {
  return user.is_superuser || RUN_LIST_ROLES.has(user.role);
}

/** Whether `user` may see the run history of `automation`. */
export function canSeeAutomationRuns(
  user: AccessUser,
  automation: { created_by: string; actions_updated_by: string | null },
): boolean {
  if (isOrgAdmin(user)) return true;
  if (!canAuthorAutomations(user)) return false;
  if (user.id === automation.created_by) return true;
  return user.id === (automation.actions_updated_by ?? automation.created_by);
}

/**
 * Whether `user` may see the content a run holds: the copy of its
 * triggering event, the values its conditions read from that event, and
 * each step's resolved parameters and tool response.
 *
 * Ingest only runs an automation for events its owner and the person its
 * actions run as may both read (services/event-visibility.ts), so that
 * content is theirs to see. It can include their own DMs and private
 * channels, which an org admin who is not in them may not read, so org
 * admins and SuperUsers who are neither person see each run with the
 * content left out (see lib/run-content.ts). Call this only after
 * canSeeAutomationRuns has allowed the run itself.
 */
export function canSeeRunContent(
  user: AccessUser,
  automation: { created_by: string; actions_updated_by: string | null },
): boolean {
  if (user.id === automation.created_by) return true;
  return user.id === (automation.actions_updated_by ?? automation.created_by);
}

/**
 * SQL form of canSeeAutomationRuns for list queries that join
 * bolt_automations. Returns undefined when the user sees every automation
 * in the org (no extra filter needed).
 */
export function automationRunsVisibleTo(user: AccessUser): SQL | undefined {
  if (isOrgAdmin(user)) return undefined;
  if (!canAuthorAutomations(user)) return sql`false`;
  return sql`(${boltAutomations.created_by} = ${user.id} OR COALESCE(${boltAutomations.actions_updated_by}, ${boltAutomations.created_by}) = ${user.id})`;
}

/** The signed-in user as an AccessUser. */
export function accessUserOf(request: FastifyRequest): AccessUser {
  const u = request.user!;
  return { id: u.id, role: u.role, is_superuser: u.is_superuser };
}

function forbidden(request: FastifyRequest, reply: FastifyReply, message: string) {
  return reply.status(403).send({
    error: {
      code: 'FORBIDDEN',
      message,
      details: [],
      request_id: request.id,
    },
  });
}

/**
 * preHandler: the caller must be allowed to author automations. Place it
 * right after requireAuth so viewers and guests are refused before any
 * automation is loaded.
 */
export function requireAutomationAuthor() {
  return async function checkAutomationAuthor(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }
    if (!canAuthorAutomations(accessUserOf(request))) {
      return forbidden(request, reply, 'Viewers and guests cannot create or change automations.');
    }
  };
}

/**
 * preHandler: the caller's role must allow seeing run history at all
 * (members and above). Per-automation narrowing happens in the handler or
 * service with canSeeAutomationRuns / automationRunsVisibleTo.
 */
export function requireRunHistoryRole() {
  return async function checkRunHistoryRole(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }
    if (!canAuthorAutomations(accessUserOf(request))) {
      return forbidden(request, reply, 'Viewers and guests cannot see automation run history.');
    }
  };
}

/**
 * preHandler for the org-wide execution list: viewers and above. Guests are
 * refused here whether or not the permissions resolver blocks. The service
 * narrows the list with automationRunsVisibleTo.
 */
export function requireRunListRole() {
  return async function checkRunListRole(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
          details: [],
          request_id: request.id,
        },
      });
    }
    if (!canListRunHistory(accessUserOf(request))) {
      return forbidden(request, reply, 'Guests cannot see automation run history.');
    }
  };
}

/**
 * preHandler for routes that already loaded `request.automation` (via
 * requireAutomationAccess): the caller must be allowed to see its runs.
 */
export function requireAutomationRunsAccess() {
  return async function checkAutomationRunsAccess(request: FastifyRequest, reply: FastifyReply) {
    const automation = (request as { automation?: { created_by: string; actions_updated_by?: string | null } })
      .automation;
    if (!request.user || !automation) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'Automation not found',
          details: [],
          request_id: request.id,
        },
      });
    }
    const allowed = canSeeAutomationRuns(accessUserOf(request), {
      created_by: automation.created_by,
      actions_updated_by: automation.actions_updated_by ?? null,
    });
    if (!allowed) {
      return forbidden(
        request,
        reply,
        "Only the automation's owner, the person it runs as, or an org admin can see its run history.",
      );
    }
  };
}
