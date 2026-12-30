# Bolt - Workflow automation for the BigBlueBam suite

> Bolt watches for events across the BigBlueBam apps and reacts to them automatically. When something happens in one app (a task is created, a deal goes stale, a ticket breaches its SLA), Bolt runs a rule you defined and carries out one or more actions. Reach for it when you want work to happen without a person clicking a button.

## Overview

Bolt is the suite's event-driven automation engine, and its event hub. You build an **automation** (also called a rule) out of three parts: a **trigger** (the event to watch for), optional **conditions** (extra tests the event must pass), and an ordered list of **actions** (what to do when it fires). The shape is "WHEN this happens, IF these conditions hold, THEN run these steps."

Other BigBlueBam apps publish events as people work: Bam emits task and sprint events, Bond emits deal events, Helpdesk emits ticket events, and so on. Every one of those apps reports its events to Bolt through a shared helper, so Bolt is the single place where the suite's activity converges. Bolt matches each event against your enabled automations and runs the matching rules. Each action is an MCP tool call (for example "create a task in Bam" or "send a webhook"), so Bolt can act inside any app in the suite without you wiring up integrations by hand.

Every run is recorded as an **execution** with per-action steps, so you can see exactly what fired, what passed, what failed, and why. You can browse runs for a single automation or, in the Execution Log, for all the automations you own (org admins see every automation's runs), and you can trace one ingested event through every rule it touched.

This document describes what the Bolt web app actually does today. Where a capability exists only through the API or an MCP tool and is not wired into the in-app UI, that is called out so you do not go looking for a button that is not there.

### Key concepts

- **Automation (rule)** - the top-level object: a trigger, optional conditions, an ordered list of actions, and limit settings. The UI calls these "Automations".
- **Trigger** - what starts an automation. It has a **Trigger Source** (the app that emits the event, such as Bam or Bond) and an **Event Type** (the bare event name, such as `task.created`). A trigger can also carry an optional filter.
- **Event source** - the emitting app, stored alongside the bare event name. Bolt uses bare-name-plus-explicit-source naming, so the event is `deal.rotting` with `bond` as a separate source field, not `bond.deal.rotting`. The trigger dropdowns offer 14 sources: Bam, Banter, Beacon, Brief, Helpdesk, Schedule, Bond, Blast, Board, Bench, Bearing, Bill, Book, and Blank.
- **Trigger filter** - an optional set of equality rules (key matches value) checked against the raw event payload before the automation fires.
- **Condition** - an extra test on the event: a field, an operator, and a value, grouped with AND or OR logic. Conditions gate the whole automation; if they are not met, the run is skipped. There are 13 operators (equals, not_equals, contains, not_contains, starts_with, ends_with, greater_than, less_than, is_empty, is_not_empty, in, not_in, matches_regex). Fields that read the event body must be prefixed `event.` (for example `event.task.priority`).
- **Action** - one step Bolt runs when the automation fires. Each action calls an allowlisted MCP tool with parameters you supply. Actions run in order; this is a linear list, not a branching flow (see the note under Actions).
- **On Error** - per-action behavior when a step fails: **Stop** (halt the run), **Continue** (run the rest anyway), or **Retry** (retry up to the Retry Count).
- **Templating** - action parameters can interpolate values from the event with `{{ event.* }}`, the actor with `{{ actor.id }}` / `{{ actor.type }}`, automation metadata with `{{ automation.* }}`, the current time with `{{ now }}`, and a prior step's result with `{{ step[N].result.* }}`. There is no `{{ actor.name }}` and no top-level `{{ org.* }}`.
- **Execution** - one run of one automation against one event. Its status is one of: **Running**, **Success**, **Partial** (some steps failed but all ran), **Failed** (halted early), or **Skipped** (a guard or condition prevented it). A skipped run records a reason such as cooldown active, rate limited, or conditions not met.
- **Execution step** - one action attempt inside an execution, with its own status: success, failed, or skipped.
- **Template** - a pre-built automation blueprint you can instantiate and customize. Bolt ships 16 templates.
- **Schedule trigger** - the `Schedule` source fires automations on a cron schedule (`cron.fired`) rather than off another app's event.
- **Limits** - per-automation guards: **Max Executions / Hour** (1 to 1000 in the UI, default 60) and **Cooldown (seconds)** (0 to 3600, default 0). There is also an internal max chain depth that prevents automations from triggering each other in an endless loop.

### Where to find it

Bolt lives at `/bolt/`. Open it from the suite app switcher, or go straight to the URL.

Prerequisites:

- You must be signed in to BigBlueBam. Bolt has no login of its own. If you are not signed in, it shows "Please log in to BigBlueBam first to access Bolt." with a "Go to BigBlueBam Login" link that sends you to `/b3/`.
- Bolt is org-scoped. The automations, templates, and executions you see belong to your active organization.
- For an automation to actually fire, the originating app must publish its events, and the background worker and MCP server must be running. Building and saving rules works on its own, but live execution depends on those services.
- Members, admins and owners create and change automations and see run history. Viewers and guests can browse the automation list and templates, but cannot create automations (the **New Automation**, **Duplicate** and **Use Template** buttons are hidden for them) and do not see run history.
- An automation only runs on events its owner, and the person its actions run as, may both read. A rule on Banter messages, for example, never runs on a private channel or DM that either of them is not in, and nothing is recorded for those events.

The sidebar nav has three items: **Automations** (the home list), **Executions** (the Execution Log; hidden for viewers and guests), and **Templates** (the template gallery). A project scope selector sits in the chrome and defaults to **All Projects**; it scopes the automation list and the stat cards. Press the `?` key anywhere in Bolt to open the in-app Help viewer.

## Feature reference

### Automations home

The home page (`/`) lists your automations and summarizes them. The heading reads "Automations" with the subtitle "Create trigger-condition-action workflows to automate your work."

To browse and filter automations:

1. Open **Automations** from the sidebar (the lightning / Zap icon).
2. Read the three stat cards at the top: **Total Automations**, **Enabled**, and **Disabled**.
3. Use the "Search automations..." box to filter by name.
4. Click a source chip ("All", then Bam, Banter, Beacon, Brief, Helpdesk, Schedule, Bond, Blast, Board, Bench, Bearing, Bill, Book, Blank) to show only automations on that trigger source.
5. Use the **Enabled** and **Disabled** toggles to filter by state.
6. Each automation card shows its name, a source badge, the trigger event, the description, "Last run", and an "Actions" count. If you have none yet, the list reads "No automations found".

The home list, stats, and filters are shown in the screenshot below.

![Automations home - stat cards, source filter chips, and the automation list](screenshots/light/01-automations.png)

### Enabling and disabling an automation

Each card carries a power toggle so you can turn a rule on or off without opening it. Disabled automations never fire.

To toggle an automation from the home list:

1. On the automation's card, click the power toggle (its tooltip reads "Enable" when off and "Disable" when on).
2. The card updates in place and the **Enabled** / **Disabled** stat cards adjust.

You can also set the state from inside the editor with the **Enabled** toggle in the Settings sidebar, or save directly to enabled with **Save & Enable** (see the editor below).

### Creating and editing an automation

The editor (`/new` for a new rule, `/automations/:id` for an existing one) is where you define the trigger, conditions, actions, and limits. It has two modes, **Simple** and **Visual**, switched with the toggle near the top. There is no separate automation-detail page; opening a card from the home list takes you into the editor, which doubles as the detail view.

To start a new automation:

1. On the **Automations** home page, click **New Automation** (the Plus button; members, admins and owners only). You land in the editor in Simple mode.
2. Type a name into the "Automation name..." field at the top, and optionally a description in "Add a description...".

The editor with its WHEN / IF / THEN sections and the Settings sidebar is shown below.

![Automation editor - the WHEN, IF, and THEN sections and the Settings sidebar](screenshots/light/02-editor.png)

Opening an existing automation from a home-list card lands you in the same editor, pre-filled with that rule's trigger, conditions, and actions.

![Automation detail - an existing rule opened in the editor from a home-list card](screenshots/light/03-automation-detail.png)

#### Simple mode

Simple mode lays the rule out as three stacked sections: **WHEN - Trigger** (blue), **IF - Conditions** (amber, optional), and **THEN - Actions** (green).

To set the trigger:

1. In the **WHEN - Trigger** section, choose a **Trigger Source** from the dropdown.
2. Choose an **Event Type**. Each option shows the event name and a short description.
3. If you picked the **Schedule** source, a **Schedule** editor appears. Use its Presets, Custom, or Advanced tabs (11 presets, a day-of-week picker, and a timezone) to build the cron schedule; the editor shows a plain-English description of when it will run.
4. To narrow which events match, click "Add trigger filter" and add equality rules. The link then reads "Filter (N rules)".

To add conditions (optional):

1. In the **IF - Conditions** section, click **Add Condition**. With no conditions the section reads "Always run".
2. For each row, set the logic toggle (the first reads "Where", later rows toggle AND / OR), pick a **field**, choose an **operator** (the operator list is filtered to the field's type and uses friendly labels), and enter a **value**.
3. Remove a condition with its remove control. Conditions gate the whole automation: if they fail, the run is skipped.

To add actions:

1. In the **THEN - Actions** section, click **Add Action**. You must add at least one ("Add at least one action to define what happens.").
2. For each action (numbered #N), pick a tool from the action select. Tools are grouped by source and each option shows the tool's description.
3. Fill in the **Parameters**. Required parameters are marked with "*". Some are enum or boolean selects; text parameters accept `{{ }}` templates. Click "Add optional parameter (N available)" to expose optional ones.
4. To control failure handling, click "Show advanced" and set **On Error** (Stop, Continue, or Retry) and a **Retry Count**.
5. Actions run top to bottom in the order listed.

Note on flow: Bolt runs actions as a single linear ordered list. Conditions decide whether the whole automation runs; they do not branch to different actions. Despite any "branching" language in older marketing, there are no per-edge branches. Variable interpolation between steps is real: a later action can reference an earlier one with `{{ step[N].result.* }}`.

#### Visual mode

Visual mode shows the same automation as a node graph on a canvas. Switching from Simple to Visual builds a graph from your current form state (or loads the saved graph if one exists).

To use Visual mode:

1. Click **Visual** on the mode toggle.
2. Add nodes from the palette: **Trigger**, **Condition**, and **Action**. Only one trigger is allowed.
3. Select a node to configure it in the Node inspector on the side. With nothing selected it reads "Select a node on the canvas to configure it."
4. Press `?` on the canvas to see the shortcuts: Delete or Backspace to remove, Escape to deselect, Ctrl+A to select all, scroll to zoom, and drag to pan.
5. Switch back to **Simple** at any time. If you have unsaved graph changes, Bolt warns "Unsaved graph changes may be lost. Switch to Simple mode?" before discarding them.

Note: Bolt compiles the graph down to the same linear ordered action list as Simple mode when it saves, so non-linear arrangements are flattened.

#### Settings sidebar

The right sidebar holds the rule's limits and the save controls.

1. **Enabled** - toggle whether the automation is active.
2. **Max Executions / Hour** - cap how many times this rule may run per hour (default 60; 1 to 1000).
3. **Cooldown (seconds)** - minimum gap between runs (default 0; 0 to 3600).
4. The **Summary** card restates the configured trigger, condition count, and action count.
5. **Save Draft** saves without enabling. **Save & Enable** saves and turns the rule on.

If the form has problems, a banner reads "Please fix the following errors before saving:" and lists each issue; fix them and save again.

### Test Run

The editor shows a **Test Run** button in the Settings sidebar for an already-saved automation (it does not appear while creating a new one). It evaluates the automation's conditions against a sample event without running any actions.

To use it:

1. Open a saved automation in the editor.
2. Click **Test Run** in the Settings sidebar. Bolt sends a simulated event, seeded from the trigger filter when you have one, to the test endpoint.
3. Read the result box that appears under the button. A green box means the conditions passed (the actions would run on a real event); an amber box means they did not. The box shows a human-readable summary message.

The test only evaluates conditions; it never executes actions. To confirm an automation's actions actually run, enable it and inspect the resulting runs in the Execution Log. Agents can run the same conditions-only dry run with the `bolt_test` MCP tool, passing an explicit simulated event (see Working with AI agents).

### Duplicating an automation

Duplicating clones a rule so you can adapt it without touching the original.

To duplicate from the home list:

1. On the automation's card, open the more-menu (the three-dot menu).
2. Click **Duplicate**. Bolt creates a copy named "<name> (copy)" that starts **disabled**, so it cannot fire until you review and enable it.

### Deleting an automation

To delete a rule:

1. On its card, open the more-menu and click **Delete**.
2. Confirm in the browser prompt. Deleting removes the automation and its conditions, actions, executions, and version history.

### Per-automation executions

Each automation has its own run history. It is shown to the automation's owner, the person it runs as, and org admins. Anyone else who opens it sees "Only the automation's owner, the person it runs as, or an org admin can see its run history."

To view one automation's runs:

1. On its card, open the more-menu and click **View Executions** (or open it from the editor).
2. The page heading reads "<name> - Executions" with a "Back to <name>" link and the subtitle "Execution history for this automation."
3. Filter with the status chips: All, Success, Failed, Partial, Running, Skipped.
4. The table lists Status, Duration, Conditions Met, Error, and Started. Click a row to open the execution detail.

### Execution Log

The Execution Log (`/executions`) shows the runs of the automations you own or that run as you. Org admins and owners see every automation's runs in the organization. The sidebar does not show the Execution Log to viewers and guests. A viewer who opens `/executions` directly sees an empty log, because viewers do not own automations. A guest who opens it sees "Guests cannot see automation run history."

To monitor runs:

1. Open **Executions** from the sidebar (the Activity icon). The heading reads "Execution Log" with the subtitle "Runs of the automations you own or that run as you. Org admins see every automation's runs."
2. Filter with the status chips. When more than one automation has run, an "All automations" dropdown lets you narrow to a single rule.
3. The table lists Automation, Status, Duration, Conditions Met, and Started. Click a row to open the execution detail.

The log is shown below.

![Execution log - the table of automation runs](screenshots/light/04-executions.png)

### Execution detail

The execution detail page (`/executions/:id`) shows everything about a single run: what triggered it, whether its conditions passed, and what each step did.

To inspect a run:

1. Click any row in the Execution Log or a per-automation execution list.
2. The page heading is the automation's name, with a "Back to Executions" link and a status badge.
3. The summary cards show Duration, Conditions Met, Steps, and Completed.
4. If the run failed, an Error block explains why.
5. The "Trigger Event" panel shows the raw event JSON, and "Condition Evaluation" shows how each condition was scored.
6. The "Execution Steps" timeline lists each action attempt in order with its result.

An automation's actions run as the person who last saved its trigger, conditions or actions, with that person's access, so a step's parameters and response can contain things other people cannot see. The trigger event can too: a rule on Banter messages records the owner's own DMs and private channels. So the event content, the values conditions read from it, and each step's parameters and response are shown only to the automation's owner and the person it runs as. An org admin who is neither sees the run's status, timing, which conditions passed or failed, and each step's tool, status, error and duration, with the notes "The event content, the values conditions read from it, and step details are shown only to the automation's owner and the person it runs as." and "Step details are shown only to the automation's owner and the person it runs as." Renaming, enabling or disabling an automation does not change who it runs as. If that person is deactivated or leaves the org, the run fails with a message saying so, and saving the automation again makes it run as you.

### Retrying a failed run

A failed or partial run can be re-queued from its detail page.

To retry:

1. Open the run's execution detail.
2. Click **Retry** (it appears only for runs whose status is Failed or Partial).
3. Bolt queues a fresh run. Retries count against the automation's hourly limit, so if you are over the cap the retry is rejected as rate limited.

### Templates

Templates are pre-built automations you can instantiate and then customize. Bolt ships 16 of them.

To start from a template:

1. Open **Templates** from the sidebar (the LayoutTemplate icon). The heading reads "Templates" with the subtitle "Start with a pre-built automation template and customize it."
2. Each card shows a source badge, the template name, a description, and the trigger event.
3. Click **Use Template**. Bolt instantiates the template and drops you into the editor to adjust and save it.

The template gallery is shown below.

![Template gallery - the grid of pre-built templates, each with a source badge and Use Template button](screenshots/light/05-templates.png)

Note that some templates are starting points rather than turnkey rules. A few are labeled "(requires agent)" and wire a working notify step but leave the cross-app part (for example creating an invoice from a closed deal) for an AI agent to complete. Others need a value only you can supply (a cron schedule, a project and phase for a created task). Read each template's actions after instantiating and fill in anything marked required before you enable it.

### Working with AI agents

Bolt is built so an AI agent can author and operate automations the same way a person does, and so agents can serve as the execution substrate for the rules themselves. Bolt is also the suite's event hub: every app reports its activity here, which makes Bolt the natural place for an agent to observe what is happening across BigBlueBam.

Bolt exposes 26 MCP tools: 24 in the core Bolt tool module plus 2 observability tools.

- **Authoring and operating:** `bolt_create`, `bolt_update`, `bolt_patch` (metadata-only: name, description, enabled), `bolt_get`, `bolt_get_automation_by_name`, `bolt_list`, `bolt_stats`, `bolt_enable`, `bolt_disable`, `bolt_duplicate`, and `bolt_delete`. Mutating tools accept a name as well as a UUID and resolve it through `bolt_get_automation_by_name`, returning a clean "Automation not found" on a miss. This lets an agent run meta-automation tasks like "disable the Nightly Deploys rule" by name.
- **Templates:** `bolt_list_templates` and `bolt_instantiate_template` (with optional name, description, project, and cron overrides) let an agent stand up a rule from a built-in blueprint.
- **Versions:** `bolt_list_versions` and `bolt_restore_version` read and roll back the snapshots that every save records. This history has no in-app UI; agents and the REST API are the only way to use it (see below).
- **Inspecting and testing:** `bolt_executions` (runs for an automation), `bolt_list_executions` (runs across the automations the caller owns or runs as; every automation's runs for an org admin), `bolt_execution_detail` (one run with its steps), `bolt_retry_execution` (re-queue a failed or partial run), and `bolt_test` (evaluate an automation's conditions against a simulated `event`). As in the UI, `bolt_test` only evaluates conditions; it does not execute actions. It returns `passed` (whether the actions would run), a per-condition `log`, and a human-readable `message`. The tool requires an explicit simulated `event` payload, so an agent can dry-check a rule against any payload it wants to imagine.
- **Catalogs:** `bolt_events` (the trigger event catalog, optionally filtered by source) and `bolt_actions` (the action allowlist with parameter schemas). An agent discovers valid triggers and actions here before building a rule.
- **AI drafting:** `bolt_generate` turns a natural-language prompt into a draft automation (it does not save; pass the result to `bolt_create`), and `bolt_explain` renders an automation definition in plain English. Both require an LLM provider configured in Bam Settings and return `AI_NOT_CONFIGURED` otherwise. This drafting has no in-app UI; it is agent and API only.
- **Observability:** `bolt_event_trace` returns the full evaluation trail for one ingested event id (every automation it matched, each condition outcome, and each action outcome), and `bolt_recent_events` lists recent ingested events that matched at least one automation, filtered by source, event, since, and limit.

Agents are also the execution substrate. Every action Bolt runs is an MCP tool call the background worker makes on the automation's behalf, so the same authority that lets an agent build a rule also powers the rule's steps.

Two capabilities exist in the backend and through MCP tools but have no in-app UI today, so do not look for them in the web app or present them to users as in-app buttons:

- **AI drafting** - the API and the `bolt_generate` / `bolt_explain` tools can draft an automation from a prompt and explain one in plain English, but no screen in the Bolt web app calls them.
- **Versioning** - every save snapshots a restorable version, and the API and the `bolt_list_versions` / `bolt_restore_version` tools can list and restore them, but the web app does not surface version history or a restore button.

Agent runs ride the suite's shared agentic platform, which sits alongside the Bolt-specific tools:

- **Identity and heartbeat.** Agents are first-class actors (`users.kind` of `agent` or `service`), so their writes are attributed in the activity log, and they report liveness with `agent_heartbeat`. Service-account tool calls fail closed against per-agent kill switches and glob allowlists (`bolt.*`), so an operator can revoke an agent's Bolt access centrally without editing any rule.
- **Approvals.** When a flow needs a human in the loop, an agent files a proposal with `proposal_create`, which a reviewer resolves with `proposal_list` and `proposal_decide`. Those decisions themselves emit `proposal.created` and `proposal.decided` platform events, which Bolt can trigger on.
- **Visibility.** Before an agent surfaces a cited entity into a shared place, it calls `can_access` to confirm the asker is allowed to see it, and drops anything that is not. Bolt automations that post cross-app results should respect the same gate.
- **Cross-app read plane.** `search_everything` and `activity_query` let an agent pull context from across the suite, including the unified activity view, before deciding how to build or change a Bolt rule.
- **Outbound webhooks.** Bolt fans subscribed events to agent runners over HMAC-signed webhooks with retry-and-backoff and auto-disable on repeated failure, and it emits a platform `catalog.drift_detected` event when an unknown event name is ingested, so an agent can notice and react to drift.

For the full tool catalog and parameter schemas, see the MCP-tools reference and guide in `docs/apps/bolt/`.

## Working together (live presence)

Like every BigBlueBam app, Bolt carries the persistent Bureau presence dock, so collaboration is ambient rather than scheduled. From anywhere in Bolt you can see who is around and ring, knock, or invite a teammate into a live voice or video huddle that follows you in a floating window as you both move through the suite. Voice and video here are the digital equivalent of bumping into someone in the hallway or stopping by their desk, not a booked meeting. The deeper per-record collaboration (a presence strip showing who is on a specific item, and real-time co-editing of the same record) lives on the document, board, diagram, and task surfaces, described in the Introduction; in Bolt, the shared layer is the always-on Bureau dock.

## User Stories

### Story: Create your first automation from a template

**Who:** A new Bolt user who wants automation running quickly without building from scratch.
**Goal:** Stand up a working rule and turn it on.
**Before you start:** Be signed in to BigBlueBam with your target organization active. Pick a template whose action does not need values you cannot supply yet.

**Steps**

1. Open Bolt at `/bolt/` and click **Templates** in the sidebar.
2. Browse the gallery. Each card shows the source, name, description, and trigger event. Click **Use Template** on one you want, for example "Alert on high-priority task creation".
3. You land in the editor with the trigger, conditions, and actions pre-filled. Review each action's Parameters and fill in anything marked required (some templates need a project and phase, a cron schedule, or a notification target).
4. Open the **Settings** sidebar and check **Max Executions / Hour** and **Cooldown (seconds)**; adjust if needed.
5. Click **Save & Enable**.

**Result:** The rule appears on the Automations home page as Enabled and will run the next time a matching event is published.

**Related:** Build a rule by hand with "Create an automation by hand". An agent can do the same with `bolt_instantiate_template` then `bolt_enable`, or `bolt_create` then `bolt_enable`.

### Story: Create an automation by hand

**Who:** A team lead who wants a specific rule the templates do not cover.
**Goal:** Define a trigger, optional conditions, and actions, then enable the rule.
**Before you start:** Be signed in with the right organization active. Know which event should start the rule and what you want it to do.

**Steps**

1. On the Automations home page, click **New Automation**.
2. Type a name into "Automation name...", and optionally a description.
3. In **WHEN - Trigger**, pick a **Trigger Source** and an **Event Type**. For a scheduled rule, pick **Schedule** and build the cron schedule in the Schedule editor.
4. In **IF - Conditions** (optional), click **Add Condition** and build each row: a field, an operator, and a value. Remember that fields reading the event body start with `event.` (for example `event.task.priority`).
5. In **THEN - Actions**, click **Add Action**, pick a tool, and fill in its Parameters. Use `{{ event.* }}` and `{{ step[N].result.* }}` templates where you need values from the event or a previous step. Use "Show advanced" to set **On Error** and **Retry Count**.
6. In the Settings sidebar, set **Max Executions / Hour** and **Cooldown (seconds)**.
7. Save the rule, then click **Test Run** to dry-check its conditions against a sample event. When you are satisfied, click **Save & Enable** to turn it on (or **Save Draft** to keep it off for now).

**Result:** The automation is saved. If you used Save & Enable, it will fire on the next matching event; if you saved a draft, enable it later from the home list power toggle.

**Related:** Confirm runs with "Watch a run and read its detail". An agent can author the same rule with `bolt_create` and ask `bolt_explain` to describe it in plain English.

### Story: Auto-create a Bam task when a Bond deal goes stale

**Who:** A sales operations owner who wants neglected deals to become follow-up tasks automatically.
**Goal:** When Bond flags a deal as rotting, Bolt creates a Bam task so someone follows up.
**Before you start:** Be signed in with the organization that owns the Bond pipeline active. Bond's stale-deal detection runs as a daily background job that emits a `deal.rotting` event for deals past their stage's rotting threshold. Know the Bam project and phase the new task should land in.

**Steps**

1. On the Automations home page, click **New Automation** and name it, for example, "Follow up on rotting deals".
2. In **WHEN - Trigger**, set **Trigger Source** to **Bond** and **Event Type** to `deal.rotting`.
3. Leave **IF - Conditions** empty to act on every rotting deal, or add a condition such as `event.deal.value` greater_than a threshold to only chase larger deals.
4. In **THEN - Actions**, click **Add Action** and choose the Bam "create task" action. Fill in the required project and phase, and template the task title and body from the event, for example a title using `{{ event.deal.name }}`.
5. In the Settings sidebar, leave a sensible **Cooldown (seconds)** so the same deal does not generate repeated tasks within a short window.
6. Click **Save & Enable**.

**Result:** The next time the daily stale-deal job emits `deal.rotting`, Bolt creates a Bam task for that deal. Each run shows up in the Execution Log; open one to see the trigger event and the created-task step.

**Related:** This is the canonical cross-app chain (Bond to Bolt to Bam). To verify it, see "Watch a run and read its detail". An agent can build the same rule with `bolt_create` and audit firings with `bolt_event_trace` and `bolt_recent_events`.

### Story: Turn an automation off and back on

**Who:** Anyone who needs to pause a rule temporarily (during a migration, a noisy period, or maintenance).
**Goal:** Stop a rule from firing without deleting it, then resume it later.
**Before you start:** The automation already exists.

**Steps**

1. Open the Automations home page.
2. Find the automation's card and click its power toggle. The tooltip reads "Disable" when the rule is on.
3. The card switches to Disabled and the **Disabled** stat card increments. The rule no longer fires.
4. When you are ready, click the toggle again (now reading "Enable") to resume it.

**Result:** The automation is paused or resumed immediately. While disabled, no events match it.

**Related:** An agent can do the same with `bolt_disable` and `bolt_enable`, addressing the rule by name.

### Story: Watch a run and read its detail

**Who:** A user who wants to confirm an automation behaved correctly, or diagnose why it did not.
**Goal:** Find a specific run and understand what triggered it, whether conditions passed, and what each step did.
**Before you start:** The automation has fired at least once (or you have just enabled it and triggered the event).

**Steps**

1. Open **Executions** from the sidebar to see the Execution Log (your automations' runs; every automation's runs if you are an org admin).
2. Narrow the list with the status chips (All, Success, Failed, Partial, Running, Skipped) and, if more than one rule has run, the "All automations" dropdown.
3. Click the run you want. The detail page opens with the automation name, a status badge, and summary cards for Duration, Conditions Met, Steps, and Completed.
4. Read the "Trigger Event" panel for the raw event, "Condition Evaluation" for how conditions scored, and the "Execution Steps" timeline for each action's result. If it failed, read the Error block.

**Result:** You can see exactly why a run succeeded, ran partially, failed, or was skipped.

**Related:** For one automation only, use **View Executions** from its card. An agent can pull the same data with `bolt_executions`, `bolt_execution_detail`, and `bolt_event_trace`.

### Story: Retry a failed run

**Who:** A user whose automation failed because of a transient problem (a downstream app was briefly unavailable).
**Goal:** Re-run the failed execution without rebuilding anything.
**Before you start:** Open the run's execution detail; its status must be Failed or Partial.

**Steps**

1. On the execution detail page, confirm the status badge reads Failed or Partial.
2. Click **Retry**.
3. Bolt queues a fresh run. If the automation is already at its hourly cap, the retry is rejected as rate limited; wait for the window to reset or raise **Max Executions / Hour** on the rule.

**Result:** A new run is queued and appears in the Execution Log. Open it to confirm it succeeded this time.

**Related:** Adjust the rule's limits in the editor's Settings sidebar if retries are being throttled. An agent can re-queue the same run with `bolt_retry_execution`.

### Story: Schedule a recurring automation

**Who:** Someone who wants a rule to run on a clock (a daily standup reminder, a weekly status nudge) rather than off another app's event.
**Goal:** Build an automation that fires on a cron schedule.
**Before you start:** Be signed in with the right organization active. Decide the cadence and timezone.

**Steps**

1. Click **New Automation** and name it.
2. In **WHEN - Trigger**, set **Trigger Source** to **Schedule**. The **Event Type** is the scheduled fire (`cron.fired`), and a **Schedule** editor appears.
3. In the Schedule editor, pick a preset (there are 11), or use the Custom or Advanced tabs to set the exact cadence and day-of-week. Set the timezone. The editor shows a plain-English description of when it will run.
4. In **THEN - Actions**, add the action to run on each tick (for example, post a reminder).
5. Click **Save & Enable**.

**Result:** The automation runs on the schedule you defined. Confirm fires in the Execution Log.

**Related:** Several schedule-based templates ("Daily standup reminder", "Weekly status reminder") give you a head start; instantiate one from Templates and just supply the cron.

### Story: Operate Bolt from an AI agent

**Who:** An operator running an AI agent that needs to build, toggle, or audit automations programmatically.
**Goal:** Manage rules and inspect firings through MCP tools instead of the web UI.
**Before you start:** The agent runs with a service account that passes Bolt's policy allowlist (`bolt.*`) and reports liveness with `agent_heartbeat`. Know the automation by name or id.

**Steps**

1. List or find the rule with `bolt_list` or `bolt_get_automation_by_name`.
2. Discover valid triggers and actions with `bolt_events` and `bolt_actions`, then create or modify rules with `bolt_create`, `bolt_update`, or the metadata-only `bolt_patch`. To draft from a prompt, use `bolt_generate` and pass the result to `bolt_create`.
3. Turn rules on or off with `bolt_enable` and `bolt_disable`, addressing them by name. Clone with `bolt_duplicate` (the copy starts disabled).
4. Dry-check a rule's conditions against a simulated event with `bolt_test` (no actions run); read the returned `passed`, `log`, and `message`.
5. Audit behavior with `bolt_executions`, `bolt_list_executions`, `bolt_execution_detail`, `bolt_event_trace` (one event's full trail), and `bolt_recent_events` (recent matched events). Re-queue a failure with `bolt_retry_execution`.
6. When a change needs sign-off, file a `proposal_create` and let a human resolve it with `proposal_decide`.

**Result:** The agent manages and observes automations end to end without touching the UI, with its writes attributed to its agent identity and gated by the org's agent policy.

**Related:** See the MCP-tools reference in `docs/apps/bolt/` for parameter schemas.

## Related

- **Bam** - the most common action target. Bolt creates and moves Bam tasks (for example the `deal.rotting` to task chain) and reacts to Bam events like `task.created`, `task.overdue`, `task.moved`, and `sprint.completed`.
- **Bond** - emits deal events (`deal.rotting`, `deal.won`) that drive sales automations.
- **Helpdesk** - emits ticket events (`ticket.created`, `ticket.sla_breach`) for support escalations.
- **Banter** - a frequent notification target for "post a message" actions, and the source of channel events.
- **Beacon** and **Brief** - knowledge and document events (publish, expire) that can promote or mirror content.
- **Bench**, **Bearing**, **Bill**, **Book**, **Blast**, **Blank**, **Board** - additional trigger sources and action targets across the suite.
- The in-app Help viewer (press `?`) mirrors this content inside Bolt.
- For the full MCP tool catalog and schemas, see the MCP-tools reference and guide in `docs/apps/bolt/`.
