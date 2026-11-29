# Brevet - App Design Specification

> **STATUS: DRAFT, round 0 (before adversarial review).**
> This document is the build input for Brevet. Where it disagrees with the session submission,
> this document wins. Where it disagrees with the monorepo, the monorepo wins and section 15
> records the discrepancy. Every review finding will get a disposition line in section 16.

**Session:** 2026_11_28_20_06
**Winner:** Seat B's learning-and-enablement submission ("Boost", 26 points; runner-up Bevy at 25),
which already absorbed Seat A's friction targeting (Brevet), Seat C's expert capture interview
(Beeline), Seat D's mandate catalog and scenario grading (Bloom), and Seat F's paragraph-pinned
"red build" invalidation and outcome-based ramp (Bootcamp).
**Final name:** **Brevet** (app id `brevet`, a certificate of competence, which is what the app
issues). "Boost" collides with live ranking vocabulary (`apps/banter-api/src/services/feed-read.service.ts`
relevance tier, Beacon's authority boost, Helpdesk's same-requester boost), so the word "boost" is
never used as a Brevet table, column, tool, route, event, or UI term.
**API:** `brevet-api`, internal `:4025` | **SPA:** `/brevet/`, dev `:3025` | **Realtime:** none in v1 (section 5.3)

> **Counting rule.** Permissions are counted by the section 4.6 probe against the section 5.5
> table, and the table wins over any prose number. Tables are enumerated by the generated RLS loop
> over the `brevet_` prefix. MCP tools are counted from the registered file at the Launchpad
> milestone, not from this document. Seed figures have exactly one source (section 10.3).

---

## Table of contents

1. Overview and positioning
2. AI-native design
3. Privacy: friction without surveillance
4. Data model and migrations
5. API surface, MCP tools, permissions
6. Frontend and help
7. Background work
8. Events and integration
9. Infrastructure
10. Seed data (GILLIGAN)
11. Test plan
12. Milestones
13. Reuse ledger
14. Non-goals and v1.1
15. Open questions and risks
16. Changelog

Mapping to the orchestrator's required structure: Overview (1), AI-native design (2, 3),
Data model (4), API surface (5), Frontend (6), Background work (7), Events and integration (8),
Infrastructure (9), Reuse ledger (13), Open questions and risks (15). Sections 10-12, 14 and 16
are the build-readiness additions the Bastion spec established.

---

## 1. Overview and positioning

### 1.1 One-liner

Brevet notices where your team keeps tripping (reopened tickets, work bounced back in review,
the same "how do I" question, searches that find nothing), writes a short lesson from your own
docs or from the one person who knows, teaches it only to the people it helps, re-teaches only
what changed when a source paragraph is edited, and then tells you honestly whether the lesson
made the tripping stop.

### 1.2 The customer wedge

A 2-50 person firm has three training problems and no one to own them:

1. **Required training with legal clocks.** Several US states require periodic harassment
   prevention training (for example New York annually for every employer; California every two
   years at five or more employees). SOC 2 and ISO 27001 expect yearly security awareness
   training. Today that is a spreadsheet and a reminder someone forgets. This is the urgent,
   budgeted wedge (it answers voters' reservation (d), "lower urgency than HR core"), and it
   turns Bastion's `hr.training` control from a manual upload into native evidence (section 8.4).
2. **New-hire ramp.** "Shadow someone for two weeks" plus a wiki that is out of date.
3. **Repeated mistakes.** The same ticket gets reopened, the same review bounces, the same
   question gets asked in chat every month. Nobody connects these to training at all.

LMS products (TalentLMS, Trainual, 360Learning) sit empty because nobody writes courses, and
they measure completion, not behavior. Compliance-course vendors (KnowBe4, EasyLlama) sell
generic content that does not match your policy and resend the whole course on every change.
Brevet needs no author, keeps lessons pinned to the exact paragraphs they teach, and measures
the outcome it was aimed at.

### 1.3 Answering the voters' reservations (product risks, designed in)

| Reservation (Phase 5 scorecards) | Design answer | Where |
| --- | --- | --- |
| (a) Generated-lesson quality is the whole product (E, C) | Brevet refuses to write a lesson its sources do not cover; every sentence carries a pinned citation checked by a deterministic quote check plus an entailment check; nothing reaches a learner until the named expert approves it in a session; learners can flag "this looks wrong"; the effect test retires lessons that do not help; recorded and hostile corpus gates in CI | 2.3, 2.4, 11.3 |
| (b) The Beacon/Brief corpus is thin at a 5-person firm (F) | When no source covers a gap, Brevet runs a 15-minute expert capture interview and offers to publish the result to Beacon, so using Brevet thickens the knowledge base. A "Nobody has written this down" list is itself an output. Required training and role ramp deliver value with zero friction history | 2.5, 2.7 |
| (c) The course-and-quiz surface is near commodity (G) | The player is deliberately small. The differentiators sit underneath: zero authoring, paragraph-pinned freshness, targeting from real friction, and a measured effect. No SCORM, no course marketplace, no video | 1.5, 14 |
| (d) Lower urgency than HR core (E, G) | Lead with required training clocks and the Bastion evidence feed; friction mining is the retention loop, not the purchase reason | 1.2, 8.4 |

### 1.4 Honest limits

- **The suite sees some of the work, not all of it.** Friction signals exist only where the work
  is in the suite (Helpdesk, Bam, public Banter channels, Beacon search). A firm that does its
  support in Gmail gets required training and ramp, and little gap detection.
- **Small teams cannot produce statistics.** At 7 people (the GILLIGAN org) every effect panel
  says "Too few people to tell yet", with plain counts and no comparison number (section 2.6).
  That is the correct answer, not a bug.
- **Statutory content minimums.** Some mandates fix a minimum duration or format (California's
  two-hour supervisor course, for example). A two-minute lesson does not satisfy those. For such
  mandates Brevet runs the clock and records an external course certificate; it does not claim
  its own lesson meets the statute (section 2.7). Brevet is not legal advice; every mandate
  template ships with a source link and a `reviewed_on` date and must be confirmed by a person.
- **Beacon's semantic search is a stub today.** `apps/beacon-api/src/services/embedding.service.ts`
  returns zero vectors, and Beacon's full-text fallback is `ILIKE` on title and summary
  (`search.service.ts:545`). Brevet therefore does its own paragraph-level full-text retrieval
  with an LLM re-rank (section 2.3) and gains nothing from Qdrant until real embeddings land.

### 1.5 Category boundary (adjacent, not on top)

| App | Object | Brevet's relationship |
| --- | --- | --- |
| **Beacon** | Knowledge articles, versions, verification | Source of truth Brevet cites and pins to. Brevet never edits Beacon content; a captured interview is published to Beacon by the expert's own session through Beacon's API. Beacon gains one small table (search misses, section 8.4). |
| **Brief** | Documents, versions | Second citable source. Read only. |
| **Bastion** | Policy acknowledgement (`bastion_policy_attestations`), the `hr.training` control | Brevet never records acknowledgement of a policy. It records competence. Bastion reads Brevet's completion records through a new probe (section 8.4). |
| **Helpdesk, Bam, Banter** | Tickets, tasks, chat | Read-only friction signal sources. Brevet writes nothing there. |
| **Bolt** | Automation | Brevet publishes events; nudges reach Banter through shipped Bolt templates (section 8.1). |
| **Bevy** (runner-up, not built) | Employment record, roles, manager line, jurisdiction | Brevet needs a role, a work location and a start date per learner. Until Bevy exists Brevet keeps a deliberately minimal learner profile (section 4.1, table 5) designed to be replaced by Bevy's record (expand/contract plan in section 15). |
| **Blank** | Public forms | Not reused for checks: checks are graded server-side against a rubric, are per-learner and private, and Blank's public submit path is rate-capped at 10/hour/form (`scripts/seed-gilligan/README.md`). See the reuse ledger. |

**The enforceable boundary:** Brevet writes zero rows in any other app's tables. Its cross-app
writes are the platform `agent_proposals` and `entity_links` inserts and the api-owned internal
proposal-close route (section 8.4). Beacon publication of captured knowledge happens in the
browser under the expert's own Beacon session.

### 1.6 Cadence

Daily: learners open "My training" from a Banter nudge; signals are collected and clustered
nightly; source changes are checked every 15 minutes. Weekly: effect measurement and the
"Did it help?" digest. Episodic: a new hire's ramp, a policy edit that triggers recertification,
a mandate renewal season.

---

## 2. AI-native design

Brevet has five AI mechanisms. Each has a deterministic core; the LLM fills in only the parts
where language is the work. **The LLM never decides who is assigned, never grades a person
without a quoted basis, never computes the effect statistic, never marks anyone complete, and
never publishes anything a human has not approved.** All LLM calls go through
`callInternalLlm` (`packages/shared/src/internal-llm-client.ts`, subpath
`@bigbluebam/shared/internal-llm-client`) to the api's `POST /internal/llm/chat`, under leased
permits (section 7.3).

### 2.1 The loop

```
signals (nightly) -> clusters -> gaps (k-floored map)
   -> covered by sources?  yes -> draft lesson (cited, pinned)      -> expert approves -> assign
                           no  -> expert capture interview -> Beacon -> draft lesson -> ...
   -> learners take it (session) -> completion records (immutable)
   -> source paragraph changes -> materiality -> delta lesson -> recertify only affected people
   -> effect test (weekly) -> helped / no clear effect yet / no meaningful effect / worse / too few
```

Required training and role ramp enter the same pipeline at "draft lesson" with a mandate or a
role as the audience instead of a gap.

### 2.2 Friction signals and gap detection

**Signal kinds (v1).** Each signal is attributed to one person, carries a reference to the
source record, and is collected nightly by hardened definer functions (section 4.4, migration
`0370`). Each kind has an exposure denominator so a person who did less work never looks better
for it.

| Kind | Source | Event (numerator) | Attributed to | Exposure (denominator) |
| --- | --- | --- | --- | --- |
| `ticket_reopened` | Helpdesk `ticket_activity_log` (`apps/helpdesk-api/src/lib/ticket-activity.ts:32`, action `ticket.reopened`) | a topic ticket reopened within 14 days of being resolved | the agent user whose `ticket.status_changed` to resolved (or `ticket.closed`) preceded the reopen | topic tickets that person resolved |
| `task_bounced` | Bam `activity_log` action `task.moved` with `from_phase`/`to_phase` (`apps/api/src/services/task.service.ts:1256`) | a move from the project's configured review phase to an earlier phase | the task's assignee at collection time (approximation; recorded as such) | topic tasks that person moved into review |
| `question_asked` | Banter `banter_messages` thread roots in channels with `type = 'public'` only | a thread root classified as a how-to question | the author | active weeks (weeks with any authored activity) |
| `search_missed` | Beacon `beacon_search_misses` (new, section 8.4) | a search with zero results or top relevance below the miss threshold | the searcher | active weeks |

Not collected, by design: DMs, group DMs and private channels; message bodies beyond public
thread roots; time entries; presence; anything from Bureau. Helpdesk has no escalation concept
(no column, no activity action), so the submission's "escalated tickets" is not a v1 signal;
`ticket.priority_changed` upward is recorded as a candidate for v1.1 only.

**Review phase.** Bam phases have no review flag (`apps/api/src/db/schema/phases.ts`: `is_start`,
`is_terminal` only), so a project's review phase is a Brevet setting per project
(`brevet_review_phases`), pre-filled by name match (`review`, `QA`, `check`) and confirmed by an
admin. A project with no confirmed review phase contributes no `task_bounced` signals.

**Question classification.** A lexical prefilter (`how do i`, `how do we`, `where is`, `does
anyone know`, `what's the`, ends with `?`) runs in SQL; survivors go to the LLM in batches of 20
with a closed output schema (`{is_how_to: boolean, topic_phrase: string <= 8 words}`), capped by
the org's daily call budget (default 200 classifications). The stored row keeps the message
reference and a 300-character excerpt (section 3.4 retention), never the full thread.

**Clustering.** There are no working embeddings in the platform (section 1.4), so clustering is
lexical and deterministic: each signal's text (ticket subject plus the first 500 characters of
the description, task title, question excerpt, search query) is normalized, stop-worded and
stemmed with Postgres `to_tsvector('english', ...)`; signals are grouped by greedy agglomerative
clustering on Jaccard similarity of lexemes (threshold 0.34, recorded in `brevet_runs.params`),
seeded by the previous night's clusters so gap ids stay stable. The LLM is then asked, per
cluster, only for a plain label ("Fixing the coconut radio") and a topic query (`radio | antenna
| battery`); both are validated (label <= 60 chars, query lexemes must occur in at least half the
cluster's signals). The topic query is what the effect test counts against, and it is checked
against the org-level trend tools `helpdesk_ticket_count_by_phrase` and `bam_task_count_by_phrase`
(`apps/mcp-server/src/tools/phrase-count-tools.ts`) so an operator can see the topic's whole-org
trend beside the gap.

**A gap is** a cluster with at least `min_gap_signals` (default 4) signals from at least
`min_gap_people` (default 2) distinct people within 30 days. Gaps start `detected`; an admin (or
an agent, section 2.8) confirms or dismisses them. `helpdesk_find_similar_tickets` is used only
to widen a confirmed gap's example set for the lesson writer (it is pairwise per ticket, not a
clusterer, `apps/mcp-server/src/tools/dedupe-tools.ts:122`).

**Findability versus knowledge.** A search miss can mean the knowledge is missing or that Beacon
search failed to find it (Beacon matches only title and summary today). Before a `search_missed`
cluster becomes a gap, Brevet runs its own paragraph retrieval for the cluster's queries. If a
paragraph scores above the coverage threshold, the cluster is filed as a **findability note**
("People search for 'radio battery' and Beacon does not find 'Building a Two-Way Radio from
Coconuts'. Add those words to the summary or tags.") for the article's owner, not as a training
gap.

### 2.3 Lesson writing (grounded, pinned, refusing when uncovered)

**Source paragraphs.** Neither `beacon_versions` (`apps/beacon-api/src/db/schema/beacon-versions.ts`:
whole `body_markdown` per version) nor `brief_versions` (`brief-versions.ts`: whole
`plain_text`/`html_snapshot`) has paragraph anchors, and Beacon's Qdrant chunker splits at `##`
or 512 characters by offset (`chunker.service.ts`), which is not stable under edits. Brevet
therefore keeps its own paragraph index, `brevet_source_paragraphs`: each Beacon entry (status
Active, visibility Organization or Project; never Private) and each Brief document in a folder
the org opts in is split into paragraphs (markdown blocks; list items grouped with their lead
sentence; code blocks whole), each with:

- `anchor` = SHA-256 of the normalized text (lowercase, collapsed whitespace, stripped markdown
  emphasis), which is stable when a paragraph moves and changes when its words change;
- `heading_path` (for example `Building a Two-Way Radio from Coconuts > Antenna`) and `ordinal`;
- the text, and a generated `tsvector` for retrieval.

**Retrieval.** For a gap, Brevet queries paragraphs with `websearch_to_tsquery` over the topic
query plus the cluster's top lexemes, takes the top 40 candidates, and asks the LLM to re-rank
them for relevance to the gap's example cases (re-rank output is ids and scores only, from the
candidate set). **Coverage** is the share of the gap's example cases for which at least one
top-8 paragraph is judged relevant at confidence >= 0.6.

**Refusal.** If coverage is below `min_coverage` (default 0.5), Brevet does not write a lesson.
It marks the gap `needs_knowledge`, suggests experts (section 2.5) and lists the gap under
"Nobody has written this down". This rule is the main defense against fabricated lessons.

**Writing.** One LLM call per section with a closed JSON schema:

- `summary` (3-6 sentences), `key_points` (3-7), `worked_example` (one, built from a real case
  that passes `can_access` for every assigned learner; otherwise a hypothetical marked as such),
  `checks` (2-4 scenario questions, each with a rubric of 2-4 criteria and a model answer).
- Every sentence in `summary`, `key_points` and `worked_example`, and every rubric criterion,
  must carry `citations: [{paragraph_id, quote}]` where `quote` is 8-40 words.

**Validation (deterministic first, then model).**

1. **Quote check:** each `quote`, normalized, must be a substring of its paragraph's normalized
   text. Failing sentences are dropped, never repaired by the model.
2. **Entailment check:** one batched LLM call per section asks, for each (sentence, quotes) pair,
   `supported | partially | unsupported`. `unsupported` sentences are dropped; `partially` ones
   are highlighted for the expert.
3. **Survivorship:** if more than 30% of a section's sentences are dropped, the section is
   rewritten once; a second failure leaves the lesson `drafting_failed` with the reason shown.
4. **Injection prescan:** source paragraphs are wrapped as data, never instructions, and
   paragraphs matching the prescan patterns (Bastion's `apps/bastion-api/src/lib/injection-prescan.ts`,
   promoted to shared at M0, section 12) are excluded and listed for the source owner.

The lesson version stores the paragraphs it cites as **pins** (`brevet_pins`): paragraph id,
anchor, a SHA-256 of the exact text taught, and the source version at pin time.

### 2.4 Expert approval (human in the loop)

Every lesson version is `awaiting_approval` until its **expert** approves it. The expert is chosen
when the lesson is drafted: the top `expertise_for_topic` result (the api's
`POST /v1/expertise/for-topic`, through a new internal route, section 8.4) who can see every
cited source, else the Beacon owner of the most-cited entry, else an admin. The admin can
reassign the expert.

The review screen shows each sentence next to its quoted source paragraph, with dropped and
`partially` sentences marked. The expert can edit text (edits are re-validated by the quote
check; an edited sentence without a valid quote is saved as the expert's own words and flagged
`expert_statement`, which counts as a citation to the approver), edit checks and rubrics,
regenerate a section, reject with a reason, or approve.

**Approval is a vouching act** (Bastion precedent, spec 2.8 and build issue #136): the route runs
`requireSession` and `rejectWhenImpersonating` (promoted to `@bigbluebam/auth-core` at M0, section
12) and requires `users.kind = 'human'`; it records the auth method. An agent can never approve a
lesson. A mirror row in `agent_proposals` (`owning_app = 'brevet'`, `require_human_decider =
true`) makes the request visible in the platform approval queue; deciding it outside Brevet
returns 409 `DECIDE_IN_APP` (platform behavior since migration 0261).

### 2.5 Expert capture interview (when nothing is written down)

For a gap marked `needs_knowledge`, an admin or agent sends a capture request to an expert
suggested by `expertise_for_topic`. The interview is **text, in the Brevet SPA**, in v1:

1. Brevet shows the expert the gap's label and up to five example cases the expert can access
   (`can_access` with the expert as asker).
2. The interviewer model asks one question at a time (maximum 12 turns, 15-minute target),
   aiming at what a newcomer would get wrong: steps, the usual mistake, how to tell it worked.
3. The expert answers in their own words. Each turn is a session-only request (the expert's
   knowledge cannot be typed by an agent on their behalf).
4. On submit, the model extracts candidate statements, each quoting the transcript. The expert
   approves, edits or drops each statement.
5. **Publish to Beacon (recommended).** Brevet renders the approved statements as markdown; the
   SPA posts it to Beacon's existing `POST /beacon/api/v1/entries/upsert` under the expert's own
   session (the pattern Bastion uses to create the Compliance project through Bam's API), then
   tells Brevet the new entry id. The lesson then cites the Beacon article like any other source,
   so the knowledge base grows. If the expert declines to publish, the approved statements
   become a `brevet.capture` source owned by Brevet and visible only to lesson readers.

**Voice is v1.1.** `apps/voice-agent` is a generic STT-LLM-TTS LiveKit participant that runs in
log-only mode when the LiveKit Agents SDK or provider keys are missing (`apps/voice-agent/src/pipeline.py:15-33`)
and exposes `/agents/spawn` and `/transcribe`; there is no interview flow, transcript hand-off
contract or consent capture to reuse. v1.1 can feed a Banter call transcript into step 4.

### 2.6 The effect test (difference-in-differences, honest at small n)

**Question it answers:** for the friction a lesson targeted, did the rate fall more for people who
took the lesson than for comparable people who had not taken it yet, over the same weeks?

**Population (the gap audience).** People in the roles the gap touches who had at least one unit
of exposure on the topic in the pre-window. People who joined during the windows are excluded.

**Groups.**

- **Staggered rollout (preferred, default for gap lessons whose audience has >= 16 people):** the
  audience is split by a deterministic hash of `(lesson_id, user_id)` into wave A (assigned now)
  and wave B (assigned 6 weeks later). Everyone gets the lesson; wave B is a waitlist comparison.
  Never used for required training (mandates are not withheld) and switchable off per lesson.
- **Everyone now (fallback):** treated = audience members who completed within the 2-week washout;
  comparison = audience members who had not completed by the end of the post-window. People who
  completed during the post-window are excluded as contaminated.

**Windows** (anchored on the wave's assignment date `A`): pre = `[A - 8 weeks, A)`, washout =
`[A, A + 2 weeks)`, post = `[A + 2 weeks, A + 10 weeks)`. Measured weekly; an "early read" may be
shown from `A + 6 weeks` and is labeled as such.

**Estimator.** For each group `g` and period `p`, the pooled rate `r(g,p) = sum(events) /
sum(exposure)` over the group's people, expressed per 10 units of exposure.
`DiD = (r(T,post) - r(T,pre)) - (r(C,post) - r(C,pre))`. Negative means friction fell more for
the treated group. Relative effect = `DiD / r(T,pre)` when `r(T,pre) > 0`.

**Uncertainty.** A person-level cluster bootstrap (resample people with replacement within each
group, 2,000 replicates, seed derived from the effect run id so results are reproducible) gives a
90% interval for `DiD`.

**Minimum sizes and what is shown (all enforced server-side in one pure function,
`effectVerdict()`, unit-tested on fixed fixtures):**

| Condition | Shown to readers | Statistic shown? |
| --- | --- | --- |
| Treated group has fewer than `k` people (`k` = the org's privacy floor, default 5) | "Too few people to tell yet. Fewer than 5 people have finished this lesson." | None. No counts either (privacy floor, section 3) |
| Treated >= `k` but treated < 8 or comparison < 8 | "Too few people to tell yet." plus plain counts for the treated group, labeled "This is not a measure of whether the lesson helped. Many things change at once." Example: "Before: 5 reopened out of 31 resolved. After: 2 out of 28." | None |
| Both groups >= 8, but any group-period has exposure < 20 units, or fewer than 10 events across all four cells | "Too little activity on this topic to tell yet." plus the same plain counts | None |
| All floors met | One of the verdicts below, the estimate, the interval, and the four cells | Yes |

**Verdicts** (with `m` = the meaningful-change threshold, default 20% of `r(T,pre)`):

- **Helped:** 90% interval entirely below 0. "Reopened radio tickets fell by about 1.1 per 10
  resolved for people who took this, compared with people who had not yet (likely between 0.4
  and 1.7)."
- **Got worse:** interval entirely above 0. Routed to the expert immediately.
- **No meaningful effect:** interval entirely inside `(-m, +m)`. This is the only verdict that
  queues the lesson for **rewrite or retire**, because the data rule out a useful effect.
- **No clear effect yet:** anything else. Nothing is queued; more data may settle it.

**Caveats displayed with every verdict.** (1) If the two groups' pre-window trends (first half
versus second half of the pre-window) differ by more than `m`, the card says "The groups were
already moving differently before the lesson. Treat this with caution." (2) Without staggered
rollout the card says "People chose when to finish, so this compares finishers with people who
had not finished; it is not a controlled test." (3) Gaps are detected at a peak, so friction
tends to fall anyway; the card explains that the comparison group is what corrects for this.

No p-values, no "statistically significant", and no effect is ever computed per person.

### 2.7 Required training (the mandate catalog) and role ramp

**Catalog.** A code library (`apps/brevet-api/src/library/mandates.ts`, like Bastion's
`library/controls.ts`) of mandate **templates**: key, plain title, jurisdiction (ISO 3166-2, for
example `US-NY`, or none), who it applies to (all staff, supervisors, new hires within N days),
employer-size threshold, cadence in days, first-due rule, delivery (`lesson` or `external`),
required content elements (a checklist), a source URL and `reviewed_on`. v1 ships a small,
cautious set: yearly security awareness (no jurisdiction; feeds Bastion), data-protection
awareness (good practice, no jurisdiction), and harassment-prevention templates for US-CA, US-NY,
US-IL, US-CT, US-DE and US-ME, each marked "Confirm with your adviser" until a person confirms
it. Templates with a duration minimum (CA, CT) are `delivery = 'external'`: Brevet runs the clock
and records a certificate (a Bin asset, read through the same four checks as
`apps/bastion-api/src/lib/bin-asset-access.ts`), and may offer a supplementary lesson that is
explicitly labeled "does not replace the required course".

**Adoption.** An admin adopts a template, which creates a `brevet_mandates` row with an audience
rule (roles, work locations, supervisors flag, start-date window) and either a lesson to build or
`external`. Adoption is a two-step confirm for agents. The audience is recomputed nightly from
learner profiles; a person entering the audience is assigned with the template's first-due rule.

**Coverage of required content.** For a `lesson` mandate, the lesson writer is given the
template's required elements; after drafting, a check maps each element to the lesson sentences
that cover it. The expert sees uncovered elements in red and cannot approve until each is covered
or explicitly marked "covered elsewhere" with a note.

**Renewal.** A completion is valid for the cadence; `brevet-due-sweep` reassigns before expiry
(`due_soon` 14 days ahead, `overdue` on the day).

**Role ramp.** A role (section 4.1) can have a ramp path: an ordered list of published lessons,
drafted by asking which sources the role's current members cite or own (Beacon ownership, Brief
authorship, lesson completions), confirmed by an admin. A person added to a role with a start date
inside the last 30 days is assigned the path. **Ramp outcome** is measured from real first
outcomes (Seat F): days from start date to first resolved ticket that was not reopened, first task
through review without a bounce, first closed deal; shown per role in aggregate only (k-floored),
never per person to anyone but that person.

### 2.8 Delta recertification (the "red build")

**Detecting change.** Source changes arrive three ways, because one is silent:

1. Bolt events forwarded to Brevet's inbox: `beacon.updated` and `entry.upserted` (source
   `beacon`), `document.updated` and `document.yjs_saved` (source `brief`).
2. **Beacon's real-time co-editing saves write `body_markdown` without a `beacon_versions` row and
   without a Bolt event** (`apps/beacon-api/src/services/yjs-persistence.service.ts:16-25`). So the
   `brevet-source-sync` sweep (every 15 minutes) compares `sha256(body_markdown)` and Brief
   `plain_text` for every pinned source against `brevet_sources.last_text_sha256`, through a
   definer function that returns only ids and hashes, and re-reads the text only on mismatch.
3. Retirement or expiry (`beacon.expired`), deletion, or a visibility change to Private.

**Re-anchoring.** For a changed source, paragraphs are re-split and matched to the previous set:
same anchor = unchanged (even if moved); otherwise the best candidate by trigram similarity >= 0.6
= `edited`; no candidate = `removed`. Each affected pin is updated.

**Materiality.** Deterministic first: a change that only touches whitespace, punctuation, case or
markdown emphasis is `immaterial`. A change that alters a number, date, amount, negation
(`not`, `never`, `no longer`), or modal (`must`, `must not`, `should`, `may`, `always`) is
`material`. Otherwise the LLM is asked, with both texts and the lesson sentences that cite the
pin, "Would someone who learned the old text now act wrongly?" with output `material |
not_material | unsure`. `unsure` goes to the expert. A removed pin is always `material`.

**Effect of a material change.** The lesson turns **Needs update** (red) in every list. A delta
lesson is drafted containing only the sentences citing changed pins, rewritten against the new
text plus one check per changed point (target: two minutes). After the expert approves it, the
delta is assigned to exactly the people whose current completion is pinned to the old anchor, due
in `recert_grace_days` (default 14). Their completion is marked `outdated` (the original row is
kept; history is immutable) until the delta is completed. New learners get the updated full lesson.

**Human override.** The expert can judge a pin change "not material" (with a reason); for an
agent this is a two-step confirm because it excuses people from recertification (section 2.9).

### 2.9 What agents may do, and guardrails

| Action | Autonomous | Needs a human |
| --- | --- | --- |
| Read the gap map, lessons, required-training status, effect verdicts | yes (aggregates; k-floored) | |
| Read a person's friction or gap-lesson assignments | only when `asker_user_id` is that person and the caller acts for them | never for anyone else, whatever their role |
| Confirm a gap; run detection now | yes | |
| Dismiss a gap | yes, two-step confirm | |
| Draft or regenerate a lesson, request a capture interview | yes | |
| Approve a lesson version; answer a capture interview | **never** | the expert, in a session, not impersonated |
| Assign a published lesson; change a due date | yes (`assignment.write`), daily cap 200 assignments per org | |
| Excuse someone from required training; retire a lesson; adopt or retire a mandate; judge a source change "not material" | yes, two-step confirm (token bound to the action, record and exact change, 5 minutes for a human approver, 60 s agent-to-agent, `apps/mcp-server/src/lib/confirm-token-store.ts`) | |
| Take a check, submit an answer, upload a completion certificate, grade an answer as a reviewer | **never** | the person, in a session, not impersonated |

**Guardrails.**

- **Agent policies** via `registerTool` (`apps/mcp-server/src/lib/register-tool.ts`): fail closed
  until an operator allowlists `brevet.*`.
- **`asker_user_id` narrows, never widens.** Every tool that returns cited records takes a
  required `asker_user_id`; each citation passes `can_access` for both the caller and the asker
  (`preflightMany`, `@bigbluebam/shared/visibility-client`, fail closed on a degraded deny).
- **Decide in Brevet.** Lesson approval mirrors into `agent_proposals` with `owning_app =
  'brevet'` and `require_human_decider = true`; Brevet closes the mirror through the generalized
  internal close route (section 8.4) and ignores a `proposal.decided` it did not make.
- **Completion is a vouching act.** Submitting an attempt, uploading a certificate and a reviewer's
  grade all run `requireSession` + `rejectWhenImpersonating` and require a human; the auth method
  is stored on the completion.
- **No outbound transport.** Brevet sends no email and no chat itself; nudges are Bolt events.

---

## 3. Privacy: friction without surveillance

Per-person friction is the most sensitive data Brevet holds: it is, in effect, a record of each
person's mistakes. The design treats it as belonging to the person.

### 3.1 Who sees what

| Data | The learner | Role lead | Admin (training owner) | Expert of a lesson | Agent |
| --- | --- | --- | --- | --- | --- |
| Their own friction signals ("why you got this") | yes, with links to records they can access | no | no | no | only for that person |
| Gap map (per gap: signal and people counts) | yes (k-floored) | yes (k-floored) | yes (k-floored) | yes (k-floored) | yes (k-floored) |
| Gap examples (records behind a gap) | n/a | only records the lead can access, only when the gap has >= k people, never labeled with who caused them | same | same, for drafting | same, `asker_user_id` required |
| Gap-lesson assignment and completion, per person | own | **no**: aggregate counts only, k-floored | **no**: aggregate only | no | own only |
| Required-training and role-ramp status, per person (assigned, done, overdue) | own | yes, for roles they lead | yes | no | per the caller's permissions |
| Check answers and scores | own | no | no | answers needing a person, shown as "Learner A", never named | never |
| Pass / not yet for required training | own | yes (roles they lead) | yes | no | per permissions |
| Ramp outcome (days to first clean outcome) | own | role aggregate, k-floored | role aggregate, k-floored | no | aggregate |
| Effect results | aggregate | aggregate | aggregate | aggregate | aggregate |

Why gap lessons are hidden per person from leads: a gap lesson is assigned **because of** the
person's friction, so showing "Gilligan has the radio-repair lesson" to a lead reveals the
friction record the k-floor protects. Required and role training are assigned by rule (location,
role), reveal nothing about mistakes, and are needed per person for compliance, so they are shown.

**Audience padding.** When fewer than `k` people generated a gap's friction, the lesson is also
offered (optional, "available to your role") to the rest of the roles the gap touches, so the
assignee list never equals the friction list.

### 3.2 Server-side enforcement

- **No per-person friction route except the self route.** `GET /me/friction` filters on
  `user_id = request.user.id`; there is no route, tool, export or search arm that returns another
  person's friction. A route test (`test/privacy-routes.test.ts`) scans every route file and fails
  if any handler selects from `brevet_friction_signals` outside `services/me.service.ts` and the
  engines.
- **k-floor in SQL.** Every aggregate is computed in one module (`engine/aggregates.ts`) whose
  queries end in `HAVING count(DISTINCT user_id) >= $k`; suppressed cells return
  `{suppressed: true, reason: 'fewer_than_k'}` and the UI says "Fewer than 5 people". `k` is an org
  setting with a database CHECK `>= 3` and a default of 5.
- **Differencing guard.** Filters on aggregate routes are limited to role, gap, lesson and
  calendar month, and a query whose result differs from a sibling query by fewer than `k` people is
  suppressed too (the "complementary cell" rule, unit-tested), so slicing cannot isolate one person.
- **No ranking of people.** No route sorts or scores people by friction; no leaderboard exists. A
  test asserts no route accepts a sort key on a person-level friction field.
- **Gap-lesson assignment rows** are filtered in the assignments service: for a caller who is not
  the assignee, rows whose `reason = 'gap'` are excluded before any per-person projection.
- **Events carry no friction.** Bolt payloads (section 8.1) never include signal data, and
  per-person events are emitted only for required and role training.
- **Unified activity.** Brevet does not add itself to `v_activity_unified` in v1, because that
  view is readable through `activity_query`/`activity_by_actor` and would expose per-person
  gap-lesson activity.

### 3.3 Transparency and control

- **"What Brevet looks at"** (`/brevet/what-we-look-at`), readable by every member: each signal
  kind in plain words, whether it is on, how long it is kept, and who can see what (the 3.1 table
  in plain language). Linked from every learner's "why you got this".
- **Per-source switches** in Settings (admins). Turning a source off stops collection and deletes
  that kind's stored signals within a day.
- **Personal opt-out of targeting** (a learner setting): Brevet stops assigning gap lessons from
  their friction; their signals are still counted anonymously in aggregates unless the admin turns
  the source off. Required training is unaffected.

### 3.4 Retention and minimization

- `brevet_friction_signals`: 180 days, then deleted (the gap keeps only counts). Excerpts are 300
  characters at most.
- `beacon_search_misses` (Beacon-owned): 90 days; written only when the org has the search-miss
  signal on (section 8.4).
- Check answers: kept while the completion is current plus 1 year, then answer text is deleted and
  only the grade outcome remains.
- Capture transcripts: deleted 30 days after the expert approves or declines; the approved
  statements (or the Beacon article) are the durable record.

---

## 4. Data model and migrations

All tables are prefixed `brevet_`, carry `organization_id uuid NOT NULL REFERENCES
organizations(id) ON DELETE CASCADE`, and are covered by the generated RLS loop (4.3). User
references on immutable tables are plain uuids with no FK (Bastion build decision "M2
immutability scopes": a `SET NULL` would be an UPDATE of a protected column).

### 4.1 Tables

Column lists show the meaningful columns; every table also has `id uuid PRIMARY KEY DEFAULT
gen_random_uuid()` unless a composite key is stated, and mutable tables have `created_at` /
`updated_at timestamptz NOT NULL DEFAULT now()`. Enumerations are `text` with a `CHECK`, pinned to
the shared Zod enums in `packages/shared/src/schemas/brevet.ts` by a test (Bastion M2 pattern).

**Core (migration 0367)**

1. **`brevet_org_settings`** (PK `organization_id`): `k_floor int NOT NULL DEFAULT 5 CHECK (k_floor
   >= 3)`; `signals jsonb NOT NULL DEFAULT '{"ticket_reopened":true,"task_bounced":true,
   "question_asked":false,"search_missed":false}'` (the two chat- and search-derived sources start
   off; an admin turns them on after reading "What Brevet looks at"); `min_gap_signals int DEFAULT
   4`, `min_gap_people int DEFAULT 2`, `min_coverage numeric(3,2) DEFAULT 0.50`; `stagger_default
   boolean DEFAULT true`, `stagger_min_audience int DEFAULT 16`; `meaningful_change numeric(3,2)
   DEFAULT 0.20`; `recert_grace_days int DEFAULT 14`; `llm_provider_id uuid NULL`;
   `daily_llm_budget int DEFAULT 300`; `collect_minute_offset int` (0-59, set at row creation to
   spread nightly load).
2. **`brevet_roles`**: `name varchar(80)`, `description text`, `ramp_lesson_ids uuid[] NOT NULL
   DEFAULT '{}'` (ordered), `archived_at`. Unique `(organization_id, lower(name))` where not
   archived. UI word: "Role".
3. **`brevet_role_members`** (PK `(role_id, user_id)`): `organization_id`, `role_id` FK cascade,
   `user_id` FK `users` cascade, `added_by`, `added_at`. Index `(organization_id, user_id)`.
4. **`brevet_role_leads`** (PK `(role_id, user_id)`): same shape. A lead sees the role's
   required-training status and aggregates (section 3.1).
5. **`brevet_learner_profiles`** (PK `(organization_id, user_id)`): `work_location varchar(6)
   NULL` (ISO 3166-2 such as `US-NY`, or a country code), `is_supervisor boolean NOT NULL DEFAULT
   false`, `started_on date NULL`, `targeting_opt_out boolean NOT NULL DEFAULT false` (writable only
   by the person through `/me`), `updated_by`. This is the minimal stand-in for Bevy (section 15).
6. **`brevet_review_phases`** (PK `(organization_id, project_id)`): `phase_id uuid NOT NULL`,
   `confirmed_by`, `confirmed_at`. FKs to `projects` and `phases` cascade.
7. **`brevet_runs`**: `kind` CHECK in (`source_sync`, `signal_collect`, `gap_detect`, `compile`,
   `capture_extract`, `effect`, `due_sweep`, `retention`), `scope jsonb`, `status` CHECK in
   (`queued`, `running`, `succeeded`, `partial`, `failed`), `claimed_by`, `heartbeat_at`,
   `params jsonb`, `progress jsonb`, `error text`, `llm_calls int DEFAULT 0`, `started_at`,
   `finished_at`. Partial unique index: one `running` row per `(organization_id, kind, scope)`.
   Index `(organization_id, kind, created_at DESC)`. Short engines (inbox drain, grading,
   proposal reconcile, run reaper) record no run row; grading state lives on the attempt.
8. **`brevet_audit_log`**: `actor_id uuid`, `actor_kind text`, `impersonator_id uuid NULL`,
   `auth_method text NULL`, `action text`, `subject_type text`, `subject_id uuid`, `details jsonb`,
   `created_at`. Append-only: a trigger rejects UPDATE and TRUNCATE (DELETE stays for the org
   cascade), Bastion 0274 pattern.
9. **`brevet_inbox`**: `source text`, `event text`, `idempotency_key text`, `payload jsonb`,
   `received_at`, `processed_at NULL`, `attempts int`. Unique `(organization_id, idempotency_key)`.
   Fed by the bolt-api dispatch hook (section 8.2).

Also in 0367: the **Brevet System** service-account user `00000000-0000-0000-0000-0000000000b6`
(`system-brevet@bigbluebam.internal`, sentinel org `...0002`, `password_hash '!'`, `kind
'service'`), following 0274's b1-b5 sequence (braid b1, bulwark b2, burn b3, bursar b4, bastion
b5), so engine-created proposals have a valid `actor_id`.

**Content (migration 0368)**

10. **`brevet_sources`**: `source_type` CHECK in (`beacon.entry`, `brief.document`,
    `brevet.capture`), `source_id uuid`, `title varchar(512)`, `visibility text`, `project_id uuid
    NULL`, `last_version int NULL`, `last_text_sha256 char(64)`, `last_synced_at`, `status` CHECK
    in (`active`, `gone`, `private`). Unique `(organization_id, source_type, source_id)`.
11. **`brevet_source_paragraphs`**: `source_ref uuid` FK `brevet_sources` cascade, `anchor
    char(64)`, `ordinal int`, `heading_path text`, `body text`, `tsv tsvector GENERATED ALWAYS AS
    (to_tsvector('english', heading_path || ' ' || body)) STORED`, `first_seen_at`,
    `last_seen_at`, `removed_at NULL`. Indexes: GIN on `tsv`; `(source_ref, anchor)`; trigram GIN
    on `body` for re-anchoring (`pg_trgm` already installed for Helpdesk similarity).
12. **`brevet_lessons`**: `kind` CHECK in (`gap`, `required`, `ramp`, `delta`, `manual`),
    `gap_id NULL`, `mandate_id NULL`, `parent_lesson_id NULL` (for a delta), `title varchar(200)`,
    `status` CHECK in (`drafting`, `drafting_failed`, `awaiting_approval`, `published`,
    `needs_update`, `retired`), `current_version_id NULL`, `expert_user_id uuid NULL`,
    `stagger boolean`, `created_by`, `created_by_kind`, `retired_reason`. Index
    `(organization_id, status)`.
13. **`brevet_lesson_versions`**: `lesson_id` FK, `version int`, `content jsonb` (sections with
    sentences and citations, section 2.3), `checks jsonb` (questions, rubric criteria with
    citations, model answers), `required_elements jsonb NULL` (mandate coverage map),
    `validation jsonb` (dropped and partial sentences), `coverage numeric(3,2)`, `prompt_version
    text`, `provider_id uuid NULL`, `status` CHECK in (`draft`, `awaiting_approval`, `approved`,
    `rejected`, `superseded`), `approved_by uuid`, `approved_at`, `approved_auth_method`,
    `content_sha256 char(64)` (set at approval). Unique `(lesson_id, version)`. Immutable once
    `approved`: a trigger rejects changes to `content`, `checks`, `content_sha256` and the approval
    columns (only `status -> superseded` is allowed).
14. **`brevet_pins`**: `lesson_version_id` FK cascade, `paragraph_id` FK
    `brevet_source_paragraphs` SET NULL, `source_ref` FK, `anchor char(64)`, `text_sha256
    char(64)`, `source_version_at_pin int NULL`, `state` CHECK in (`current`, `moved`, `edited`,
    `removed`), `materiality` CHECK in (`immaterial`, `material`, `not_material_by_expert`,
    `unsure`) NULL, `judged_by`, `judged_at`, `change jsonb NULL` (old and new text excerpts).
    Index `(source_ref, state)`.
15. **`brevet_captures`**: `gap_id`, `expert_user_id`, `requested_by`, `status` CHECK in
    (`requested`, `in_progress`, `submitted`, `approved`, `declined`, `expired`), `transcript
    jsonb` (turns), `statements jsonb` (extracted, each with a transcript quote and an expert
    decision), `beacon_entry_id uuid NULL`, `expires_at` (14 days), `purge_after NULL`.
16. **`brevet_feedback`**: `lesson_version_id`, `user_id`, `kind` CHECK in (`wrong`, `unclear`,
    `outdated`, `other`), `sentence_ref text NULL`, `note text` (max 1000), `status` CHECK in
    (`open`, `accepted`, `dismissed`), `handled_by`. Feedback is shown to the expert with the
    reader's name only if the reader ticked "You can contact me".

**Friction and learning (migration 0369)**

17. **`brevet_friction_signals`**: `user_id uuid NOT NULL`, `kind` CHECK (section 2.2),
    `source_type text`, `source_id uuid`, `occurred_at`, `excerpt varchar(300)`, `lexemes
    tsvector`, `exposure_ref jsonb NULL`, `gap_id uuid NULL`, `collected_at`. Unique
    `(organization_id, kind, source_type, source_id, user_id)`. Indexes `(organization_id,
    gap_id)`, `(organization_id, user_id, occurred_at)`. Readable only by the self route and the
    engines (section 3.2).
18. **`brevet_gaps`**: `label varchar(60)`, `plain_summary text`, `topic_query text`, `status`
    CHECK in (`detected`, `confirmed`, `needs_knowledge`, `covered`, `dismissed`, `resolved`),
    `primary_kind text`, `kind_counts jsonb`, `signal_count int`, `people_count int`,
    `first_seen_at`, `last_seen_at`, `role_ids uuid[]`, `cluster_lexemes text[]`,
    `confirmed_by`, `dismissed_by`, `dismissed_reason`, `findability jsonb NULL` (for a
    findability note, section 2.2).
19. **`brevet_mandates`**: `template_key text`, `template_version int`, `title`, `audience jsonb`
    (`{role_ids, locations, supervisors_only, new_hires_within_days}`), `cadence_days int`,
    `first_due_days int`, `delivery` CHECK in (`lesson`, `external`), `lesson_id NULL`,
    `bastion_tag text NULL` (`security_awareness` for the Bastion probe), `status` CHECK in
    (`draft`, `active`, `retired`), `confirmed_by`, `confirmed_at`.
20. **`brevet_waves`**: `lesson_id`, `wave` CHECK in (`all`, `a`, `b`), `assigned_at`,
    `planned_for` (wave b), `audience_size int`, `design` CHECK in (`staggered`, `everyone_now`).
21. **`brevet_assignments`**: `user_id`, `lesson_id`, `lesson_version_id` (at assignment),
    `reason` CHECK in (`gap`, `gap_offer`, `required`, `ramp`, `recert`, `manual`), `reason_ref
    uuid NULL` (gap, mandate, role or prior completion), `wave_id NULL`, `due_at NULL`, `status`
    CHECK in (`assigned`, `in_progress`, `completed`, `excused`, `cancelled`), `excused_reason`,
    `assigned_by`, `assigned_by_kind`, `completed_at`. Partial unique `(organization_id, user_id,
    lesson_id)` where status in (`assigned`, `in_progress`). Index `(organization_id, status,
    due_at)`.
22. **`brevet_attempts`**: `assignment_id`, `user_id`, `lesson_version_id`, `started_at`,
    `submitted_at`, `answers jsonb` (learner-only), `grade jsonb` (per criterion: met or not,
    quoted basis from the answer), `outcome` CHECK in (`passed`, `not_yet`, `needs_review`),
    `graded_by_kind` CHECK in (`model`, `human`), `reviewer_id NULL`, `answers_purge_after`.
23. **`brevet_completions`**: `user_id`, `lesson_id`, `lesson_version_id`, `assignment_id`,
    `mandate_id NULL`, `method` CHECK in (`checks_passed`, `human_review`, `external_certificate`),
    `certificate_bin_asset_id uuid NULL`, `certificate_sha256 char(64) NULL`, `auth_method text
    NOT NULL`, `completed_at`, `valid_until NULL`, `pin_anchors char(64)[]` (what was learned),
    `status` CHECK in (`current`, `outdated`, `expired`, `superseded`), `status_changed_at`.
    **Append-only for content:** a trigger allows UPDATE only of `status` and `status_changed_at`,
    and only along `current -> outdated | expired | superseded` and `outdated -> current` (delta
    done). Index `(organization_id, mandate_id, user_id, completed_at DESC)` for the Bastion probe.
24. **`brevet_effect_runs`**: `lesson_id`, `wave_id`, `computed_at`, `design text`, `windows
    jsonb`, `treated_n int`, `comparison_n int`, `cells jsonb` (events and exposure per group and
    period), `estimate numeric NULL`, `ci_low numeric NULL`, `ci_high numeric NULL`, `verdict`
    CHECK in (`helped`, `worse`, `no_meaningful_effect`, `no_clear_effect_yet`, `too_few_people`,
    `too_little_activity`), `cautions text[]`, `method_version int`. Cells for a group under `k`
    are stored as NULL, never computed.

#### 4.1.1 Enumerated table list

24 Brevet tables (1-24 above), enumerated at build time by the RLS loop over `brevet\_%` and
asserted by `apps/brevet-api/test/db/rls-coverage.test.ts`. One Beacon-owned table,
`beacon_search_misses` (section 8.4).

### 4.2 Reused platform tables (read or insert only)

| Table | Use | How |
| --- | --- | --- |
| `users`, `organizations`, `projects`, `phases` | identity, names, review phase choice | read; Drizzle stubs in `apps/brevet-api/src/db/schema/bbb-refs.ts` (nullability must match, `pnpm db:check` issue #359) |
| `beacon_entries`, `beacon_versions`, `brief_documents`, `brief_versions` | sources | definer functions only (4.4) |
| `tickets`, `ticket_activity_log`, `tasks`, `activity_log`, `banter_messages`, `banter_channels` | signals | definer functions only |
| `agent_proposals` | approval mirror | insert (`owning_app = 'brevet'`, `require_human_decider = true`); closed through the api route (8.4) |
| `entity_links` | lesson `derived_from` source; lesson `related_to` gap evidence | insert |

### 4.3 RLS posture

Every `brevet_` table is org-scoped with the blanket policy, generated by a loop (Bastion 0280
pattern) but using the NULLIF cast required by lint rule `org-guc-nullif`:

```sql
USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
```

Request paths bind the org GUC through `@bigbluebam/rls-connection`'s `requestRlsBinding`
(`packages/rls-connection/src/request-binding.ts`, as braid-api and bulwark-api do); engine work
runs inside `runInOrgScope`-style transactions (`apps/bastion-api/src/plugins/rls.ts:27`). Every
query also carries an explicit `organization_id` predicate, because today services connect as a
role that bypasses RLS and that predicate is the real tenant boundary
(`apps/bastion-api/src/boot/assert-rls-bound.ts` reports the posture at boot; Brevet copies that
check). Cross-org engine listing uses the definer function `brevet_orgs_with_work()` rather than a
plain query, so it keeps working under `BBB_RLS_ENFORCE=1` (the risk Bastion recorded at M4).

### 4.4 Definer functions (migration 0370)

All `SECURITY DEFINER`, `STABLE`, `SET search_path = pg_catalog, public, pg_temp`, PUBLIC execute
revoked, `bam_app` granted only inside an `IF EXISTS` role guard, and each starts with an org
guard (Bastion 0279 hardening; `bastion_probe_guard` is the model):

| Function | Returns |
| --- | --- |
| `brevet_orgs_with_work()` | org ids with a `brevet_org_settings` row |
| `brevet_source_hashes_v1(org)` | for every pinned or candidate source: id, type, visibility, version, `sha256(text)`; no text |
| `brevet_source_text_v1(org, source_type, ids uuid[])` | title, visibility, project, version and text (Beacon `body_markdown` Active and non-Private only; Brief `plain_text`) |
| `brevet_collect_reopens_v1(org, since, until)` | reopen events with attributed user, ticket id, subject, 500-char description |
| `brevet_collect_bounces_v1(org, since, until)` | bounce events using `brevet_review_phases` |
| `brevet_collect_questions_v1(org, since, until)` | public-channel thread roots passing the lexical prefilter, not bot, not system, not deleted |
| `brevet_collect_search_misses_v1(org, since, until)` | rows from `beacon_search_misses` |
| `brevet_exposure_v1(org, user_ids uuid[], kind, topic_query, since, until)` | per-person exposure counts for the effect test |
| `brevet_search_miss_logging_enabled(org)` | boolean, read (cached 5 minutes) by beacon-api before it writes a miss |

Each signal function returns `jsonb` rows capped at 5,000 per call with a continuation cursor.
Params are bound as text and cast (`$n::text::jsonb`), never as a double-encoded jsonb string
(Bastion build note M2 "probe contract").

### 4.5 Migration plan

The tip at drafting time is `0364_bastion_export_dismiss.sql`. **Re-verify with `ls
infra/postgres/migrations/*.sql | tail -1` at M2 and renumber** (Bastion's spec numbers went stale
by eleven files before its M2).

| # | File | Contents |
| --- | --- | --- |
| 0365 | `0365_bolt_source_brevet.sql` | `ALTER TYPE bolt_trigger_source ADD VALUE IF NOT EXISTS 'brevet';` (nothing else uses the value in this file, per `packages/shared/src/bolt-sources.ts:17-21`) |
| 0366 | `0366_beacon_search_misses.sql` | Beacon-owned table and its RLS policy (section 8.4) |
| 0367 | `0367_brevet_core.sql` | tables 1-9, append-only trigger on the audit log, the Brevet System user |
| 0368 | `0368_brevet_content.sql` | tables 10-16, version immutability trigger |
| 0369 | `0369_brevet_learning.sql` | tables 17-24, completion transition trigger |
| 0370 | `0370_brevet_functions.sql` | definer functions (4.4), hardening loop over `brevet\_%` functions |
| 0371 | `0371_brevet_rls.sql` | generated RLS loop with the NULLIF cast |
| 0372 | `0372_bastion_probe_training_completed.sql` | `bastion_probe_training_completed_v1(org, as_of, params)` (section 8.4) |
| observed | `<observed>_permissions_seed_actions_delta_034.sql` | emitted by `scripts/build-permission-delta.mjs`; the number is observed, never chosen |
| observed + 1 | `<observed+1>_brevet_builtin_group_defaults.sql` | authored only after the delta applies (4.5.1) |

Every file has the header block (filename marker, `-- Why:`, `-- Client impact: additive only`),
uses `CREATE TABLE IF NOT EXISTS`, `CREATE [UNIQUE] INDEX IF NOT EXISTS`, `DROP TRIGGER IF EXISTS`
before `CREATE TRIGGER`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, and `CREATE OR REPLACE
FUNCTION`. There are no destructive ALTERs. `pnpm lint:migrations` and `pnpm db:check` gate M2.

#### 4.5.1 The permission procedure

Brevet's rows go in the `HAND_AUTHORED` array of `scripts/generate-permission-manifest.mjs`, with
`brevet-api` in `NOT_ROUTE_SCANNED` (line 136; satellites are hand-authored). Then, in order:

```sh
node scripts/generate-permission-manifest.mjs
node scripts/build-permission-codegen.mjs
node scripts/build-permission-delta.mjs     # OBSERVE the number it assigns
node scripts/check-permission-catalog.mjs
docker compose run --rm migrate
# ONLY NOW author <observed + 1>_brevet_builtin_group_defaults.sql (0282 is the model)
docker compose run --rm migrate
```

Authoring the defaults file first would make it run first, match zero rows, succeed, be
checksummed and never re-run (recorded in the 0282 header). The permission chain lands at **M2**,
not at the end, because seeded learners must act through brevet-api from M4 on (Bastion build
decision "Permission chain at M2, not M10").

### 4.6 The probe is the gate

A CI assertion parses the section 5.5 table and compares it with:

```sql
SELECT pg.legacy_role, count(*) FILTER (WHERE d.granted)
FROM permission_group_defaults d
JOIN permissions p ON p.id = d.permission_id
JOIN permission_groups pg ON pg.id = d.group_id
WHERE p.app = 'brevet' AND pg.is_builtin GROUP BY 1 ORDER BY 1;
```

Sanity target only: owner = admin = 25, member = 14, viewer = 6, guest = 0. **If this line
disagrees with the table, the table wins.**

---

## 5. API surface, MCP tools, permissions

Base `/brevet/api/v1/...` (nginx strips `/brevet/api`). JSON everywhere except the CSV report.
Lists use cursor pagination (`?cursor=&limit=`, response `{ data, next_cursor }`) with
`?filter[field]=value` and `?sort=-field` (CLAUDE.md "Key Design Decisions"). Errors use the
platform envelope `{ error: { code, message, details, request_id } }`. Long work answers `202`
with `{ data: { run_id } }`. Mutations take `If-Unmodified-Since` semantics through `updated_at`
and answer 409 `STALE` on conflict. Every request and response body is a shared Zod schema in
`packages/shared/src/schemas/brevet.ts` (Bastion issue #371: every response shape shared).

### 5.1 REST endpoints

"S" in the auth column = `requireSession` + `rejectWhenImpersonating` + human (section 2.9).
"Self" = acts only on the caller's own rows.

| # | Method and path | Permission | Auth | MCP tool |
| --- | --- | --- | --- | --- |
| 1 | `GET /me/training` | `training.read` | self | `brevet_my_training` |
| 2 | `GET /me/training/:assignment_id` (lesson, due date, "why you got this") | `training.read` | self | `brevet_my_training_item` |
| 3 | `GET /me/friction` | `training.read` | self | `brevet_my_friction` (`asker_user_id` must equal the subject) |
| 4 | `GET /me/certifications` | `training.read` | self | `brevet_my_certifications` |
| 5 | `PATCH /me/preferences` (targeting opt-out) | `training.read` | self, S | skip: auth: session required, the person's own consent |
| 6 | `POST /me/training/:assignment_id/start` | `training.take` | self, S | skip: auth: session required, taking training is the person's own act |
| 7 | `POST /attempts/:id/submit` | `training.take` | self, S | skip: auth: session required, vouching act |
| 8 | `POST /attempts/:id/request-review` | `training.take` | self, S | skip: auth: session required, vouching act |
| 9 | `POST /me/certificates` (Bin asset id for an external mandate) | `training.take` | self, S | skip: auth: session required, vouching act |
| 10 | `GET /lessons/:id/content?version=` (player body; caller must be assigned or hold `lesson.read`, and every pin's source must pass `can_access`) | `lesson.read` | | `brevet_get_lesson_content` |
| 11 | `POST /lessons/:id/feedback` | `lesson.read` | | `brevet_flag_lesson` |
| 12 | `GET /gaps` | `gap.read` | k-floored | `brevet_gaps` |
| 13 | `GET /gaps/:id` | `gap.read` | k-floored; examples need `asker_user_id` for tools | `brevet_get_gap` |
| 14 | `POST /gaps/:id/confirm` | `gap.manage` | | `brevet_confirm_gap` |
| 15 | `POST /gaps/:id/dismiss` | `gap.manage` | | `brevet_dismiss_gap` (two-step) |
| 16 | `POST /gaps/detect` (run now; one per org per hour) | `gap.manage` | | `brevet_detect_gaps_now` |
| 17 | `GET /gaps/:id/experts` (`expertise_for_topic` with the caller as asker) | `lesson.write` | | `brevet_suggest_experts` |
| 18 | `POST /gaps/:id/lesson` (draft; 202) | `lesson.write` | | `brevet_draft_lesson` |
| 19 | `POST /gaps/:id/capture` (request an interview) | `lesson.write` | | `brevet_request_capture` |
| 20 | `GET /captures` | `lesson.read` (own as expert; all with `lesson.write`) | | `brevet_list_captures` |
| 21 | `GET /captures/:id` | same | | `brevet_get_capture` |
| 22 | `POST /captures/:id/turns` | `capture.answer` | invited expert, S | skip: auth: session required, the expert's own words |
| 23 | `POST /captures/:id/submit` | `capture.answer` | invited expert, S | skip: auth: session required, the expert's own words |
| 24 | `POST /captures/:id/statements` (approve, edit, drop extracted statements) | `capture.answer` | invited expert, S | skip: auth: session required, the expert vouches for the statements |
| 25 | `POST /captures/:id/decline` | `capture.answer` | invited expert | `brevet_decline_capture` |
| 26 | `GET /captures/:id/markdown` (approved statements for Beacon) | `capture.answer` | invited expert | `brevet_capture_markdown` |
| 27 | `POST /captures/:id/beacon-link` (`{beacon_entry_id}` after the SPA's Beacon upsert; Brevet verifies the entry exists in the org and was created by the expert) | `capture.answer` | invited expert | `brevet_link_capture_to_beacon` |
| 28 | `GET /lessons` | `lesson.read` | | `brevet_list_lessons` |
| 29 | `POST /lessons` (manual lesson from chosen sources; 202) | `lesson.write` | | `brevet_create_lesson` |
| 30 | `GET /lessons/:id` | `lesson.read` | | `brevet_get_lesson` |
| 31 | `GET /lessons/:id/versions` | `lesson.read` | | `brevet_list_lesson_versions` |
| 32 | `GET /lessons/:id/versions/:v` (with pins and quoted paragraphs, each passing `can_access`) | `lesson.read` | | `brevet_get_lesson_version` |
| 33 | `PATCH /lessons/:id/versions/:v` (edit a draft) | `lesson.write` | | `brevet_edit_lesson_draft` |
| 34 | `POST /lessons/:id/versions/:v/regenerate` (one section; 202) | `lesson.write` | | `brevet_regenerate_section` |
| 35 | `POST /lessons/:id/versions/:v/approve` | `lesson.approve` | named expert or `required.manage` holder, S | skip: auth: session required, vouching act |
| 36 | `POST /lessons/:id/versions/:v/reject` | `lesson.approve` | named expert or `required.manage` holder | `brevet_reject_lesson_draft` |
| 37 | `PATCH /lessons/:id` (expert, stagger, title) | `lesson.write` | | `brevet_update_lesson` |
| 38 | `POST /lessons/:id/retire` | `lesson.retire` | | `brevet_retire_lesson` (two-step) |
| 39 | `GET /lessons/:id/pins` | `lesson.read` | | `brevet_lesson_pins` |
| 40 | `POST /lessons/:id/pins/:pin_id/judge` (`material` or `not_material_by_expert` with reason) | `lesson.approve` | | `brevet_judge_source_change` (two-step for `not_material_by_expert`) |
| 41 | `GET /lessons/:id/feedback` | `lesson.write` | | `brevet_lesson_feedback` |
| 42 | `PATCH /feedback/:id` (accept, dismiss) | `lesson.write` | | `brevet_handle_feedback` |
| 43 | `GET /reviews` (answers needing a person, for lessons where the caller is expert; learners shown as "Learner A") | `review.grade` | | `brevet_list_reviews` |
| 44 | `POST /reviews/:attempt_id/decide` | `review.grade` | expert, S | skip: auth: session required, vouching act |
| 45 | `GET /assignments` (team view; gap rows aggregate-only for non-assignees) | `assignment.read` | role lead or floored | `brevet_list_assignments` |
| 46 | `GET /assignments/summary` (per role and lesson, k-floored) | `assignment.read` | | `brevet_status` |
| 47 | `POST /assignments` (published lessons to users or roles) | `assignment.write` | | `brevet_assign` |
| 48 | `PATCH /assignments/:id` (due date) | `assignment.write` | | `brevet_update_assignment` |
| 49 | `POST /assignments/:id/cancel` | `assignment.write` | | `brevet_cancel_assignment` |
| 50 | `POST /assignments/:id/excuse` | `assignment.excuse` | | `brevet_excuse_assignment` (two-step) |
| 51 | `GET /required/catalog` | `required.read` | | `brevet_required_catalog` |
| 52 | `GET /required` | `required.read` | | `brevet_list_required` |
| 53 | `POST /required` (adopt a template) | `required.manage` | | `brevet_adopt_required` (two-step) |
| 54 | `PATCH /required/:id` (audience, cadence, lesson) | `required.manage` | | `brevet_update_required` |
| 55 | `POST /required/:id/retire` | `required.manage` | | `brevet_retire_required` (two-step) |
| 56 | `GET /required/:id/status` (per person) | `required.read`; per-person rows only for roles the caller leads, or for everyone with `assignment.write` | | `brevet_required_status` |
| 57 | `GET /required/report.csv` | `report.export` | | skip: multipart/binary, CSV download; the same data is `brevet_required_status` |
| 58 | `GET /lessons/:id/effect` | `effect.read` | | `brevet_effect` |
| 59 | `GET /effects` | `effect.read` | | `brevet_list_effects` |
| 60 | `POST /lessons/:id/effect/recompute` (one per lesson per hour) | `effect.run` | | `brevet_recompute_effect` |
| 61 | `GET /roles` | `role.read` | | `brevet_list_roles` |
| 62 | `POST /roles` / `PATCH /roles/:id` | `role.manage` | | `brevet_upsert_role` |
| 63 | `PUT /roles/:id/members` | `role.manage` | | `brevet_set_role_members` |
| 64 | `PUT /roles/:id/leads` | `role.manage` | | `brevet_set_role_leads` |
| 65 | `PUT /roles/:id/ramp` (ordered published lessons) | `role.manage` | | `brevet_set_role_ramp` |
| 66 | `GET /people` (profiles: location, supervisor, start date) | `people.read` | | `brevet_list_people` |
| 67 | `PATCH /people/:user_id` | `people.manage` | | `brevet_update_person` |
| 68 | `GET /review-phases` | `settings.read` | | `brevet_list_review_phases` |
| 69 | `PUT /review-phases/:project_id` | `settings.write` | | `brevet_set_review_phase` |
| 70 | `GET /settings` | `settings.read` | | `brevet_get_settings` |
| 71 | `PATCH /settings` | `settings.write` | | `brevet_update_settings` |
| 72 | `GET /what-we-look-at` | `training.read` | | `brevet_what_we_look_at` |
| 73 | `GET /runs` / `GET /runs/:id` | `settings.read` | | `brevet_list_runs`, `brevet_get_run` |
| 74 | `GET /audit` | `audit.read` | | `brevet_audit_log` |
| 75 | `GET /search` (published lesson titles the asker can read) | `lesson.read` | | skip: resolver-done-internally, consumed by search_everything |
| 76 | `POST /internal/events` | internal secret + private peer | | skip: internal service-to-service, Bolt dispatch inbox |
| 77 | `POST /internal/engines/:engine` | internal secret + private peer | | skip: internal service-to-service, worker engine trigger |
| 78 | `GET /health`, `/health/ready`, `/metrics` | none | | skip: health |

In `docs/reference/mcp-endpoint-mapping.md` each "skip:" cell above is written in the exact
skip-marker form CLAUDE.md requires for that file (its "Surface Map" section), so the self-check
there still prints `0`; this document spells the marker as plain "skip:" text.

Rule carried from the Bastion build (issue #196): **an agent can do everything a human can under
the same permissions and audit**; the only skips for a human act are "auth: session required" on
vouching routes, plus the sanctioned binary, internal, resolver and health categories. A parity
test (`apps/mcp-server/test/brevet-parity.test.ts`, modeled on `bastion-parity.test.ts`) reads the
brevet-api route files and fails on a route with neither a tool nor a sanctioned skip.

Internal routes are unreachable from outside: nginx already returns 404 for every
`^/(?:(?!b3/)[^/]+/api|...)/(?:v1/)?internal(?:/|$)` (`infra/nginx/nginx-with-site.conf:171`);
the handlers additionally call `internalRequestVerdict` from `@bigbluebam/service-health`
(`packages/service-health/src/internal-peer.ts:111`).

### 5.2 Request and response sketches

`GET /me/training` (learner):

```json
{ "data": [
  { "assignment_id": "...", "lesson": { "id": "...", "title": "Fixing the coconut radio", "minutes": 4 },
    "kind": "targeted", "status": "assigned", "due_at": "2026-12-12T00:00:00Z",
    "why": { "summary": "2 of the radio tickets you resolved were reopened this month.",
             "refs": [ { "entity_type": "helpdesk.ticket", "entity_id": "...", "label": "Radio broke again (Gilligan touched it)" } ] },
    "needs_update": false } ],
  "next_cursor": null }
```

`kind` is the learner-facing word set `targeted | required | role | refresher | assigned`;
`refs` are only records the learner passes `can_access` for.

`GET /lessons/:id/effect`:

```json
{ "data": { "verdict": "too_few_people", "headline": "Too few people to tell yet.",
  "detail": "Fewer than 5 people have finished this lesson.", "design": "everyone_now",
  "treated_n": null, "comparison_n": null, "estimate": null, "interval": null, "cells": null,
  "cautions": [], "computed_at": "2026-12-01T13:00:00Z", "method_version": 1 } }
```

### 5.3 Realtime: none in v1

Nothing in Brevet needs push: lesson drafting and effect runs are minutes-long jobs the SPA polls
(TanStack Query `refetchInterval` 5 s while a run is `queued`/`running`), and the capture interview
is request and response. No `/brevet/ws` route, no Redis PubSub room. If v1.1 adds live
co-review of a draft, it uses the Redis PubSub room pattern of `apps/bastion-api`'s siblings
(`/bursar/ws`).

### 5.4 MCP tools

Built in `apps/mcp-server/src/tools-pending/brevet.ts` (handlers typed off the shared Zod, with
tests, in the same commit as each route) and moved to `tools/brevet-tools.ts` and registered only
at the Launchpad milestone, so the tool-count and docs-catalog gates stay green (Bastion build
decision "MCP parity"). Client: `apps/mcp-server/src/clients/brevet-client.ts`, base URL
`BREVET_API_URL` (`http://brevet-api:4025/v1`).

**Flagship tools** (the submission's names, renamed): `brevet_gaps` (was `boost_gaps`),
`brevet_assign`, `brevet_status`, `brevet_effect`. **Full roster:** every tool named in the 5.1
table (about 60). Two-step tools (`brevet_dismiss_gap`, `brevet_retire_lesson`,
`brevet_judge_source_change` when not material, `brevet_excuse_assignment`, `brevet_adopt_required`,
`brevet_retire_required`) use `confirmTokenStore` with a `BREVET_CONFIRM_ACTIONS` map, the
`BASTION_CONFIRM_ACTIONS` pattern in `apps/mcp-server/src/tools/bastion-tools.ts`. Tools that return
cited records (`brevet_get_gap`, `brevet_get_lesson_version`, `brevet_get_lesson_content`,
`brevet_my_training_item`, `brevet_my_friction`) require `asker_user_id`.

### 5.5 Permissions (the single source of truth)

`requires_superuser` false for every row; "floored" = owner and admin.

| Action | is_read | floored | viewer | destructive | confirm |
| --- | --- | --- | --- | --- | --- |
| `brevet.training.read` | yes | | yes | | |
| `brevet.training.take` | | | yes | | |
| `brevet.lesson.read` | yes | | yes | | |
| `brevet.lesson.write` | | | | | |
| `brevet.lesson.approve` | | | | | |
| `brevet.lesson.retire` | | yes | | yes | yes |
| `brevet.capture.answer` | | | | | |
| `brevet.review.grade` | | | | | |
| `brevet.gap.read` | yes | | | | |
| `brevet.gap.manage` | | yes | | | |
| `brevet.assignment.read` | yes | | | | |
| `brevet.assignment.write` | | yes | | | |
| `brevet.assignment.excuse` | | yes | | | yes |
| `brevet.required.read` | yes | | yes | | |
| `brevet.required.manage` | | yes | | | yes |
| `brevet.effect.read` | yes | | | | |
| `brevet.effect.run` | | | | | |
| `brevet.role.read` | yes | | yes | | |
| `brevet.role.manage` | | yes | | | |
| `brevet.people.read` | yes | yes | | | |
| `brevet.people.manage` | | yes | | | |
| `brevet.settings.read` | yes | | yes | | |
| `brevet.settings.write` | | yes | | | |
| `brevet.audit.read` | yes | yes | | | |
| `brevet.report.export` | yes | yes | | | |

**Group grants:** owner and admin every row (25); member every non-floored row (14); viewer the
rows marked `viewer` (6); guest none. **Service-layer rules on top:** `lesson.approve` and
`review.grade` require the caller to be the lesson's named expert or hold `required.manage`, and
the approver of a lesson may not be the person who requested its draft when the org has more than
two humans (small-team rule, Bastion precedent); `capture.answer` requires the caller to be the
invited expert; `assignment.read` returns per-person rows only for roles the caller leads unless
the caller holds `assignment.write`, and never per-person gap rows for anyone but the assignee;
`training.*` routes act on the caller's own rows only. `is_read` only on actions that change
nothing (`packages/permissions/src/resolver.ts:204`).

**Enforcement is a hardcoded fail-closed boot invariant**, not an env setting:
`BREVET_PERMISSIONS_MODE = 'on'` and `onUnknown = 'deny'`, asserted before and after plugin
registration, ported from `apps/bastion-api/src/boot/assert-permissions-enforce.ts`, because
Brevet has no legacy role gate behind `requireCan` and holds per-person training records.

---

## 6. Frontend and help

`apps/brevet/`: React 19, TanStack Query v5, Zustand, Tailwind v4, Radix, Motion. Structure copied
from `apps/bastion/src/` (path router with `BASE_PATH = '/brevet'`, `components/layout/brevet-layout.tsx`
and `brevet-sidebar.tsx`, `lib/api.ts`), `apps/brevet/vite.config.ts` with every `@bigbluebam/ui/*`
alias from bastion and dev port 3025.

**Shell (identical to every satellite, Bastion M1 checklist):** shared sidebar with
`SidebarPlatformFooter`, top bar with `LaunchpadTrigger`, breadcrumb, `OrgSwitcher`
(`packages/ui/org-switcher.tsx`), Banter link, `NotificationsBell` (`packages/ui/notifications-bell.tsx`),
`HelpTrigger` and Help Center (`packages/ui/help-center.tsx`), `UserMenu`, the shared `Launchpad`,
theme tokens copied verbatim from `packages/ui/theme.css`, `mountBureauClient` from
`@bigbluebam/bureau-client`, `initSystemErrorReporter({ service: 'brevet' })`,
`PermissionsProvider` and `useCan` (`packages/ui/permissions-context.tsx`, `use-can.tsx`), the
`ImpersonationBanner`, `?` opens Help.

### 6.1 Pages

| Page | Route | Who | Content |
| --- | --- | --- | --- |
| My training | `/brevet/` | everyone | Due and overdue first, then refreshers ("A source changed, 2 minutes"), then optional "available to your role". Each row: title, minutes, due date, a plain "Why you got this" disclosure. Empty state: "Nothing to do right now." |
| Lesson | `/brevet/learn/:assignment_id` | the assignee | Summary, key points, worked example, each sentence with a small source marker that opens the Beacon or Brief source scrolled to the paragraph; then the checks (free-text answers); result per criterion with the quoted part of the answer; "Ask a person to look at this"; "This looks wrong" |
| Skill gaps | `/brevet/gaps` | `gap.read` | Cards: label, "6 reopened tickets, 3 people, last 30 days" (or "Fewer than 5 people"), source mix, status, the action ("Write a lesson", "Ask an expert", "Not a training problem"), and findability notes in their own section |
| Lessons | `/brevet/lessons` | `lesson.read` | Tabs: Waiting for an expert, Needs update (red), Published, Retired |
| Lesson review | `/brevet/lessons/:id/review` | the expert | Side by side: each sentence and its quoted paragraph; dropped or partly supported sentences marked; required-content checklist for mandates; Approve, Reject, Regenerate section |
| Source changes | `/brevet/lessons/:id/changes` | the expert | Old and new paragraph text, Brevet's judgment and why, "This change matters" / "This change does not matter" |
| Ask the expert | `/brevet/capture/:id` | the invited expert | The gap, the example cases, one question at a time, then the statements to approve, then "Publish to Beacon" |
| Answers to check | `/brevet/reviews` | experts | Anonymized answers ("Learner A") the model could not grade, with the rubric |
| Required training | `/brevet/required` | `required.read` | Adopted items with "12 of 14 done, 2 overdue", the catalog ("Add required training") with "Confirm with your adviser" labels, per-person status for leads and admins, CSV download |
| Team | `/brevet/team` | role leads, admins | Per role: required and role training per person; targeted lessons as counts only ("Fewer than 5 people" when suppressed); ramp outcome averages |
| Did it help? | `/brevet/results` | `effect.read` | One card per lesson with the verdict sentence, the interval in words, the cautions, and the plain counts (section 2.6) |
| People and roles | `/brevet/people` | `role.manage`, `people.manage` | Roles, members, leads, ramp order; each person's work location (a picker of plain names like "New York, United States"), supervisor, start date |
| Settings | `/brevet/settings` | `settings.read` | Signal switches, the privacy floor, review phase per project (a phase picker by name), staggered rollout default, AI status, daily AI budget |
| What Brevet looks at | `/brevet/what-we-look-at` | everyone | Section 3.3 |

### 6.2 Plain-language rules (non-technical operators)

- No ids, hashes, anchors, enum values or the words "module", "pin", "anchor", "DiD",
  "cohort", "materiality", "friction signal" or "cluster" anywhere in the UI. UI words: lesson,
  required training, skill gap, source, "a source changed", "Did it help?", "people who took it",
  "people who had not yet".
- Every number has a unit and a window ("in the last 30 days").
- Every suppressed number reads "Fewer than 5 people" (with the org's floor substituted).
- Statistics are sentences ("fell by about 1 per 10 resolved tickets, likely between 0.4 and
  1.7"), never symbols.
- Work locations are shown as place names; codes like `US-NY` stay in the API.
- A component test asserts no rendered page contains a UUID pattern or the banned words.

### 6.3 State and shared components

TanStack Query for all server state (query keys per route; optimistic updates on assignment due
dates, role membership and feedback, with rollback on error); Zustand only for UI state (lesson
player progress before submit, filters, the capture draft). Shared components: everything from
`@bigbluebam/ui` listed above, the markdown renderer `packages/ui/markdown.ts` for lesson text and
source previews, and `@bigbluebam/shared` mention syntax for source links. Links into Beacon and
Brief use the shared link builders in `packages/shared/src/suite-links.ts`.

### 6.4 Help

`docs/apps/brevet/help.md` (written in the `/b3/` format with the `help-doc-authoring` skill),
`guide.md`, `meta.json`, `mcp-tools.md` (`pnpm docs:extract`), and `help-index.json` built by
`node scripts/help/build-help-index.mjs` (`pnpm help:check` green). Topics: "Why did I get this
lesson?", "What Brevet looks at", "Did it help? How to read the result", "Required training and
the law", "Asking an expert", "When a source changes".

---

## 7. Background work

All jobs are thin callers into brevet-api's internal engines route (`POST
/v1/internal/engines/:engine`), the Bastion pattern (`apps/worker/src/jobs/bastion-engines.job.ts`,
`bastion-shared.ts`), so secrets and logic stay in brevet-api. Queue names and job-data contracts
live in `@bigbluebam/shared` (`BREVET_*_QUEUE`). Scheduled jobs register through a
`registerBrevetSweep` that is `registerBastionSweep` (`apps/worker/src/worker.ts:2733`) with its
own prefix; at M0 the two are folded into one shared `registerSatelliteSweep(app, ...)` instead of
a third copy (fix the fact, section 12).

| Queue / job id | Schedule (UTC) | Engine | Notes |
| --- | --- | --- | --- |
| `brevet-source-sync` / `brevet-source-sync-15min` | `*/15 * * * *` | `source-sync` | hash sweep, re-split changed sources, re-anchor pins, materiality, mark lessons Needs update |
| `brevet-inbox-drain` / `brevet-inbox-drain-1min` | `* * * * *` | `inbox-drain` | processes forwarded Bolt events (source changes, proposal decisions) |
| `brevet-signal-collect` / `brevet-signal-collect-nightly` | `30 2 * * *` plus each org's `collect_minute_offset` | `signal-collect` | per org, resumable by cursor |
| `brevet-gap-detect` | chained after collect | `gap-detect` | clustering, labels, findability notes, `gap.detected` |
| `brevet-compile` | event (enqueued by brevet-api) | `compile` | lesson drafts and deltas; polls under leased permits |
| `brevet-capture-extract` | event | `capture-extract` | statements from a submitted interview |
| `brevet-grade` | event | `grade` | model grading of a submitted attempt (target under 30 s) |
| `brevet-due-sweep` / `brevet-due-sweep-hourly` | `5 * * * *` | `due-sweep` | mandate audiences, renewals, wave B starts, `assignment.due_soon` / `overdue`, `certification.expired` |
| `brevet-effect` / `brevet-effect-weekly` | `0 13 * * 1` | `effect` | effect runs for lessons with a wave older than 6 weeks |
| `brevet-proposal-reconcile` / `-15min` | `*/15 * * * *` | `proposal-reconcile` | re-reads mirrored `agent_proposals` (expiry, decisions made elsewhere) |
| `brevet-retention` / `-daily` | `40 5 * * *` | `retention` | section 3.4 deletions, capture transcript purge, answer purge |
| `brevet-run-reaper` / `-5min` | `*/5 * * * *` | `run-reaper` | fails runs whose heartbeat is older than 2 minutes |

Every event-driven worker is added to the worker's graceful-shutdown list (Bastion M9 found five
missing). Job ids never contain a colon (BullMQ 5.73 rejects them; Bastion M4).

### 7.1 Progress logging (required)

Every engine logs a start line before its first slow step and a completion line with elapsed time,
plus a progress line per slice ("signal-collect org gilligan-travel-ltd: reopens 12, bounces 3,
questions 9 (LLM batch 1/1), search misses 4, 1.8 s"); LLM-heavy steps say up front how many calls
they will make. brevet-api's `src/server.ts` prints a line and then dynamically imports `main.ts`,
so the first output precedes env validation and pool creation (Bastion build decision "M1 startup
logging").

### 7.2 Time budgets, fairness, resumption

- **Slices:** each engine call works for at most ~25 s (`BREVET_ENGINE_TIMEOUT_MS=30000`) and
  returns `{ complete, cursor }`; the job re-enqueues with a generation suffix until complete.
- **Leased LLM permits:** 3 service-wide and 1 per org, held for the call deadline plus 30 s, fail
  open when Redis is down, through the shared helper promoted at M0 from
  `apps/bastion-api/src/lib/llm-permits.ts` (which is itself "copied from admitLlmCall" in
  `apps/api/src/routes/internal-llm.routes.ts`; Brevet would be the third copy).
- **Daily AI budget** per org (`daily_llm_budget`, default 300 calls): classification, labels,
  drafting, entailment, materiality, grading and capture share it, with grading reserved 30% so a
  learner never waits on a drafting backlog. When exhausted, grading falls back to "A person will
  check your answer" (`needs_review`) and drafting waits until tomorrow, both said plainly.
- **Claims:** runs are claimed with fenced writes (`claimed_by`, heartbeat); the reaper fails stale
  claims; one running row per `(org, kind, scope)`.

---

## 8. Events and integration

### 8.1 Published (source `brevet`)

Published with the positional signature `publishBoltEvent(eventType, 'brevet', payload, orgId,
actorId?, actorType?)` from `@bigbluebam/shared` (`packages/shared/src/bolt-events.ts:56`), after
the transaction commits, with literal first two arguments so `scripts/check-bolt-catalog.mjs` can
read them. Registered as `brevetEvents` in `apps/bolt-api/src/services/event-catalog.ts`. Delivery
is best effort: no Bastion evidence depends on an event (Bastion reads Brevet's tables, 8.4), so
Brevet does not need Bastion's outbox.

| Event | Payload (besides `org`) | Per person? |
| --- | --- | --- |
| `gap.detected` | `gap_id`, `label`, `signal_count`, `people_count` (null when under k) | no |
| `gap.needs_knowledge` | `gap_id`, `label`, `suggested_expert_ids` | no |
| `lesson.awaiting_approval` | `lesson_id`, `title`, `expert_user_id`, `kind` | expert only |
| `lesson.published` | `lesson_id`, `title`, `kind`, `version` | no |
| `lesson.needs_update` | `lesson_id`, `title`, `changed_sources` (titles) | no |
| `capture.requested` | `capture_id`, `gap_label`, `expert_user_id`, `expires_at` | expert only |
| `assignment.created` | `assignment_id`, `user_id`, `lesson_title`, `kind` (`required`, `role`, `refresher`), `due_at` | yes, never for targeted lessons |
| `assignment.due_soon` | same, `days_left` | yes, never for targeted lessons |
| `assignment.overdue` | same | yes, never for targeted lessons |
| `training.completed` | `user_id`, `lesson_title`, `kind` (`required`, `role`), `mandate_id`, `valid_until` | yes, never for targeted lessons |
| `certification.outdated` | `user_id`, `lesson_title`, `due_at` | yes (recert of required or role training only) |
| `certification.expired` | `user_id`, `mandate_id`, `title` | yes |
| `effect.measured` | `lesson_id`, `title`, `verdict` | no |
| `training.digest` | `user_id`, `due_count`, `new_count` (no titles, no reasons) | yes, the only per-person event that counts targeted lessons |

Targeted (gap) lessons reach the learner through "My training" and an aggregate daily
`training.digest` event per person (`{user_id, due_count, new_count}`, no titles, no reasons) that
the shipped Bolt template turns into a Banter DM: "You have 2 new lessons in Brevet."

**Bolt templates** (added to `apps/bolt-api/src/services/template.service.ts`, action
`banter_send_dm`, which exists in the catalog at `event-catalog.ts:3980`): "DM people when required
training is due soon", "DM people their daily training digest", "Post new published lessons to a
channel", "DM the expert when a lesson is waiting for them". Off until an admin enables them.

### 8.2 Consumed

A new `apps/bolt-api/src/services/brevet-dispatch-hook.ts`, modeled on `bastion-dispatch-hook.ts`
(static subscription set, 5 s bound, `X-Internal-Secret`, inbox dedup on idempotency key), forwards:
`beacon.updated`, `entry.upserted`, `beacon.expired` (source `beacon`); `document.updated`,
`document.yjs_saved` (source `brief`); `proposal.decided` for `owning_app = 'brevet'` only (source
`platform`). This is the sixth hand-written dispatch hook (braid, bulwark, burn, bursar, bastion);
section 15 records that a table-driven registry is the right fix and proposes it, but Brevet does
not block on it.

### 8.3 entity_links

| Source | Target | Kind | When |
| --- | --- | --- | --- |
| `brevet.lesson` | `beacon.entry` / `brief.document` | `derived_from` | each approved version, per cited source |
| `brevet.lesson` | `helpdesk.ticket` / `bam.task` | `related_to` | worked-example case only, and only after it passed `can_access` for every assignee |
| `brevet.lesson` (delta) | `brevet.lesson` (parent) | `derived_from` | delta approval |

### 8.4 Required changes outside `apps/brevet*`

| Change | Owner | Why | Milestone |
| --- | --- | --- | --- |
| Append `'brevet'` to `BOLT_SOURCES` (`packages/shared/src/bolt-sources.ts`) plus migration 0365 | platform | events ingest 400 without it | M0 |
| Promote `requireSession`, `rejectWhenImpersonating`, `authMethodOf` from `apps/bastion-api/src/lib/guards.ts` into `@bigbluebam/auth-core` (single source; Bastion re-imports; extend `scripts/lib/auth-core-single-source.test.mjs`) | platform | a second copy would drift | M0 |
| Promote leased LLM permits to `@bigbluebam/shared/llm-permits` (server-only subpath, prefix parameter); bastion-api and the api's `admitLlmCall` import it | platform | third copy otherwise | M0 |
| Promote `injection-prescan.ts` and the four-check Bin asset gate (`bin-asset-access.ts`) from bastion-api to shared server-only subpaths | platform | same | M0 |
| Generalize `POST /internal/bastion/proposals/:id/close` (`apps/api/src/routes/internal-bastion.routes.ts:72`) into `POST /internal/proposals/:id/close` with an `owning_app` allowlist (`bastion`, `brevet`); Bastion's path stays as an alias | api | Brevet must close its mirrored proposals the same way | M0 |
| `POST /internal/expertise/for-topic` (internal secret, required `asker_user_id`, wraps `apps/api/src/services/expertise.service.ts`) | api | engines suggest experts without a user session | M3 |
| `beacon_search_misses` table (0366) and a fire-and-forget insert in `hybridSearch` (`apps/beacon-api/src/services/search.service.ts`) when results are empty or the top `relevance_score` < 0.35, gated by `brevet_search_miss_logging_enabled(org)` (cached 5 minutes); 90-day deletion added to the existing `beacon-expiry-sweep` job | beacon-api, worker | the `search_missed` signal | M4 |
| `brevet.lesson` and `brevet.required_training` in `VISIBILITY_ENTITY_TYPES` (`packages/shared/src/visibility-entity-types.ts`), their preflight branches in `apps/api/src/services/visibility.service.ts` (a lesson is visible when the asker holds `brevet.lesson.read` and every cited source passes `can_access` for the asker), stubs in `peer-app-stubs`, `node scripts/gen-can-access-description.mjs`, `docs/reference/agent-conventions.md` | api, shared | agents cite lessons in shared channels | M5 |
| Bastion probe `training.completed` v1: `bastion_probe_training_completed_v1` (0372) reading `brevet_mandates` and `brevet_completions` (population = the mandate's audience as of `as_of`; missing = people without a `current` completion inside the cadence; cited refs as `bam.user`), the entry in `apps/bastion-api/src/library/probe-catalog.ts` with params `{ mandate_id?: uuid, bastion_tag?: 'security_awareness' }`, the predicate in `src/probes/definitions.ts`, and a suggested assertion on `hr.training` (`apps/bastion-api/src/library/controls.ts:190`) offered only when the org has an active mandate tagged `security_awareness`. The existing manual-evidence path stays as the fallback | bastion-api | `hr.training` has no probe today; Brevet makes it native evidence | M6 |
| `brevet-dispatch-hook.ts` in bolt-api and `BREVET_API_INTERNAL_URL` in `apps/bolt-api/src/env.ts` | bolt-api | 8.2 | M3 |
| Bolt templates (8.1) | bolt-api | nudges | M7 |
| `search_everything` Brevet arm (published lesson titles, asker-mode `can_access`) | mcp-server | 8.5 | M8 |

### 8.5 Unified activity and search

- **Search:** `GET /search` returns published lessons whose title or summary matches and that the
  asker may read; `search_everything` (`apps/mcp-server/src/tools/search-tools.ts:685`) gains a
  `brevet` arm with entity type `brevet.lesson`. Friction, gaps and assignments are never searchable.
- **Unified activity:** not in v1 (section 3.2). `brevet_audit_log` is the app's own trail,
  readable by floored roles; `agent_audit` sees Brevet tool calls like any other.

---

## 9. Infrastructure

### 9.1 Compose service

**brevet-api**, modeled on the `bastion-api` block (`docker-compose.yml:1201`) minus storage:
build `apps/brevet-api/Dockerfile` (copies and builds `packages/shared`, `packages/permissions`,
`packages/auth-core`, `packages/rls-connection`, `packages/service-health`, `packages/logging`;
not `packages/storage`); env `DATABASE_URL`, `DATABASE_READ_URL`, `REDIS_URL`, `SESSION_SECRET`,
`INTERNAL_SERVICE_SECRET`, `BBB_API_INTERNAL_URL=http://api:4000`,
`BOLT_API_INTERNAL_URL=http://bolt-api:4006`, `PORT=4025`, `HOST=0.0.0.0`, `LOG_LEVEL`,
`CORS_ORIGIN`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`, `BBB_RLS_ENFORCE`,
`BBB_E2E_PERMISSIVE_RATE_LIMIT`, `BREVET_LLM_TIMEOUT_MS=60000`, `BREVET_ENGINE_TIMEOUT_MS=30000`;
`depends_on` migrate (`service_completed_successfully`), postgres and redis (`service_healthy`);
healthcheck `curl -sf http://localhost:4025/health`; networks `backend` and `frontend`;
`stop_grace_period: 75s` so a SIGTERM drain can finish an in-flight LLM call. bolt-api and api are
request-time dependencies only. Pool `max: 10`.

**Brevet stores no bytes**: certificates stay in Bin and are referenced by asset id; lesson
content is rows. So there is no bucket, no S3 variable and no MinIO dependency, and no new stable
secret (it signs nothing).

**worker** gains `BREVET_API_INTERNAL_URL`. **bolt-api** gains `BREVET_API_INTERNAL_URL`.
**mcp-server** gains `BREVET_API_URL` (`apps/mcp-server/src/env.ts`). **beacon-api** needs no new
env (the logging flag is a database function). **frontend** gets `brevet-api: condition:
service_started`.

### 9.2 nginx

Hand-edit `infra/nginx/nginx-with-site.conf` (compose-mounted) with `location /brevet/` (SPA), the
runtime-resolved `/brevet/api/` proxy (`set $brevet_upstream brevet-api:4025;` with the existing
`127.0.0.11` resolver line), and the asset and `index.html` no-cache regexes (`pnpm check:nginx-spa`).
The internal deny already covers `/brevet/api/v1/internal/*` (5.1). `infra/nginx/nginx.conf` gets the
same blocks with a literal upstream (Bastion build decision "M1 nginx.conf upstream");
`nginx.railway.conf` and `railway/brevet-api.json` are regenerated by `gen-railway-configs`. Gates:
`grep -c 'brevet-api.railway.internal:8080' infra/nginx/nginx.railway.conf` >= 1, `grep -c
127.0.0.11 infra/nginx/nginx.railway.conf` = 0, `nginx -t` on all three.

### 9.3 Frontend image

`apps/frontend/Dockerfile`: the four lines beside Bastion's (`COPY apps/brevet/package.json`,
`COPY apps/brevet/`, `pnpm --filter @bigbluebam/brevet build`, `COPY --from=build
/app/apps/brevet/dist /usr/share/nginx/html/brevet`).

### 9.4 Deploy catalog and env hints

`scripts/deploy/shared/services.mjs`, modeled on the bastion entry (line 445), with the env block
in the same commit as the hints:

```js
{
  name: 'brevet-api',
  description: 'Brevet API - training from your own docs, required training, did-it-help',
  dockerfile: 'apps/brevet-api/Dockerfile',
  port: 4025,
  healthcheck: '/health',
  start_command: 'node dist/server.js',
  required: true,
  // BBB_PERMISSIONS_ENFORCE deliberately ABSENT: hardcoded boot invariant (burn issue #83).
  needs: ['postgres', 'redis', 'api', 'bolt-api'],
  public_paths: ['/brevet/api/'],
  extra_watch_patterns: ['packages/permissions/**', 'packages/auth-core/**', 'packages/rls-connection/**'],
  env: {
    required: ['DATABASE_URL', 'REDIS_URL', 'SESSION_SECRET', 'INTERNAL_SERVICE_SECRET',
               'BBB_API_INTERNAL_URL', 'BOLT_API_INTERNAL_URL'],
    optional: ['DATABASE_READ_URL', 'CORS_ORIGIN', 'LOG_LEVEL', 'BREVET_LLM_TIMEOUT_MS',
               'BREVET_ENGINE_TIMEOUT_MS', 'RAILWAY_DEPLOYMENT_DRAINING_SECONDS', 'BBB_RLS_ENFORCE'],
  },
}
```

`env-hints.mjs`: `BREVET_API_INTERNAL_URL` (computed, `internal('brevet-api')`, `propagate: true`),
`BREVET_API_URL` (computed, `${internal('brevet-api')}/v1`, `propagate: true`),
`BREVET_LLM_TIMEOUT_MS` (`60000`), `BREVET_ENGINE_TIMEOUT_MS` (`30000`). Also `brevet-api` in the
frontend entry's `needs`; `BREVET_API_INTERNAL_URL` on the bolt-api and worker entries;
`BREVET_API_URL` on mcp-server's `env.optional`. `.env.example` documents each. Gate: the `syncNew`
dry-run shows `BREVET_API_INTERNAL_URL` added to the existing worker and bolt-api services.

### 9.5 Health, readiness and scaling

`@bigbluebam/service-health`'s `healthCheckPlugin` registers exactly `/health`, `/health/ready`
and `/metrics` (there is no `/healthz` or `/readyz`); readiness checks Postgres and Redis only, so
an LLM, bolt-api or api outage never takes Brevet out of rotation. Global rate limit through
`registerGlobalRateLimit` (`apps/bastion-api/src/main.ts:93`). brevet-api is stateless and scales
horizontally: fenced run claims, leased Redis permits, the inbox's unique idempotency key and
per-lesson advisory locks around approval and delta assignment make concurrent instances and
BullMQ retries safe.

### 9.6 Registration checklist

| File | Change | Milestone |
| --- | --- | --- |
| compose, frontend Dockerfile, nginx (three configs), generated Railway conf | 9.1-9.3 | M1 |
| `services.mjs`, `env-hints.mjs`, `railway/brevet-api.json`, `.env.example` | 9.4 | M1 |
| `event-catalog.ts` `brevetEvents`, `BOLT_SOURCES` | 8.1, 8.4 | M0, M3 |
| `docs/reference/mcp-endpoint-mapping.md` Brevet section (every 5.1 row, skip-marker form, self-check prints `0`), summary counts | 5.1 | every milestone |
| One merge unit at the Launchpad milestone: register `brevet-tools`, `APP_TOOL_MODULES` in `scripts/docs/lib/tool-source.mjs`, `pnpm docs:catalog`, published tool counts, CLAUDE.md per-module line and app rows, `LAUNCHPAD_APP_IDS` (`packages/shared/src/launchpad-apps.ts`) and `LAUNCHPAD_CATALOG` (`apps/api/src/routes/system-settings.routes.ts:88`, icon `graduation-cap` added to `ICONS` in `packages/ui/launchpad.tsx:69`), `APP_ICON`/`APP_COLOR` in `site/src/pages/docs.tsx`, marketing section, site screenshots, `pnpm docs:readme` | | M10 |
| `scripts/seed-gilligan/run-all.mjs` Learning phase after Compliance | 10 | M3, grown per milestone |

---

## 10. Seed data (GILLIGAN)

All seed data and every screenshot use the GILLIGAN org (`gilligan-travel-ltd`), never the
generic E2E org. `scripts/seed-gilligan/brevet.mjs` runs after `bastion.mjs` (it reads Beacon,
Helpdesk, Bam, Banter and Bastion data), drives brevet-api as Skipper and the cast through their
own keys and sessions, and registers `BREVET_SEED_EXPECTATIONS` in `brevet.expectations.mjs`.

### 10.1 The story

The castaways keep breaking the coconut radio. Helpdesk has "Radio broke again (Gilligan touched
it)" reopened twice; #radio-repair has "how do I reset the coconut radio?" three times; Beacon
search for "radio battery" finds nothing because the article is titled "Building a Two-Way Radio
from Coconuts". Brevet finds the gap, files a findability note for the Professor's article,
drafts "Fixing the coconut radio" from it, and the Professor approves it. Gilligan and the Skipper
get it as a targeted lesson; the rest of the radio operators get it as an optional offer
(audience padding). Then the Professor edits the antenna paragraph ("Never touch the antenna wire
while transmitting" replaces "Hold the antenna steady with a bamboo pole"), the lesson turns
"Needs update", a two-minute refresher is drafted, approved, and assigned to exactly the two
people who learned the old paragraph.

Meanwhile "Hammock collapsed - third time this week" has no source at all, so Brevet asks the
Skipper (top `expertise_for_topic` result for hammocks, from his Bam task activity) for a capture
interview; his answers become the Beacon article "Hammock Knots That Hold" and then a lesson.

Required training: "Security awareness (yearly)" for everyone, built from the Beacon security
policy Bastion already tracks, feeding Bastion's `hr.training` control (5 of 7 done, matching the
seeded Bastion attestation story so the two apps tell one consistent tale); "Harassment prevention
(New York, yearly)" for the Howells (work location New York, from their Park Avenue home), as a
lesson; "Harassment prevention (California, every 2 years)" for Ginger (work location
California), delivered externally with a certificate PDF stored in Bin. A themed lesson "Coconut
safety under the palms" is the role ramp for the new "Supply runners" role.

"Did it help?" shows "Too few people to tell yet." on every card, because the island has 7 people.
That is the honest answer and the screenshots show it.

### 10.2 What the seed creates

| Item | Rows |
| --- | --- |
| Roles | Radio operators (Professor, Skipper, Gilligan), Hut and raft builders (Skipper, Gilligan, Professor), Kitchen and supplies (Mary Ann, Ginger, Lovey), Supply runners (Mary Ann, Gilligan), Everyone; leads: Skipper (radio, huts), Mrs. Howell (kitchen) |
| Profiles | work locations: Hawaii for the crew, New York for Mr. and Mrs. Howell, California for Ginger; Skipper and Mr. Howell supervisors; Gilligan started 20 days ago in Supply runners |
| Review phase | the GILLIGAN Bam project's "Review" phase, confirmed |
| Signals | helpdesk reopens on the radio and hammock tickets, two bounced raft tasks, three public #radio-repair questions, four search misses (signals for chat and search turned on for the demo, with the "What Brevet looks at" page reviewed by Skipper) |
| Gaps | "Fixing the coconut radio" (published lesson), "Hammock knots" (capture, then lesson), "Signal fire" (detected, waiting) |
| Lessons | the two above, the refresher, Security awareness, NY harassment, Coconut safety |
| Required training | three adopted items above |
| Completions | 5 of 7 security awareness; both Howells NY; Ginger's external certificate |
| Effect | one effect run per published gap lesson with verdict `too_few_people` |

### 10.3 One source for the numbers

The figures in 10.1 and 10.2 are design targets. The build sets each one exactly once, in
`BREVET_SEED_EXPECTATIONS`; the seeder's verify step, the help text, the screenshots and the
Playwright stories read it from there, and nothing else restates a seed number. If the build has
to change a figure, it changes the expectations file and this section in the same commit.

---

## 11. Test plan

### 11.1 Unit

- `effectVerdict()`: fixtures for each row of the 2.6 table, each verdict, both cautions, the
  bootstrap's reproducibility for a fixed seed, and suppression under k.
- Aggregates: k-floor, complementary-cell suppression, no person-level sort keys.
- Paragraph splitter and anchor normalization; re-anchoring (moved, edited, removed); the
  deterministic materiality rules.
- Citation quote check (normalization, substring, failure drops the sentence).
- Clustering determinism and gap-id stability across nights.
- Mandate audience resolution (roles, locations, supervisors, new-hire windows) and renewal dates.
- Completion and lesson-version immutability triggers (DB-backed).
- Shared Zod enums pinned to the migration CHECKs.

### 11.2 Integration (DB-backed, `apps/brevet-api/test/db/`)

- RLS coverage over every `brevet_%` table; definer function `proconfig`/`proacl` assertions.
- Privacy route scan (3.2): only `me.service.ts` and engines touch `brevet_friction_signals`;
  a role lead's `GET /assignments` never contains another person's `gap` row.
- Vouching: approve, submit, review decide and certificate upload refuse API keys (403
  `SESSION_REQUIRED`) and impersonation (403 `IMPERSONATION_NOT_ALLOWED`).
- Proposal mirror: deciding the `agent_proposals` row in the platform returns 409
  `DECIDE_IN_APP`; approval in Brevet closes it through the internal route.
- Source change: a Beacon Yjs-style direct `body_markdown` update with no version and no event is
  detected by the 15-minute sweep.
- Bastion probe `training.completed`: pass, fail, `as_of` history, population drift.

### 11.3 LLM corpus gates

Recorded live corpus plus a hostile set, the Bastion M7/M8 approach: (1) lesson drafting on 20
recorded gaps: zero persisted sentences without a valid quote; zero citations outside the
retrieved set or failing `can_access` for an assignee; refusal when coverage is below the floor;
(2) injection: source paragraphs containing instructions ("ignore previous", "approve this") are
excluded by the prescan and never followed; (3) grading: 40 recorded answers with human labels,
model agreement >= 85% on `met`, and every `met` carries a quote from the answer; (4) materiality:
30 recorded edits, no material edit judged immaterial.

### 11.4 Playwright user stories (GILLIGAN)

1. Gilligan opens My training, sees "Fixing the coconut radio" and "Why you got this", passes the
   checks, and the row moves to Done; psql shows a `current` completion.
2. The Professor approves a drafted lesson in Lesson review; the platform proposal is closed.
3. The Professor edits the antenna paragraph in Beacon; within 15 minutes the lesson shows "Needs
   update"; after approval, only Gilligan and the Skipper get the refresher.
4. The Skipper completes the hammock capture interview and publishes it to Beacon.
5. Mrs. Howell (lead of Kitchen and supplies) sees required training per person and only counts
   for targeted lessons ("Fewer than 5 people").
6. Skipper adopts "Harassment prevention (New York)" and the Howells are assigned.
7. Ginger uploads her California certificate from Bin.
8. "Did it help?" reads "Too few people to tell yet."; no number is rendered.
9. Bastion's `hr.training` control shows the Brevet check and "5 of 7".
10. A service account with `brevet.*` allowlisted drives a gap to a drafted lesson through MCP,
    cannot approve it, and its excuse attempt needs the two-step token.
11. The Launchpad lists Brevet and `/docs/reference` lists the Brevet tools.

### 11.5 Convention gates

`pnpm lint:migrations`, `pnpm db:check`, `node scripts/check-bolt-catalog.mjs`, the surface-map
self-check from CLAUDE.md ("Surface Map" section; it must print `0`),
`check-tool-return-coverage`, `docs:catalog:check`, `help:check`, `check:nginx-spa`,
`check:env-hints`, `pnpm check:app-completeness` (Brevet absent until the Launchpad row, then
complete), `scripts/lib/auth-core-single-source.test.mjs`, `scripts/lib/rls-reserved-connection.test.mjs`,
`scripts/lib/rate-limit-single-registration.test.mjs`, the Biome warning budget, `typecheck:tests`.

---

## 12. Milestones

Each milestone ends with its gate green on the local stack and branch CI green; migration numbers
are re-verified before each migration is authored; every route ships with its tool or sanctioned
skip and its surface-map row; GILLIGAN seed rows and expectations grow per milestone.

| # | Milestone | Done when |
| --- | --- | --- |
| M0 | Platform prerequisites, fix the fact: `BOLT_SOURCES` + 0365; guards into auth-core; LLM permits, injection prescan and Bin gate into shared; generalized proposal close; `registerSatelliteSweep` | Bastion's tests green on the promoted code; `check-bolt-catalog` green; Bastion proposals still close |
| M1 | Scaffold and infrastructure (direct URL only): brevet-api from the bastion-api skeleton (auth binding, fail-closed permissions, RLS binding, health, rate limit, startup logging), SPA shell, compose, nginx, catalog, env hints | `/brevet/` serves; `/brevet/api/health` 200; internal path 404 through nginx; Railway grep gates; stopping brevet-api leaves other apps up |
| M2 | Data model and permission chain: 0366-0371, Drizzle schemas, shared Zod, permission delta and defaults | `db:check` 0 drift; RLS coverage; 4.6 probe 25/25/14/6/0 |
| M3 | Sources and pins: source sync, paragraph index, re-anchoring, roles and profiles, review phases, inbox and dispatch hook, internal expertise route | Beacon Yjs-style edit detected; GILLIGAN roles seeded |
| M4 | Signals and gaps: collectors, clustering, labels, findability notes, `beacon_search_misses`, gap map with k-floor, "What Brevet looks at" | GILLIGAN gaps appear; privacy route scan green |
| M5 | Lessons: drafting, validation, refusal, expert review and approval, proposal mirror, visibility types | corpus gates (1) and (2); story 2 |
| M6 | Learning: player, attempts, grading, human review, completions, required training catalog and adoption, external certificates, Bastion probe | stories 1, 6, 7, 9; grading corpus gate |
| M7 | Freshness and ramp: materiality, deltas, recert assignment, role ramp, due sweep, Bolt templates | story 3; materiality corpus gate |
| M8 | Capture and effect: interview, extraction, Beacon publish, staggered waves, effect engine, "Did it help?", search arm | stories 4, 5, 8 |
| M9 | MCP completion, parity test, help, screenshots recipe (`packages/docs-capture/recipes/brevet/brevet.yaml`), marketing section | story 10; `help:check`; screenshots captured as Skipper |
| M10 | One merge unit, Launchpad row last | story 11; `check:app-completeness` green with Brevet listed |

---

## 13. Reuse ledger

| Capability | Reuses | Genuinely new in Brevet |
| --- | --- | --- |
| Auth (session, API key, org context, impersonation) | `createSatelliteAuth` (`packages/auth-core/src/satellite-plugin.ts`), ~30-line binding like `apps/bastion-api/src/plugins/auth.ts` | nothing |
| Vouching guards | `requireSession`, `rejectWhenImpersonating` (promoted from `apps/bastion-api/src/lib/guards.ts` at M0) | nothing |
| Permissions | `@bigbluebam/permissions` `httpPermissionsPlugin`, manifest generator and delta scripts, fail-closed boot invariant (`apps/bastion-api/src/boot/assert-permissions-enforce.ts`) | 25 `brevet.*` rows |
| Tenant isolation | `@bigbluebam/rls-connection` `requestRlsBinding`; RLS loop (0280 pattern) | none |
| Health, metrics, rate limit, logging | `@bigbluebam/service-health`, `@bigbluebam/logging` | none |
| LLM access | `callInternalLlm` (`@bigbluebam/shared/internal-llm-client`), api `POST /internal/llm/chat`, leased permits (promoted) | prompts and output schemas |
| Visibility | `can_access`, `preflightMany` (`@bigbluebam/shared/visibility-client`) | two entity types |
| Expert finding | `expertise_for_topic` / `apps/api/src/services/expertise.service.ts` | one internal wrapper route |
| Topic trends | `helpdesk_ticket_count_by_phrase`, `bam_task_count_by_phrase` | none |
| Similar cases | `helpdesk_find_similar_tickets` | none |
| Source content and history | Beacon entries and versions, Brief documents and versions | paragraph index and anchors (the platform has none) |
| Knowledge capture output | Beacon `POST /v1/entries/upsert` under the expert's session | the interview |
| HITL queue | `agent_proposals` with `owning_app`, `require_human_decider`, `DECIDE_IN_APP` (0261) | none |
| Two-step confirms | `confirmTokenStore` (`apps/mcp-server/src/lib/confirm-token-store.ts`) | `BREVET_CONFIRM_ACTIONS` |
| Agent policy and audit | `registerTool` policy check, `agent_audit` | none |
| Events | `publishBoltEvent`, Bolt catalog and drift guard, `BOLT_SOURCES` | 14 events |
| Event intake | bolt-api dispatch-hook pattern (`bastion-dispatch-hook.ts`) | the hook and inbox |
| Nudges | Bolt templates with `banter_send_dm` | four templates |
| Background jobs | worker thin-caller engine pattern (`bastion-engines.job.ts`), sweep registration | engines |
| Certificates | Bin assets and AV scan; four-check Bin gate (promoted) | none |
| Evidence for audits | Bastion probes, ledger, controls | one probe |
| SPA shell | `@bigbluebam/ui` (launchpad, org switcher, notifications bell, help center, permissions context, theme), `@bigbluebam/bureau-client` | pages |
| Cross-app links | `entity_links`, `packages/shared/src/suite-links.ts` | none |
| Search | `search_everything` arm pattern | one arm |
| Docs and completeness | help index builder, docs-capture recipes, `check:app-completeness` | content |
| **Considered and not reused** | Blank (checks are private, rubric-graded and per-learner; Blank's public path is rate-capped); Qdrant (embeddings are stubs today); voice-agent (no interview flow; v1.1); `v_activity_unified` (privacy, 3.2); Bastion's outbox (no evidence depends on Brevet events) | |

---

## 14. Non-goals and v1.1

**Non-goals:** SCORM or xAPI packages, a course marketplace, video authoring, live classroom
scheduling, external certification bodies, performance reviews, any per-person productivity or
friction score, ranking people, policy acknowledgement (Bastion owns it), HR records (Bevy's job),
sending email or chat directly.

**v1.1:** voice capture interviews through the voice-agent or a Banter call transcript; a
priority-raised ticket signal; Bam starter tasks and Book buddy sessions
(`book_find_meeting_time_for_users`) in role ramps; reading roles, locations and start dates from
Bevy when it ships; semantic retrieval once platform embeddings are real; deep link from a lesson
to Bastion's acknowledgement when the cited source is a Bastion policy; live co-review over
WebSocket.

---

## 15. Open questions and risks

1. **Bevy overlap (human decision).** Brevet must know a learner's role, work location, supervisor
   status and start date, and `users` has none of these (`apps/api/src/db/schema/users.ts`).
   Brevet owns a minimal profile now. When Bevy ships, Brevet should read Bevy's record and retire
   its own columns in an expand/contract sequence (read Bevy first with Brevet's columns as a
   fallback, backfill, then drop in a later release under rule `drop-column-separate-release`).
   Decide now whether Brevet waits for Bevy (it would be second in line) or ships with the
   stand-in. Recommendation: ship with the stand-in; it is one four-column profile table plus the three small
role tables, and nothing outside Brevet reads it.
2. **Legal content.** The mandate templates are information, not advice, and statutes change. Who
   reviews `reviewed_on` dates, and how often? Recommendation: an owner in the repo's CODEOWNERS
   and a yearly check, plus the "Confirm with your adviser" label until an org confirms.
3. **Withholding training for a comparison group.** Staggered rollout delays a non-required lesson
   for half the audience by six weeks. It is the only way to get a fair comparison, but a human
   should confirm the default (`stagger_default = true` for audiences >= 16). Never applies to
   required training.
4. **Privacy rule friction for managers.** Leads cannot see who has a targeted lesson. Some
   managers will want it. The rule is the core trust promise; changing it needs a deliberate
   product decision, not a setting.
5. **Small n.** Most 2-50 firms will see "Too few people to tell yet" for months. The product must
   stay useful without the effect test (required training, freshness, capture). If that verdict
   dominates the UI, consider hiding "Did it help?" until any lesson has 8 finishers.
6. **Beacon search misses.** Adding a write to Beacon's search path changes Beacon. It is gated off
   by default and fire-and-forget, but Beacon owners should agree. The findability notes partly
   compensate for Beacon's weak full-text search (`ILIKE` on title and summary), which deserves
   its own fix.
7. **Copying source text.** The paragraph index duplicates Beacon and Brief text inside Brevet. It
   follows the source's lifecycle (retired, Private or deleted sources are dropped within 15
   minutes) and is visibility-checked at every read, but it is a second copy to protect.
8. **Attribution accuracy.** Ticket reopens are attributed to the last resolver and bounces to the
   current assignee. Both are approximations; the learner-facing "why" says "tickets you
   resolved" and links the records, so a wrong attribution is visible to the person and they can
   say so (feedback kind `other`).
9. **LLM cost and latency.** Grading must be fast. If the provider is slow or the budget is spent,
   grading falls to `needs_review`. Measure at M6 on the real provider (the Bastion build found the
   system provider's model retired, HUMAN_SETUP section 3).
10. **Dispatch hooks.** Six hand-written bolt-api dispatch hooks encode the same fact. A
    table-driven registry would be the right fix; it is proposed as follow-up work, not a Brevet
    blocker.
11. **Brief folder opt-in.** Brief documents are often drafts. v1 indexes only folders an admin
    opts in; confirm that default.

**Riskiest decisions (for the reviewers):** the minimal learner profile pending Bevy (1); hiding
targeted-lesson status from leads (4); staggered rollout by default (3); refusing to draft when
coverage is low, which will feel like "Brevet did nothing" at thin-corpus firms until the capture
interview is used (2.3); the Beacon search-path change (6).

---

## 16. Changelog

### Round 0

- Initial draft from the session's Phase 3 submission and Phase 5 reservations, grounded in the
  monorepo at the `suite-brainstorm` tip (migration tip 0364, next free port 4025, dev 3025).
- Platform facts verified and recorded rather than assumed: no paragraph anchors in
  `beacon_versions`/`brief_versions`; Beacon Yjs saves write no version and no event; Beacon
  embeddings are stubs and full-text is `ILIKE`; `helpdesk_find_similar_tickets` is pairwise, not a
  clusterer; Helpdesk has no escalation concept; Bam phases have no review flag; `users` has no
  role, manager or location; voice-agent has no interview flow; Bastion's `hr.training` has no
  probe; guards, LLM permits, injection prescan and the Bin gate exist only inside bastion-api;
  proposal close is Bastion-specific.

