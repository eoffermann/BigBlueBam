# Agent Conventions

Status: living document (Wave 2).
Audience: anyone building an agent runner that speaks to the BigBlueBam MCP
server or an agent-adjacent service on top of the platform.

This document collects the behavioural rules agents MUST follow so they do
not leak data, do not drift from the canonical entity vocabulary, and stay
legible to auditors and human operators. It is deliberately short; for
architectural context see `AGENTIC_TODO.md` and Section 26 of the design
document.

## 1. Visibility preflight - the `can_access` contract

**Rule.** Any agent that posts cross-app results into a shared surface MUST
preflight every cited entity through the visibility preflight tool for the
surface's intended audience, and MUST filter out anything that is not
allowed.

"Shared surface" here means any place where the cited entity will be seen
by someone other than the agent itself or its owning service account. In
practice this covers Banter channels, helpdesk ticket public replies,
Brief document comments, Beacon links inside published entries, and any
other place where "the asker" and "the citation audience" might differ.

**Tool.** `can_access(asker_user_id, entity_type, entity_id)` (MCP)
delegates to `POST /v1/visibility/can_access` on the Bam API. Response:

```json
{
  "data": {
    "allowed": true | false,
    "reason": "ok" | "not_found" | "cross_org" | "not_project_member" |
              "private_document_no_collaborator" | "bond_restricted_role_not_owner" |
              "beacon_private_not_owner" | "beacon_project_not_member" |
              "blueprint_private_no_collaborator" | "bin_private_not_owner" |
              "book_event_not_visible" | "bench_private_not_owner" |
              "helpdesk_agent_required" | "role_lacks_read_permission" |
              "unsupported_entity_type",
    "entity_org_id": "<uuid, when resolvable>"
  }
}
```

`role_lacks_read_permission`: the entity's own visibility rule would allow
it, but the asker fails the gate the entity's app enforces on its read
routes (for example a guest, which holds no Brief, Beacon, Board or Bond
permission, asking about an organization-visible document). The map of
entity type to read gate is
`apps/api/src/services/visibility-read-permission.ts`; it is the one place
that records which read permission each type's route enforces and whether
that route also holds the org-viewer floor. The check follows the route:

- `brief.document`, `beacon.entry`, `board.board`, `bond.deal`,
  `bond.contact`, `bond.company`, `book.event`, `bill.invoice`,
  `blank.form`, `bay.asset`: the asker must be an org viewer or higher in
  every enforcement mode, and its role must hold the read permission
  (`book.event.get`, `bill.invoice.get`, `blank.form.get`,
  `bay.asset.get`, ...) when `BBB_PERMISSIONS_ENFORCE=on`. A guest is
  refused even a public Blank form.
- `bin.asset`, `bin.folder`, `bearing.goal`, `bearing.kr`, `bolt.rule`,
  `blip.tracked_app`, `blip.saved_view`: the role (or an account override)
  must hold the read permission (`bin.asset.get`, `bin.folder.get`,
  `bearing.goal.get`, `bearing.key_result.get`, `bolt.automation.get`,
  `blip.app.read`, `blip.view.read`) when `BBB_PERMISSIONS_ENFORCE=on`, the
  same mode in which those satellites block. The built-in Guest role holds
  none of these.

The permission is resolved in the entity's org through the same resolver
the satellites use.

The answer is limited to the org the calling session or API key is acting
in. "Same org" in the table below means that org: an entity in any other
org returns `not_found`, even when the asker is also a member of that
other org. The asker must hold a membership (an `organization_memberships`
row) in the entity's org; the asker's home org (`users.org_id`) plays no
part.

Every non-`ok` reason means "do not surface". The reason code is for
telemetry (and, when applicable, for deciding whether to escalate to a
human operator with "I found something but could not cite it").

## 2. Canonical `entity_type` list

Only the following entity types have preflight coverage. Any other value
returns `allowed: false, reason: 'unsupported_entity_type'` (with a
`supported_entity_types` hint).

| entity_type          | physical table          | visibility rule (summary)                                                          |
| -------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `bam.task`           | `tasks`                 | project member, or org admin/owner                                                 |
| `bam.project`        | `projects`              | project member, or org admin/owner                                                 |
| `bam.sprint`         | `sprints`               | project member of the sprint's project, or org admin/owner                         |
| `helpdesk.ticket`    | `tickets` (helpdesk)    | in the ticket's org only: its project's org when `project_id` is set, otherwise its requester's org (`helpdesk_users.org_id`); anything else is `not_found`. There it is visible to helpdesk agents (owner, admin, SuperUser, or a member with an unrevoked, unexpired helpdesk agent key; viewers and guests never count as agents), to participants (a Bam user who posted on it as an agent, or the assignee of its linked task), and, when `project_id` is set, to any member of that project, whatever their role (a Viewer who is a project member still sees it). A denial in the ticket's org is `not_project_member` for a linked ticket and `not_found` for an unlinked one. Rule: `apps/api/src/services/helpdesk-ticket-access.ts`, shared with the unified activity feed |
| `bond.deal`          | `bond_deals`            | same org; for role member/viewer, also `owner_id === asker_user_id`                |
| `bond.contact`       | `bond_contacts`         | same org; for role member/viewer, also `owner_id === asker_user_id`                |
| `bond.company`       | `bond_companies`        | same org                                                                           |
| `brief.document`     | `brief_documents`       | mirrors `documentVisibilityPredicate` (org / private / project with collaborators) |
| `beacon.entry`       | `beacon_entries`        | mirrors Beacon graph visibility (Organization / Private owner / Project member)    |
| `blueprint.diagram`  | `blueprint_diagrams`    | mirrors blueprint-api read access: creator; private = collaborators only; project = project member, collaborator, or org admin/owner; organization = org |
| `blueprint.node`     | `blueprint_nodes`       | reachable iff its parent diagram is                                                |
| `banter.channel`     | `banter_channels`       | mirrors `requireChannelMember`: member-only; SuperUser bypass; archived hidden; non-member org admins NOT elevated |
| `banter.message`     | `banter_messages`       | inherits parent channel access; soft-deleted messages are `not_found`              |
| `bearing.goal`       | `bearing_goals`         | same org (Bearing has no per-goal visibility enum), and the role holds `bearing.goal.get` |
| `bearing.kr`         | `bearing_key_results`   | inherits parent goal access, and the role holds `bearing.key_result.get`           |
| `board.board`        | `boards`                | mirrors board `visibilityFilter` (organization / private+collaborator / project member) |
| `book.event`         | `book_events`           | the Book calendar rule (`@bigbluebam/shared` `book-calendar-visibility.ts`, the one book-api uses): the event's calendar is the asker's own or a shared type (team, project, bureau), or the asker created or attends the event; `book_event_not_visible` otherwise (org admins are not elevated). The role holds `book.event.get` and is viewer or higher |
| `bill.invoice`       | `bill_invoices`         | same org, and the role holds `bill.invoice.get` and is viewer or higher            |
| `blank.form`         | `blank_forms`           | visibility public / org / project (project member when `project_id` is set), and the role holds `blank.form.get` and is viewer or higher |
| `bolt.rule`          | `bolt_automations`      | same org (automations are org-level infrastructure), and the role holds `bolt.automation.get` |
| `bin.asset`          | `bin_assets`            | Bin §9.4 (private = creator; project = member or org admin/owner; organization = org), and the role holds `bin.asset.get` |
| `bin.folder`         | `bin_folders`           | same org; project member or org admin/owner when `project_id` is set; and the role holds `bin.folder.get` |
| `bay.asset`          | `bay_assets`            | same org; project member or org admin/owner when `project_id` is set; and the role holds `bay.asset.get` and is viewer or higher |
| `blip.tracked_app`   | `blip_tracked_apps`     | same org, and the role holds `blip.app.read`                                       |
| `blip.saved_view`    | `blip_saved_views`      | inherits parent tracked app's org, and the role holds `blip.view.read`             |
| `bench.dashboard`    | `bench_dashboards`      | the Bench dashboard rule (`@bigbluebam/shared` `bench-dashboard-visibility.ts`, the one bench-api uses): same org; a Private dashboard only to its creator, org owners and admins, and SuperUsers (`bench_private_not_owner` otherwise); Project and Organization dashboards to everyone in the org |
| `helpdesk.user`      | `helpdesk_users`        | a customer account: in its org only (a legacy row with no org is `not_found`), and only to helpdesk agents there (owner, admin, SuperUser, or a member with a live helpdesk agent key); `helpdesk_agent_required` otherwise |

The 11 rows from `banter.channel` to `bolt.rule` landed with the Banter Feed entity-type registration
(`docs/plans/banter-feed-design-document.md` §16), extending the original
Wave 2 set so the Feed's `can_access` gate admits cross-app entities instead
of denying-by-default. The `SUPPORTED_ENTITY_TYPES` export in
`apps/api/src/services/visibility.service.ts` remains the single source of
truth; this table is documentation that must be kept in lockstep with it.

## 3. Determining `asker_user_id`

The `asker_user_id` is the human whose visibility gates the surface, not
the agent's own service account.

- **Banter message replies.** The message author whose thread the agent is
  replying into.
- **Helpdesk ticket.** The `helpdesk_user_id` when it has been linked to
  a Bam user (via the helpdesk-user mapping); otherwise fall back to the
  assigned agent or the ticket's `created_by` if it was internally filed.
  Never cite on behalf of an unmapped external customer: they do not have
  Bam visibility and every preflight will deny.
- **Brief comment / suggestion.** The user who owns the comment thread the
  agent is annotating.
- **Bolt rule running "on behalf of" a user.** Use the `actor_id` on the
  triggering event if it is a human; otherwise the agent is running
  without a human asker and MUST NOT cite any private entity.
- **Scheduled digest / cron-style post.** No asker. Cite only
  `visibility='Organization'` (or equivalent "public inside this org")
  entities, and run a preflight against a synthetic "least-privileged"
  member of the org to confirm.

When in doubt, err on the side of using the strictest asker you can
justify. Citing more than the audience is allowed to see is a leak.

**Naming an asker only narrows.** Any caller may set `asker_user_id` to
another member of its active org, including a Bolt rule whose run
credentials are its author's key and whose asker is the event's actor.
Routes that return content built from what the asker can see return only
what BOTH the caller and the asker can see, so naming someone never shows
the caller anything it could not read itself. `can_access` itself
(`POST /v1/visibility/can_access`) works this way: when `asker_user_id` is
not the caller, the answer is `allowed` only if the caller and the asker
can both see the entity, and an entity the caller cannot see comes back as
`not_found` (no asker reason, no `entity_org_id`), so naming an asker is
not a way to learn whether something exists. When the caller can see the
entity and the asker cannot, the asker's reason is returned. The internal
`POST /internal/visibility/can-access` route used by bolt-api, bureau-api
and the worker is unchanged: those services choose the asker server-side.
`search_everything` (the
caller's own search, filtered by `can_access` for `as_user_id`) and
`POST /v1/expertise/for-topic` / `expertise_for_topic` (each row checked
for the caller and for the asker; Bam tasks only from projects both are
members of, a SuperUser's side org-wide) work this way. An agent or
service account acting for a human therefore sees at most the smaller
of its own view and the human's.

## 4. Handling `unsupported_entity_type`

If the preflight returns `reason: 'unsupported_entity_type'` the agent
MUST NOT surface the entity until a preflight branch exists for that
type. Treat the absence of a rule as "deny by default".

This rule applies recursively: if a composite result (for example a
cross-app search hit) includes any unsupported entity type, drop that
hit rather than returning a partially-filtered list without announcing
what was dropped.

## 5. Delegated scope tokens (Wave 3 sketch)

Wave 2 ships only the preflight. Wave 3 will add a delegated-scope model:
an agent invoked on behalf of a human may mint a short-lived token that
is scoped to the asker's effective visibility, then run the surfacing
query through that token so RLS enforces the filter without requiring the
agent to call `can_access` per entity.

Design not finalized; tracked in `AGENTIC_TODO.md` §11 and §12. Until the
delegated-token flow lands, the preflight is mandatory.

## 6. HITL (human-in-the-loop) inbox routing

Agent-authored proposals that require human approval (Wave 2 Section 9)
will land in a unified Approvals UI at `/b3/approvals`. Agents that need
confirmation before a destructive action MUST use the proposal surface
rather than inventing their own approval channel, so humans see one list
instead of several.

The existing `confirm_action` MCP tool (the 60-second token dance) is the
low-latency path for in-conversation confirmations; it stays. The
`/b3/approvals` surface is for proposals that outlive a conversation or
that a human other than the asker needs to approve.

## 7. Audit expectations

- `can_access` denials triggered by an agent on behalf of a different
  human (asker_user_id differs from the caller's user id) are logged to
  `activity_log` with action `visibility.preflight_denied`. Agents do
  NOT need to log this themselves; the API route does it.
- Agents SHOULD call `agent_heartbeat` at least once per minute while
  running, and `agent_self_report` at the end of each logical run, so the
  `agent_runners` and `activity_log` audit trail stays populated.
- Per AGENTIC_TODO §10, every `activity_log` row has
  `actor_type ∈ {human, agent, service}` which is populated
  automatically from `users.kind`. Agents do not need to stamp
  `actor_type` manually unless they want to.

## 8. Related references

- `AGENTIC_TODO.md` - the capability-vs-tool gap analysis, including this
  section (§11).
- `apps/api/src/services/visibility.service.ts` - authoritative preflight
  logic. The `SUPPORTED_ENTITY_TYPES` export is the single source of
  truth for the allowlist above.
- `apps/mcp-server/src/tools/visibility-tools.ts` - MCP tool wrapper.
- `apps/brief-api/src/services/document.service.ts::documentVisibilityPredicate`
  and
  `apps/beacon-api/src/services/graph.service.ts` - the per-app
  predicates that the preflight mirrors. Keep the preflight service in
  lockstep when those rules change.
