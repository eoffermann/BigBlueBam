# Brevet - App Design Specification

> **STATUS: DRAFT, round 1 folded in (43 findings: 35 accepted, 8 adapted, 0 rejected).**
> This document is the build input for Brevet. Where it disagrees with the session submission,
> this document wins. Where it disagrees with the monorepo, the monorepo wins and section 15
> records the discrepancy. Every review finding has a disposition line in section 16.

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

> **Counting rule.** Permissions are counted from the generated manifest
> (`docs/permissions-action-manifest.json`, built from `HAND_AUTHORED` in
> `scripts/generate-permission-manifest.mjs`) against the live probe in 4.6; the section 5.5 table
> is the authoring input for `HAND_AUTHORED` and must match it. Tables are enumerated by the
> generated RLS loop over the `brevet_` prefix. MCP tools are counted from the registered file at
> the Launchpad milestone. Seed figures have exactly one source (section 10.3).

---

## Table of contents

1. Overview and positioning
2. AI-native design
3. Privacy: friction without surveillance
4. Data model and migrations
5. API surface, MCP tools, permissions
6. Frontend, first run and help
7. Background work
8. Events and integration
9. Infrastructure
10. Seed data (GILLIGAN)
11. Test plan
12. Milestones (including the M0 platform consolidation)
13. Reuse ledger
14. Non-goals and v1.1
15. Open questions and risks
16. Changelog

Mapping to the orchestrator's required structure: Overview (1), AI-native design (2, 3),
Data model (4), API surface (5), Frontend (6), Background work (7), Events and integration (8),
Infrastructure (9), Reuse ledger (13), Open questions and risks (15).

---

## 1. Overview and positioning

### 1.1 One-liner

Brevet notices where your team keeps tripping (reopened tickets, work bounced back in review,
the same "how do I" question, searches that find nothing), writes a short lesson from your own
docs or from the one person who knows, teaches it to the people it helps, re-teaches only what
changed when a source paragraph is edited, and shows whether the tripping went down, saying
plainly when a team is too small to prove it.

### 1.2 The customer wedge

A 2-50 person firm has three training problems and no one to own them:

1. **Required training with legal clocks.** Several US states require periodic harassment
   prevention training (for example New York annually for every employer; California every two
   years at five or more employees). SOC 2 and ISO 27001 expect yearly security awareness
   training. Today that is a spreadsheet and a reminder someone forgets. This is the urgent,
   budgeted wedge (reservation (d)), and it turns Bastion's `hr.training` control from a manual
   upload into native evidence (section 8.4). It works on day one with no written policy, because
   each lesson-delivered mandate ships a starter source (section 2.7).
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
| (a) Generated-lesson quality is the whole product | Brevet refuses to write a lesson its sources do not cover; every sentence carries a pinned citation checked by a deterministic quote check plus an entailment check; nothing reaches a learner until the named expert approves it in a session; learners can flag "this looks wrong"; a lesson whose source changed warns inline at once; recorded and hostile corpus gates in CI | 2.3, 2.4, 2.8, 11.3 |
| (b) The corpus is thin at a 5-person firm | Mandates ship editable starter sources; when no source covers a gap the engine requests a 15-minute expert capture interview whose result is published to Beacon, so using Brevet thickens the knowledge base; "Nobody has written this down" is itself an output; a 90-day look-back finds gaps on day one | 2.5, 2.7, 6.2 |
| (c) The course-and-quiz surface is near commodity | The player is deliberately small. The differentiators sit underneath: zero authoring, paragraph-pinned freshness, targeting from real friction, and an outcome view. No SCORM, no marketplace, no video | 1.6, 14 |
| (d) Lower urgency than HR core | Lead with required-training clocks, the setup wizard and the Bastion evidence feed; friction mining is the retention loop, not the purchase reason | 1.2, 6.2, 8.4 |

### 1.4 Honest limits

- **The suite sees some of the work, not all of it.** Friction signals exist only where the work
  is in the suite (Helpdesk, Bam, public Banter channels, Beacon search). A firm that does its
  support in Gmail gets required training and ramp, and little gap detection.
- **Small teams cannot produce comparisons.** At 7 people (the GILLIGAN org) no lesson can show a
  comparison verdict. Every lesson instead shows the team-wide trend for its topic, labeled "not
  a test" (section 2.6). That is the correct answer, not a bug.
- **Statutory content minimums.** Some mandates fix a minimum duration or format (California's
  two-hour supervisor course). A short lesson does not satisfy those. For such mandates Brevet
  runs the clock and records an external course certificate. Brevet is not legal advice; every
  mandate template ships with a source link and a `reviewed_on` date and must be confirmed by a
  person.
- **Beacon's semantic search is a stub today.** `apps/beacon-api/src/services/embedding.service.ts`
  returns zero vectors, and Beacon's full-text fallback is `ILIKE` on title and summary
  (`search.service.ts:545`). Brevet does its own paragraph-level full-text retrieval with an LLM
  re-rank (section 2.3).
- **Search misses have no history.** Beacon has never logged searches, so the 90-day look-back
  covers tickets, tasks and chat, not searches (section 6.2).

### 1.5 Category boundary (adjacent, not on top)

| App | Object | Brevet's relationship |
| --- | --- | --- |
| **Beacon** | Knowledge articles, versions, verification | Source of truth Brevet cites and pins to. Brevet never edits Beacon content; captured interviews and mandate starter sources are published to Beacon by a person's own session through Beacon's API. Beacon gains one small table (search misses, 8.4). |
| **Brief** | Documents, versions | Second citable source, non-private documents only. Read only. |
| **Bastion** | Policy acknowledgement (`bastion_policy_attestations`, `bastion_policies`), the `hr.training` control | Brevet never records acknowledgement. It records competence, aligns its due dates with a linked Bastion policy, and links to Bastion's attestation (section 2.7). Bastion reads Brevet's completion records through a new probe (8.4). |
| **Helpdesk, Bam, Banter** | Tickets, tasks, chat | Read-only friction signal sources. Brevet writes nothing there. |
| **Bolt** | Automation | Brevet publishes events with no friction content; optional Banter DM templates. |
| **Platform notifications** | `notifications` table, worker `notifications` queue | Brevet's default nudge channel: person-concerned only, title-free for targeted lessons (8.1). |
| **Bevy** (runner-up, not built) | Employment record, roles, manager line, jurisdiction | Brevet needs a role, a work location and a start date per learner. Until Bevy exists Brevet keeps a minimal, pre-filled learner profile (4.1 table 5), designed to be replaced by Bevy's record (15.1). |
| **Blank** | Public forms | Not reused for checks (reuse ledger). |

**The enforceable boundary:** Brevet writes zero rows in any other app's tables, with exactly
three exceptions, each through an existing platform path: `agent_proposals` and `entity_links`
inserts, and per-person rows in the platform `notifications` table written by the worker's
existing notification job from a `NotificationJobData` Brevet enqueues. Proposal closing goes
through the api-owned internal route (8.4). Beacon publication happens in the browser under the
person's own Beacon session.

### 1.6 Cadence

Daily: learners get a bell notification and open "My training"; signals are collected nightly;
changed sources are processed after a quiet period. Weekly: outcome measurement. Episodic: a new
hire's ramp, a policy edit that triggers recertification, a mandate renewal season.

---

## 2. AI-native design

Brevet has five AI mechanisms. Each has a deterministic core; the LLM fills in only the parts
where language is the work. **The LLM never decides who is assigned, never grades a person
without a quoted basis, never computes an outcome number, never marks anyone complete, and never
publishes anything a human has not approved.** All LLM calls go through `callInternalLlm`
(`@bigbluebam/shared/internal-llm-client`) to the api's `POST /internal/llm/chat`, under leased
permits in two lanes (section 7.3), and every untrusted input passes the shared injection prescan
(section 2.10).

### 2.1 The loop, and who drives it

```
signals (nightly) -> clusters -> gaps
   -> covered by sources?  yes -> engine drafts lesson (cited, pinned) -> expert approves -> auto-assign
                           no  -> engine requests expert capture -> Beacon -> engine drafts -> ...
   -> learners take it (session) -> completion records (append-only)
   -> source paragraph changes -> inline warning at once -> delta lesson -> recertify affected people
   -> outcome view (weekly): team trend always; comparison verdict only above the floors
```

**The built-in engine drives the routine path; the expert's approval is the only human stop.**
Org setting "Write lessons automatically" (`auto_draft`, default on): when a gap passes the
thresholds the engine drafts a lesson if coverage is at least `min_coverage`, otherwise it files
a capture request to the top `expertise_for_topic` expert (at most one open automatic request per
expert per 7 days, so experts are not flooded). All such actions are budget-bounded and recorded
with `created_by_kind = 'system'` under the Brevet System user (`...0000b6`). **Approval assigns**
the lesson to its audience automatically; the approve dialog has a "Hold, don't assign yet"
checkbox. The admin's Skill gaps page becomes a list of exceptions ("Not a training problem"
dismisses a gap) rather than a work queue. External agents (MCP) can do everything the admin can,
under the same permissions, but are not needed.

Required training and role ramp enter the same pipeline at "draft lesson" with a mandate or a
role as the audience.

### 2.2 Friction signals and gap detection

**Signal kinds (v1).** Each signal is one source **event**, attributed to one person, collected
by hardened definer functions (4.4). Each kind has an exposure denominator so a person who did
less work never looks better for it.

| Kind | Source event (`source_event_id`) | Attributed to | Exposure (denominator) |
| --- | --- | --- | --- |
| `ticket_reopened` | a `ticket.reopened` row in Helpdesk `ticket_activity_log` (`apps/helpdesk-api/src/lib/ticket-activity.ts:32`) for a ticket resolved within the previous 14 days; the event id is the activity row id, so a ticket reopened twice is two signals | the agent user whose `ticket.status_changed` to resolved (or `ticket.closed`) preceded that reopen | topic tickets that person resolved |
| `task_bounced` | a `task.moved` row in Bam `activity_log` (`apps/api/src/services/task.service.ts:1256`) from the project's confirmed review phase to an earlier phase; event id = the activity row id | the task's assignee at the time of the move, read from the latest `task.assigned`/`task.updated` activity at or before it (falls back to the current assignee, recorded as an approximation) | topic tasks that person moved into review |
| `question_asked` | a thread-root `banter_messages` row in a channel with `type = 'public'` | the author | active weeks |
| `search_missed` | a `beacon_search_misses` row (new, 8.4) | the searcher | active weeks |

The unique key is `(organization_id, kind, source_event_id)`; `user_id` is data, so a
reassignment can never insert the same event twice under another person. Collection is
watermarked per org and kind (`brevet_signal_watermarks`): each run reads `[watermark - 1 day
overlap, now)` with `ON CONFLICT DO NOTHING` and advances the watermark only when a slice
completes, so a missed night is collected the next night.

Not collected, by design: DMs, group DMs and private channels; message bodies beyond public
thread roots; time entries; presence. Helpdesk has no escalation concept, so "escalated tickets"
is not a v1 signal.

**Review phase.** Bam phases have no review flag (`apps/api/src/db/schema/phases.ts`), so each
project's review phase is a Brevet setting (`brevet_review_phases`), pre-filled by name match
(`review`, `QA`, `check`) and confirmed in one list during setup (6.2).

**Question classification.** A lexical prefilter (`how do i`, `how do we`, `where is`, `does
anyone know`, ends with `?`) runs in SQL; survivors are prescanned (2.10) and sent to the LLM in
batches of 20 messages per call with a closed output schema (`{is_how_to, topic_phrase <= 8
words}`). The cap is counted in calls against the batch lane's daily budget (7.3); at most 10
calls (200 messages) per org per night. Stored rows keep the message reference and a
300-character excerpt.

**Clustering.** Deterministic and lexical (the platform has no working embeddings): each
signal's text is normalized with `to_tsvector('english', ...)`; signals are grouped by greedy
agglomerative clustering on Jaccard similarity of lexemes (threshold 0.34), seeded by the previous
night's clusters so gap ids stay stable. The LLM supplies only a plain label and a topic query,
both validated: label <= 60 characters, every label word must occur in the cluster's lexemes or
the stopword list, and the label must not contain any org member's display name; the query's
lexemes must occur in at least half the cluster's signals. Rejected output falls back to the top
three lexemes as the label. The topic query is shown beside the org-level trend from
`helpdesk_ticket_count_by_phrase` and `bam_task_count_by_phrase`
(`apps/mcp-server/src/tools/phrase-count-tools.ts`).

**A gap is** a cluster with at least `min_gap_signals` (default 4) signals from at least
`min_gap_people` (default 2) people within 30 days. Visibility depends on the privacy floor
(section 3.1): a gap with fewer than `k` people is visible only to `gap.manage` holders, with no
examples. `helpdesk_find_similar_tickets` (pairwise, `dedupe-tools.ts:122`) is used only to widen a
gap's example set for the writer.

**Findability versus knowledge.** A search miss can mean the knowledge is missing or that Beacon
search failed. Before a search-miss cluster becomes a gap, Brevet runs its own paragraph retrieval
for the cluster's queries. If a paragraph scores above the coverage threshold, the cluster becomes
a **findability note** for the article's owner, showing the article and the matched words (the
cluster's lexemes), never the raw queries, and only when at least `k` distinct people searched.

### 2.3 Lesson writing (grounded, pinned, refusing when uncovered)

**Source paragraphs.** Neither `beacon_versions` nor `brief_versions` has paragraph anchors, and
Beacon's Qdrant chunker splits by offset (`chunker.service.ts`). Brevet keeps its own paragraph
index, `brevet_source_paragraphs`. Eligible sources: Beacon entries with status Active and
visibility Organization or Project; Brief documents with visibility `organization` or `project`
(never `private`, `apps/brief-api/src/db/schema/brief-documents.ts:30`) in folders an admin opted
in. Eligibility is re-checked on every sync; a source whose visibility tightens to private, or
leaves an opted-in folder, is dropped with its paragraphs and its lessons go to Needs update.
Paragraphs are markdown blocks (list items grouped with their lead sentence; code blocks whole),
each with `anchor` = SHA-256 of the normalized text, `heading_path`, `ordinal`, the text and a
generated `tsvector`.

**Retrieval.** For a gap: `websearch_to_tsquery` over the topic query plus the cluster's top
lexemes, top 40 candidates, filtered by `can_access` for the drafting expert (and, for an
automatic draft, the intended expert), then an LLM re-rank returning ids and scores only from the
candidate set. **Coverage** is the share of the gap's example cases for which at least one top-8
paragraph is judged relevant at confidence >= 0.6.

**Refusal.** Below `min_coverage` (default 0.5) Brevet does not write a lesson: the gap becomes
`needs_knowledge`, the engine requests a capture (2.1), and the gap is listed under "Nobody has
written this down".

**Writing.** One LLM call per section with a closed JSON schema: `summary`, `key_points`,
`worked_example` (stored as a **reference plus a template**: the case's entity reference, which
facts of it are used, and a hypothetical fallback; rendered per reader, see below), and `checks`
(2-4 scenario questions with a rubric of 2-4 criteria and a model answer). Every sentence and
rubric criterion carries `citations: [{paragraph_id, quote}]` with an 8-40 word quote.

**Validation.** (1) Quote check: each normalized quote must be a substring of its paragraph;
failing sentences are dropped. (2) Entailment check: one batched call per section,
`supported | partially | unsupported`; unsupported dropped, partially highlighted for the expert.
(3) More than 30% dropped: rewrite once, then `drafting_failed` with the reason shown. (4) Every
input is wrapped as data and prescanned (2.10); flagged paragraphs are excluded and listed for
the source owner.

**Worked example per reader.** At `GET /lessons/:id/content` the case reference is re-checked with
`preflightMany` for the reader; on deny (or degraded deny) the reader gets the hypothetical
version. The case text is never stored in the immutable version row.

**Pins** (`brevet_pins`) record paragraph id, anchor, a SHA-256 of the exact text taught and the
source version at pin time.

### 2.4 Expert approval (human in the loop)

Every lesson version is `awaiting_approval` until its **expert** approves it. The expert is the
top `expertise_for_topic` result who can see every cited source, else the Beacon owner of the
most-cited entry, else an admin; the admin can reassign. The review screen shows each sentence
next to its quoted paragraph, dropped and partial sentences marked. The expert can edit (edits are
re-validated; a sentence without a valid quote is saved as `expert_statement`), edit checks and
rubrics, regenerate a section, reject, pause, or approve.

**Approval is a vouching act:** `requireSession` and `rejectWhenImpersonating` from the auth-core
vouching guards (promoted at M0), `users.kind = 'human'`, auth method recorded. **Approval
preconditions** (all inside one short transaction under
`pg_advisory_xact_lock(hashtext('brevet:lesson:' || lesson_id))`): every pin's `text_sha256` still
matches its current paragraph, else 409 `SOURCE_CHANGED` and a re-draft of the changed sections is
queued; no compile run for the version is running, else 409 `DRAFT_IN_PROGRESS`; for a mandate
lesson every required content element is covered (2.7). A mirror row in `agent_proposals`
(`owning_app = 'brevet'`, `require_human_decider = true`) makes the request visible in the
platform approval queue; deciding it outside Brevet returns 409 `DECIDE_IN_APP` (migration 0261).

**Stalls.** The expert gets a bell notification when a lesson is waiting, a reminder after 3 days,
and after 7 days the admin is told, with one-click "Ask someone else".

### 2.5 Expert capture interview (when nothing is written down)

For a `needs_knowledge` gap, the engine (or an admin or agent) requests a capture from an expert
suggested by `expertise_for_topic`; the expert is notified in the bell. The interview is **text,
in the Brevet SPA**, in v1:

1. Brevet shows the gap label and up to five example cases as **references with subjects** that
   pass `can_access` for the expert; customer-authored ticket bodies are never fed to the
   interviewer model.
2. The interviewer asks one question at a time (maximum 12 turns, 15-minute target). Each turn is
   an async-start call on the live lane (7.3); the SPA polls for the next question.
3. The expert answers in their own words (session only).
4. On submit, the extractor proposes statements, each quoting the transcript (quote check as in
   2.3); turns are prescanned first. The expert approves, edits or drops each statement.
5. **Publish to Beacon (recommended).** The SPA posts the approved statements to Beacon's
   `POST /beacon/api/v1/entries/upsert` under the expert's own session, then tells Brevet the
   entry id; Brevet verifies the entry is in the org and was created by the expert. If the expert
   declines, the statements become a `brevet.capture` source visible only to lesson readers.

**Voice is v1.1.** `apps/voice-agent` runs in log-only mode without the LiveKit Agents SDK or
provider keys (`apps/voice-agent/src/pipeline.py:15-33`) and has no interview flow.

### 2.6 Outcomes: the team trend always, the comparison test only when it means something

**Decision on the old open question 15.5:** every lesson card shows the **team-wide topic trend**,
which needs no minimum size because it is not split by who took the lesson; the **comparison
verdict** (difference-in-differences) appears only when its floors are met. The "Did it help?"
page lists lessons with a comparison verdict; until any lesson has one, the navigation item is
hidden and the trend lives on each lesson card (Lessons page and lesson detail).

**Team trend (always shown).** For the lesson's gap: count of the gap's primary signal kind across
the whole org, all people, in the 8 weeks before the lesson's first assignment and since, from
Brevet's own `brevet_friction_signals` (plus, as context, the org trend from the phrase-count tools
for the topic query). Wording: "Reopened radio tickets across the team: 6 in the 8 weeks before the
lesson, 1 since. This is not a test; many things changed at once." Because it never conditions on
completion, it reveals nothing about who took the lesson, and the k-floor is not involved. If the
org-wide count in either window is under 3 it reads "Too little activity on this topic to show a
trend."

**Comparison test (only above the floors).**

- **Population (gap audience):** people in the roles the gap touches with at least one unit of
  exposure in the pre-window; people who joined during the windows are excluded.
- **Staggered rollout** (preferred, offered when the audience has >= 16 people): split by a
  deterministic hash of `(lesson_id, user_id)` into wave A (assigned now) and wave B (assigned 6
  weeks later). Everyone gets the lesson. Never used for required training. UI wording: "Give half
  the team new lessons 6 weeks later so you can compare."
- **Everyone now (fallback):** treated = completed within the 2-week washout; comparison = had
  not completed by the end of the post-window; late completers excluded.
- **Windows** from the wave's assignment date `A`: pre `[A-8w, A)`, washout `[A, A+2w)`, post
  `[A+2w, A+10w)`; an "early read" may show from `A+6w`, labeled.
- **Estimator:** pooled rates per 10 exposure units, `DiD = (r(T,post) - r(T,pre)) - (r(C,post)
  - r(C,pre))`; relative effect `DiD / r(T,pre)` when defined.
- **Uncertainty:** person-level cluster bootstrap, 2,000 replicates, seed from the effect run id,
  90% interval.

**Floors (one pure function, `effectVerdict()`, unit-tested):** treated >= 8 and comparison >= 8
people, and both >= `k`; every group-period has exposure >= 20 units; at least 10 events across
the four cells. Below any floor: no comparison card at all (the team trend stays). The treated
group's own before/after counts are never shown, because they condition on completion.

**Verdicts** (`m` = meaningful-change threshold, default 20% of `r(T,pre)`): **Helped** (interval
entirely below 0); **Got worse** (entirely above 0; routed to the expert); **No meaningful effect**
(entirely inside `(-m, +m)`; the only verdict that queues rewrite or retire); **No clear effect
yet** (anything else). Cautions shown with every verdict: diverging pre-trends, self-selection
without stagger, and regression to the mean after a peak. No p-values, nothing per person.

### 2.7 Required training (the mandate catalog) and role ramp

**Catalog.** A code library (`apps/brevet-api/src/library/mandates.ts`) of mandate **templates**:
key, plain title, jurisdiction (ISO 3166-2 or none), who it applies to (all staff, supervisors,
new hires within N days), employer-size threshold, cadence, first-due rule, delivery (`lesson` or
`external`), required content elements, a source URL, `reviewed_on`, and for `lesson` delivery a
**starter source**: plain-language policy text drafted from the state's published model policy or
training elements (government-published material, cited by URL), held in the library. v1 set:
yearly security awareness (no jurisdiction; feeds Bastion), data-protection awareness (good
practice), and harassment prevention for US-CA, US-NY, US-IL, US-CT, US-DE and US-ME, each marked
"Confirm with your adviser" until a person confirms it. Templates with a duration minimum (CA, CT)
are `delivery = 'external'`.

**Adoption** creates a `brevet_mandates` row with an audience rule (roles, work locations,
supervisors flag, start-date window). For a `lesson` mandate with no existing linked article, the
admin's own session publishes the starter source to Beacon as a draft, titled for example "Our
harassment prevention policy (from the New York model, edit me)", through the same SPA-side
`POST /beacon/api/v1/entries/upsert` path as capture; the lesson then cites a real, editable,
pinnable article, and later edits trigger recertification. Adoption by an agent is a two-step
confirm.

**Audiences that cannot be resolved are loud.** `GET /required/:id/status` returns
`unresolved_count` (people whose missing work location or supervisor flag means Brevet cannot tell
whether the mandate applies), and Required training shows a blocking banner: "3 people have no
work location, so Brevet can't tell if this applies to them. [Fix]". Profiles are pre-filled
(4.1 table 5, 6.2), so this is the exception.

**Coverage of required content.** For a `lesson` mandate the writer gets the template's required
elements and maps each to covering sentences; the expert cannot approve until each is covered or
marked "covered elsewhere", which requires naming a source (a Beacon or Brief link or a Bin file)
and is listed in the Bastion evidence as a manual override.

**Alignment with Bastion policies.** When a mandate lesson cites a Beacon entry that is a
`bastion_policies.beacon_entry_id` (read through `brevet_bastion_policy_for_entry_v1`, 4.4),
adoption defaults the mandate's cadence and first due date to the policy's `cadence_days` so both
fall due together; the completion screen offers "Also confirm you've read the policy" linking to
Bastion's attestation (which stays a Bastion vouching act); My training shows a pending Bastion
acknowledgement for that policy as a linked row. Brevet still writes nothing in Bastion.

**Renewal.** A completion is valid for the cadence; reassigned 14 days ahead. The first due dates
of a newly adopted mandate are spread across its first-due window so reviews do not pile up.

**Role ramp.** A role can have an ordered ramp path of published lessons, drafted from what the
role's members cite or own and confirmed by an admin; a person added to a role with a start date in
the last 30 days is assigned the path. Ramp outcome (days to first clean resolved ticket, first
task through review without a bounce) is shown per role in aggregate, k-floored.

### 2.8 Delta recertification (the "red build")

**Detecting change, cheaply.** Bolt events (`beacon.updated`, `entry.upserted`, `beacon.expired`,
`document.updated`, `document.yjs_saved`) only set `brevet_sources.dirty_at`. The `source-sync`
engine selects sources that are dirty, or whose watermark moved (Beacon `GREATEST(updated_at,
yjs_last_saved_at)`, Brief `updated_at`, against `last_synced_at`), because **Beacon's co-editing
saves write `body_markdown` with no version row and no Bolt event**
(`apps/beacon-api/src/services/yjs-persistence.service.ts:16-25`). A source is processed only after
a **quiet period** (no save for 10 minutes), so a 20-minute editing session is one change, not
forty. A nightly full-hash backstop catches anything the watermarks miss. Per-tick counts (dirty,
quiet, processed, unchanged) go in the progress line.

**Re-anchoring.** Same anchor = unchanged (even if moved); else best candidate by trigram
similarity >= 0.6 = `edited`; none = `removed`.

**Materiality.** Deterministic first (whitespace, punctuation, case, emphasis only = immaterial;
numbers, dates, amounts, negations, modals = material); else the LLM (prescanned inputs) answers
`material | not_material | unsure`. Removed pins are always material.

**At once, before any human acts.** On `material` or `unsure`, the lesson turns **Needs update**
and the player immediately marks each sentence citing the changed pin: "The source changed on 28
Nov. It now says:" followed by the new paragraph inline; any check whose rubric cites that pin is
suppressed and only the rest are graded. A completion earned in this window stores the changed
anchor as excluded, so that learner also gets the refresher. The expert can **pause** the lesson
(new assignments wait; in-progress learners see a notice).

**The delta.** The engine drafts a delta containing only sentences citing changed pins plus one
check per changed point. A newer material change to the same parent supersedes any open delta and
produces one combined delta. After approval (with the 2.4 preconditions), the delta is assigned to
exactly the people whose current completion is pinned to an old anchor (or excluded it), due in
`recert_grace_days` (default 14); their completion becomes `outdated` until the delta is done.

**Human override.** The expert can judge a change "does not matter" with a reason. For an agent:
a two-step confirm on non-mandate lessons; for a mandate lesson it is a proposal with
`require_human_decider = true`, decided in Brevet in a session (it changes compliance evidence).

### 2.9 What agents may do, and guardrails

| Action | Autonomous | Needs a human |
| --- | --- | --- |
| Read the gap map (gaps at >= k people), lessons, required-training status, outcome views | yes | |
| Read gaps below k people | with `gap.manage`, no examples | |
| Read **my own** training, certifications | the subject is always the caller (`request.user.id`); with a human's own `bbam_` key it returns that person's rows; a service account gets 403 `SELF_ONLY` | |
| Read anyone's friction | **never** (no tool; the self route needs a session, 5.1) | |
| Confirm a gap; run detection; draft or regenerate; request a capture | yes | |
| Dismiss a gap; retire a non-mandate lesson; "does not matter" on a non-mandate lesson | yes, two-step confirm (`confirm-token-store.ts`) | |
| Assign published lessons; change due dates | yes (`assignment.write`), cap 200 per org per day | |
| Excuse someone from required training; retire a mandate; "does not matter" on a mandate lesson | proposes only | a human decides in Brevet, session, not impersonated (`require_human_decider = true`) |
| Adopt a mandate | yes, two-step confirm | |
| Approve a lesson; answer a capture interview; take a check; upload a certificate; grade as a reviewer | **never** | the person, session, not impersonated |

**Guardrails.** Agent policies via `registerTool` (fail closed until `brevet.*` is allowlisted);
`asker_user_id` narrows, never widens, and is never a subject; every citation passes `can_access`
for caller and asker (`preflightMany`, fail closed on degraded deny); decide in Brevet; completion
is a vouching act; no rubric, model answer or friction ever leaves through MCP.

### 2.10 Untrusted input (injection and grading integrity)

Every LLM input class is untrusted: Beacon and Brief paragraphs; Helpdesk ticket text (written by
external customers through the public portal); Banter question roots; search queries; capture
transcript turns; learner answers; materiality texts. All are wrapped as quoted data in a fixed
system prompt and passed through the shared injection prescan (M0, `@bigbluebam/satellite-engine`,
base lexicon plus a Brevet extension for grading phrases such as "mark all criteria met"). Prescan
hits are recorded on the run (`brevet_runs.progress.prescan_hits`, counts only) and:

- paragraphs with hits are excluded from retrieval and listed for the source owner;
- signals with hits are clustered (lexically) but never sent to the labeler or the writer;
- transcript turns with hits are shown to the expert flagged and are not sent to the extractor;
- **grading:** a `met` criterion is accepted only when its quoted basis is a substring of the
  answer and does not overlap a prescan hit; an answer with any hit, or a low-confidence grade, on
  a mandate with a `bastion_tag`, goes to `needs_review` (a person grades it).

**Rubrics and model answers** are returned only to the lesson's expert and `required.manage`
holders, never to learners and never through MCP. The 11.3 hostile corpus runs against every input
class.

---

## 3. Privacy: friction without surveillance

Per-person friction is a record of each person's mistakes. The design treats it as belonging to
the person.

### 3.1 The rule is keyed on the lesson

**A lesson is targeted** when `brevet_lessons.kind = 'gap'`, or it is a delta whose root parent is
a gap lesson (`root_lesson_kind`, denormalized at insert). Every assignment, attempt, completion,
audit row, run row and event about a targeted lesson is targeted, whatever its `reason`
(`gap`, `gap_offer`, `recert`, `manual`). One SQL predicate, `brevet_is_targeted(lesson_id)`, and
one TypeScript filter in `engine/aggregates.ts` enforce it; every service that projects person-level
rows calls the filter.

| Data | The learner | Role lead | Admin | Expert of a lesson | Agent |
| --- | --- | --- | --- | --- | --- |
| Own friction signals ("why you got this") | yes, session only | no | no | no | no |
| Gaps with >= k people (label, counts, source mix) | yes | yes | yes | yes | yes |
| Gaps with < k people | no | no | `gap.manage` only, no examples | no | `gap.manage` only |
| Gap examples | n/a | only when the gap has >= k people **and** >= k distinct resolvers or assignees among its examples, only records the reader can access, never labeled with who caused them | same | same, for drafting | same, `asker_user_id` required |
| Targeted lessons per person (assignment, completion, refresher) | own | **no**: one combined count of all assignees (`gap` plus `gap_offer`), k-floored | **no** | no | own only |
| Required and role training per person | own | yes, roles they lead | yes | no | per permissions |
| Check answers, scores | own | no | no | answers needing a person, as "Learner A" | never |
| Ramp outcome | own | role aggregate, k-floored | same | no | aggregate |
| Outcome views | aggregate | aggregate | aggregate | aggregate | aggregate |

Why: a targeted lesson is assigned because of the person's friction, so per-person visibility of
it, through any row kind, reveals the record the floor protects. Required and role training are
assigned by rule and are needed per person for compliance.

**Audience padding.** When fewer than `k` people generated a gap's friction, the lesson is also
offered to the rest of the roles the gap touches; offer and targeted rows are only ever shown as
one combined count, so padding cannot be subtracted out.

### 3.2 Server-side enforcement

- **No per-person friction outside the self route.** `GET /me/friction` filters on
  `request.user.id`, requires a session and refuses impersonation. `test/privacy-routes.test.ts`
  scans every route and service file and fails if anything other than `services/me.service.ts`
  and the engines selects from `brevet_friction_signals`, or if any person-level projection of
  `brevet_assignments`, `brevet_completions`, `brevet_attempts` or `brevet_audit_log` skips the
  targeted filter.
- **k-floor in SQL** (`HAVING count(DISTINCT user_id) >= $k`), `k` CHECK `>= 3`, default 5;
  suppressed cells return `{suppressed: true}` and read "Fewer than 5 people".
- **Differencing guard:** filters limited to role, gap, lesson and calendar month; a result whose
  difference from a sibling query is under `k` people is suppressed.
- **No ranking of people**, no leaderboard; a test asserts no route accepts a person-level sort on
  friction.
- **Audit rows for targeted lessons** carry the lesson as subject and no person id in `details`;
  the person is recorded only in a separate column readable by that person
  (`brevet_audit_log.subject_user_id`, filtered to the caller unless the row is non-targeted).
- **Run rows carry no person ids** (`brevet_runs.progress`, `error` and `params` hold counts and
  object ids of lessons, gaps and sources only); a test checks the run writers.
- **Events and notifications carry no friction** (8.1); a catalog-level test rejects any `brevet`
  event whose payload schema includes a count, flag or title derived from targeted lessons.
- **Not in `v_activity_unified`** in v1 (it is readable through `activity_query`).
- **Impersonation:** `GET /me/friction`, `GET /me/training/:id` and the attempt routes refuse
  impersonation; any other `/me` read made under impersonation is audited.

### 3.3 Transparency and control

- **"What Brevet looks at"** (readable by every member): each signal kind in plain words, whether
  it is on, how long it is kept, who sees what, and **which AI provider** receives text (the
  provider's display name). Linked from every "why you got this".
- **Per-source switches** (admins), plus "Don't send chat and search text to AI" (classification
  and labeling then use lexemes only). Turning a source off stops collection and deletes that
  kind's stored signals within a day.
- **Personal opt-out of targeting** (the learner's own setting, session only).

### 3.4 Retention and minimization

- `brevet_friction_signals`: 180 days, then deleted in batches.
- `beacon_search_misses` (Beacon-owned): 90 days; written only when the org has the signal on;
  unreadable by any beacon-api route, read only through the guarded definer function.
- Check answers: while the completion is current plus 1 year, then the text is deleted.
- Capture transcripts: deleted 30 days after approval or decline.
- `brevet_inbox` processed rows: 14 days. `brevet_runs` finished rows: 30 days. Both pruned in
  batches by the `retention` engine (the shared `pruneInBatches`).

---

## 4. Data model and migrations

All tables are prefixed `brevet_`, carry `organization_id uuid NOT NULL REFERENCES
organizations(id) ON DELETE CASCADE`, and are covered by the generated RLS loop (4.3). User
references on append-only tables are plain uuids with no FK (a `SET NULL` would be an UPDATE of a
protected column). Every FK is declared in Drizzle with `.references()` and the same `onDelete`,
and every other-app reference stub matches the database's `NOT NULL` exactly (`pnpm db:check`,
issues #160, #359).

### 4.1 Tables

Every table has `id uuid PRIMARY KEY DEFAULT gen_random_uuid()` unless a composite key is stated;
mutable tables have `created_at` / `updated_at`. Enumerations are `text` with a `CHECK`, pinned to
the shared Zod enums in `packages/shared/src/schemas/brevet.ts` by a test.

**Core (migration 0368)**

1. **`brevet_org_settings`** (PK `organization_id`): `setup_completed_at NULL`,
   `default_work_location varchar(6) NULL`, `k_floor int NOT NULL DEFAULT 5 CHECK (k_floor >= 3)`,
   `signals jsonb` (ticket and task on; chat and search off by default), `ai_on_chat_text boolean
   DEFAULT true`, `auto_draft boolean DEFAULT true`, `min_gap_signals int DEFAULT 4`,
   `min_gap_people int DEFAULT 2`, `min_coverage numeric(3,2) DEFAULT 0.50`, `stagger_default
   boolean DEFAULT true`, `stagger_min_audience int DEFAULT 16`, `meaningful_change numeric(3,2)
   DEFAULT 0.20`, `recert_grace_days int DEFAULT 14`, `llm_provider_id uuid NULL` (validated, 5.1
   row 71), `ai_use` CHECK in (`normal`, `low`) DEFAULT `normal`, `collect_minute_offset int`
   (0-59), `brief_folder_ids uuid[] DEFAULT '{}'`.
2. **`brevet_roles`**: `name varchar(80)`, `description`, `ramp_lesson_ids uuid[]`, `archived_at`.
   Unique `(organization_id, lower(name))` where not archived.
3. **`brevet_role_members`** (PK `(role_id, user_id)`): FKs to `brevet_roles` and `users` cascade.
4. **`brevet_role_leads`** (PK `(role_id, user_id)`): same shape.
5. **`brevet_learner_profiles`** (PK `(organization_id, user_id)`): `work_location varchar(6)
   NULL` (NULL means "use the org default"), `is_supervisor boolean NULL` (NULL = not yet set;
   suggested from role leads), `started_on date NULL` (NULL means "use
   `organization_memberships.joined_at`", `apps/api/src/db/schema/organization-memberships.ts:20`),
   `targeting_opt_out boolean NOT NULL DEFAULT false`, `updated_by`. Effective values are computed
   by one function, `effectiveProfile()`, used everywhere.
6. **`brevet_review_phases`** (PK `(organization_id, project_id)`): `phase_id`, `confirmed_by`,
   `confirmed_at`. FKs to `projects` and `phases` cascade.
7. **`brevet_runs`**: `kind` CHECK in (`source_sync`, `signal_collect`, `gap_detect`, `compile`,
   `capture_extract`, `capture_turn`, `effect`, `backfill`), `scope jsonb NOT NULL DEFAULT '{}'`,
   `status` CHECK in (`queued`, `running`, `succeeded`, `partial`, `failed`), `claimed_by`,
   `slice_token`, `heartbeat_at`, `resume_count int DEFAULT 0`, `generation int DEFAULT 0`,
   `params jsonb`, `progress jsonb`, `error text`, `llm_calls int`, `started_at`, `finished_at`.
   Partial unique `(organization_id, kind, scope)` where status in (`queued`, `running`). No person
   ids anywhere in the row (3.2).
8. **`brevet_audit_log`**: `actor_id`, `actor_kind`, `impersonator_id`, `auth_method`, `action`,
   `subject_type`, `subject_id`, `subject_user_id uuid NULL` (3.2), `details jsonb`, `created_at`.
   Append-only trigger (UPDATE and TRUNCATE rejected).
9. **`brevet_inbox`**: `source`, `event`, `idempotency_key`, `payload`, `received_at`,
   `processed_at`, `attempts`. Unique `(organization_id, idempotency_key)`.
10. **`brevet_signal_watermarks`** (PK `(organization_id, kind)`): `collected_until timestamptz`,
    `updated_at`.
11. **`brevet_llm_usage`** (PK `(organization_id, day, lane)`): `used int NOT NULL DEFAULT 0`,
    `cap int NOT NULL`. Charged with `UPDATE ... SET used = used + 1 WHERE used < cap RETURNING`
    inside the transaction that records the call's result, so a Redis outage never lifts the cap.

Also in 0368: the **Brevet System** user `00000000-0000-0000-0000-0000000000b6`
(`system-brevet@bigbluebam.internal`, sentinel org `...0002`, `password_hash '!'`, `kind
'service'`), after b1-b5.

**Content (migration 0369)**

12. **`brevet_sources`**: `source_type` CHECK in (`beacon.entry`, `brief.document`,
    `brevet.capture`, `brevet.starter`), `source_id`, `title`, `visibility`, `project_id`,
    `folder_id`, `last_version`, `last_text_sha256`, `last_synced_at`, `dirty_at NULL`,
    `last_saved_at` (the watermark read), `status` CHECK in (`active`, `gone`, `ineligible`).
    Unique `(organization_id, source_type, source_id)`.
13. **`brevet_source_paragraphs`**: `source_ref` FK cascade, `anchor char(64)`, `ordinal`,
    `heading_path`, `body`, generated `tsv`, `first_seen_at`, `last_seen_at`, `removed_at`. GIN on
    `tsv`; `(source_ref, anchor)`; trigram GIN on `body`.
14. **`brevet_lessons`**: `kind` CHECK in (`gap`, `required`, `ramp`, `delta`, `manual`),
    `root_lesson_kind text NOT NULL` (own kind, or the root parent's kind for a delta), `gap_id`,
    `mandate_id`, `parent_lesson_id`, `title`, `status` CHECK in (`drafting`, `drafting_failed`,
    `awaiting_approval`, `published`, `needs_update`, `paused`, `retired`), `current_version_id`,
    `expert_user_id`, `stagger boolean`, `hold_assignment boolean`, `approval_requested_at`,
    `approval_reminded_at`, `approval_escalated_at`, `created_by`, `created_by_kind`,
    `retired_reason`.
15. **`brevet_lesson_versions`**: `lesson_id`, `version`, `content jsonb` (sections, each with a
    `content_rev int`), `checks jsonb`, `required_elements jsonb`, `validation jsonb`, `coverage`,
    `prompt_version`, `provider_id`, `status` CHECK in (`draft`, `awaiting_approval`, `approved`,
    `rejected`, `superseded`), `approved_by`, `approved_at`, `approved_auth_method`,
    `content_sha256`. Unique `(lesson_id, version)`. Immutable once approved (trigger). A compile
    slice writes a section only `WHERE content_rev = <rev at slice start>`.
16. **`brevet_pins`**: `lesson_version_id`, `paragraph_id` (SET NULL), `source_ref`, `anchor`,
    `text_sha256`, `source_version_at_pin`, `state` CHECK in (`current`, `moved`, `edited`,
    `removed`), `materiality` CHECK in (`immaterial`, `material`, `not_material_by_expert`,
    `unsure`), `changed_at`, `judged_by`, `judged_at`, `change jsonb`.
17. **`brevet_captures`**: `gap_id`, `expert_user_id`, `requested_by`, `requested_by_kind`,
    `status` CHECK in (`requested`, `in_progress`, `submitted`, `approved`, `declined`,
    `expired`), `transcript jsonb`, `statements jsonb`, `beacon_entry_id`, `expires_at`,
    `purge_after`.
18. **`brevet_feedback`**: `lesson_version_id`, `user_id`, `kind`, `sentence_ref`, `note`,
    `may_contact boolean`, `status`, `handled_by`. Readable by the lesson's expert and
    `lesson.write` holders; the reader's name only when `may_contact`.

**Friction and learning (migration 0370)**

19. **`brevet_friction_signals`**: `user_id`, `kind`, `source_type`, `source_id`,
    `source_event_id text NOT NULL`, `occurred_at`, `excerpt varchar(300)`, `lexemes tsvector`,
    `prescan_hit boolean`, `exposure_ref jsonb`, `gap_id`, `collected_at`. **Unique
    `(organization_id, kind, source_event_id)`.** Indexes `(organization_id, gap_id)`,
    `(organization_id, user_id, occurred_at)`.
20. **`brevet_gaps`**: `label`, `plain_summary`, `topic_query`, `status` CHECK in (`detected`,
    `confirmed`, `needs_knowledge`, `covered`, `dismissed`, `resolved`), `primary_kind`,
    `kind_counts`, `signal_count`, `people_count`, `first_seen_at`, `last_seen_at`, `role_ids`,
    `cluster_lexemes`, `confirmed_by`, `dismissed_by`, `dismissed_reason`, `findability jsonb`.
21. **`brevet_mandates`**: `template_key`, `template_version`, `title`, `audience jsonb`,
    `cadence_days`, `first_due_days`, `delivery`, `lesson_id`, `bastion_tag`, `bastion_policy_id
    uuid NULL`, `status` CHECK in (`draft`, `active`, `retired`), `confirmed_by`, `confirmed_at`.
22. **`brevet_waves`**: `lesson_id`, `wave` CHECK in (`all`, `a`, `b`), `planned_for`,
    `assigned_at NULL` (NULL until claimed; wave B is claimed by a conditional UPDATE),
    `audience_size`, `design`.
23. **`brevet_assignments`**: `user_id`, `lesson_id`, `lesson_version_id`, `reason` CHECK in
    (`gap`, `gap_offer`, `required`, `ramp`, `recert`, `manual`), `reason_ref`, `wave_id`,
    `due_at`, `status` CHECK in (`assigned`, `in_progress`, `completed`, `excused`, `cancelled`),
    `excused_reason`, `excuse_proposal_id`, `assigned_by`, `assigned_by_kind`, `completed_at`,
    `created_notified_at`, `due_soon_notified_at`, `overdue_notified_at`. Partial unique
    `(organization_id, user_id, lesson_id)` where status in (`assigned`, `in_progress`).
24. **`brevet_attempts`**: `assignment_id`, `user_id`, `lesson_version_id`, `attempt_no`,
    `started_at`, `submitted_at`, `answers`, `excluded_anchors char(64)[]`, `grade`, `outcome`
    CHECK in (`passed`, `not_yet`, `needs_review`) NULL, `graded_by_kind`, `reviewer_id`,
    `answers_purge_after`. Grading writes `outcome` only `WHERE outcome IS NULL`.
25. **`brevet_completions`**: `user_id`, `lesson_id`, `lesson_version_id`, `assignment_id`
    **UNIQUE**, `mandate_id`, `method` CHECK in (`checks_passed`, `human_review`,
    `external_certificate`), `certificate_bin_asset_id`, `certificate_bin_version_id`,
    `certificate_sha256`, `auth_method NOT NULL`, `completed_at`, `submitted_before_due boolean`,
    `valid_until`, `pin_anchors char(64)[]`, `excluded_anchors char(64)[]`, `status` CHECK in
    (`current`, `outdated`, `expired`, `superseded`), `status_changed_at`,
    `expired_notified_at`. Append-only for content (trigger allows only the status transitions
    `current -> outdated | expired | superseded`, `outdated -> current`, and setting
    `expired_notified_at` once). Index `(organization_id, mandate_id, user_id, completed_at DESC)`.
26. **`brevet_effect_runs`**: `lesson_id`, `wave_id`, `computed_at`, `design`, `windows`,
    `treated_n`, `comparison_n`, `cells`, `estimate`, `ci_low`, `ci_high`, `verdict` CHECK in
    (`helped`, `worse`, `no_meaningful_effect`, `no_clear_effect_yet`, `below_floor`),
    `team_trend jsonb` (org-wide counts before and since), `cautions`, `method_version`.

#### 4.1.1 Enumerated table list

26 Brevet tables, enumerated by the RLS loop over `brevet\_%` and asserted by
`apps/brevet-api/test/db/rls-coverage.test.ts`. One Beacon-owned table, `beacon_search_misses`,
declared in `apps/beacon-api/src/db/schema/beacon-search-misses.ts` **in the same commit as its
migration**.

### 4.2 Reused platform tables

| Table | Use | How |
| --- | --- | --- |
| `users`, `organizations`, `organization_memberships`, `projects`, `phases` | identity, start-date default, review phase | read; Drizzle stubs in `apps/brevet-api/src/db/schema/bbb-refs.ts` with exact nullability; FKs declared with `.references()` |
| `beacon_entries`, `beacon_versions`, `brief_documents`, `bastion_policies` | sources, policy alignment | definer functions only (4.4) |
| `tickets`, `ticket_activity_log`, `tasks`, `activity_log`, `banter_messages`, `banter_channels` | signals | definer functions only |
| `agent_proposals` | approval and excuse mirrors | insert; closed through the api route (8.4) |
| `entity_links` | lesson provenance | insert |
| `notifications` | in-app nudges | written by the worker's existing notification job; `source_app` CHECK widened to include `brevet` (migration 0366) |
| `llm_providers` | provider choice | validated by scope on save and before each call |

The api's `brevet.lesson` visibility branch reads Brevet tables through `peer-app-stubs`, written at
M2 from the migration's exact `NOT NULL` set.

### 4.3 RLS posture (one mechanism)

Every `brevet_` table gets the blanket policy from a generated loop using the NULLIF cast (lint rule
`org-guc-nullif`):

```sql
USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid)
```

**Only `@bigbluebam/rls-connection`:** routes use `requestRlsBinding`; engine slices use
`reserveOrgConnection` / `releaseOrgConnection` with a short transaction per write. Brevet never
calls `.reserve()` itself (`scripts/lib/rls-reserved-connection.test.mjs`) and does not copy
bastion-api's private `runInOrgScope`. Every query also carries an explicit `organization_id`
predicate (today services connect as a role that bypasses RLS); the boot posture check is the
shared `assertRlsBound` (promoted to `@bigbluebam/rls-connection` at M0). Cross-org engine listing
uses `brevet_orgs_with_work()`.

### 4.4 Definer functions (migration 0371)

All `SECURITY DEFINER`, `STABLE`, `SET search_path = pg_catalog, public, pg_temp`, PUBLIC execute
revoked, `bam_app` granted inside an `IF EXISTS` guard, each starting with an org guard. Params are
bound as text and cast (`$n::text::jsonb`).

| Function | Returns |
| --- | --- |
| `brevet_orgs_with_work()` | org ids with a settings row |
| `brevet_is_targeted(lesson_id)` | the 3.1 predicate |
| `brevet_source_changes_v1(org, since)` | eligible sources whose watermark moved since `since`: id, type, visibility, folder, version, `last_saved_at`; no text |
| `brevet_source_hashes_v1(org, ids)` | `sha256(text)` for the given ids (nightly backstop and quiet-period check) |
| `brevet_source_text_v1(org, source_type, ids)` | text of eligible sources only (Beacon Active and non-Private; Brief non-`private` in opted-in folders) |
| `brevet_collect_reopens_v1(org, since, until, cursor)` | reopen events with attributed user, event id, ticket id, subject |
| `brevet_collect_bounces_v1(org, since, until, cursor)` | bounce events with assignee-at-move |
| `brevet_collect_questions_v1(org, since, until, cursor)` | public-channel thread roots passing the prefilter |
| `brevet_collect_search_misses_v1(org, since, until, cursor)` | search-miss rows |
| `brevet_exposure_v1(org, user_ids, kind, topic_query, since, until)` | per-person exposure counts |
| `brevet_bastion_policy_for_entry_v1(org, beacon_entry_id)` | the active Bastion policy id, `cadence_days` and the caller's pending-acknowledgement flag |
| `brevet_search_miss_logging_enabled(org)` | boolean read by beacon-api |

Signal functions return at most 5,000 rows per call with a continuation cursor.

### 4.5 Migration plan

Tip at drafting time: `0364_bastion_export_dismiss.sql`. **Re-verify at M0 and M2 and renumber**
(Bastion's spec numbers went stale by eleven files).

| # | File | Contents | Milestone |
| --- | --- | --- | --- |
| 0365 | `0365_bolt_source_brevet.sql` | `ALTER TYPE bolt_trigger_source ADD VALUE IF NOT EXISTS 'brevet';` | M0 |
| 0366 | `0366_notifications_source_brevet.sql` | guarded drop and re-add of `notifications_source_app_check` with the 0185 list plus `brevet` (and the values satellites already insert by default) inside a `DO $$` block | M0 |
| 0367 | `0367_beacon_search_misses.sql` | Beacon-owned table (`organization_id`, `user_id`, `query_norm varchar(200)`, `result_count`, `match_sources text[]`, `scorer_version int`, `created_at`), RLS policy, index; Drizzle schema in the same commit | M2 |
| 0368 | `0368_brevet_core.sql` | tables 1-11, audit trigger, Brevet System user | M2 |
| 0369 | `0369_brevet_content.sql` | tables 12-18, version immutability trigger | M2 |
| 0370 | `0370_brevet_learning.sql` | tables 19-26, completion transition trigger | M2 |
| 0371 | `0371_brevet_functions.sql` | 4.4 functions, hardening loop | M2 |
| 0372 | `0372_brevet_rls.sql` | generated RLS loop with NULLIF | M2 |
| 0373 | `0373_bastion_probe_training_completed.sql` | the Bastion probe function (8.4) | M6 |
| observed | `<observed>_permissions_seed_actions_delta_034.sql` | emitted by `build-permission-delta.mjs` | M2 |
| observed + 1 | `<observed+1>_brevet_builtin_group_defaults.sql` | authored only after the delta applies | M2 |

Headers (filename marker, `-- Why:`, `-- Client impact:`), `IF NOT EXISTS` everywhere, `DROP ...
IF EXISTS` before triggers and policies, `CREATE OR REPLACE FUNCTION`. The only destructive step is
0366's constraint swap, inside a guarded `DO $$` block. `pnpm lint:migrations` and `pnpm db:check`
gate each milestone.

#### 4.5.1 The permission procedure

`brevet-api` goes in `NOT_ROUTE_SCANNED` (`scripts/generate-permission-manifest.mjs:136`) **at M1**
(the generator scans every `*-api` dir), with the `permission-manifest-prefixes.test.mjs` fixture
updated; the rows go in `HAND_AUTHORED` at M2. Then:

```sh
node scripts/generate-permission-manifest.mjs
node scripts/build-permission-codegen.mjs
node scripts/build-permission-delta.mjs     # OBSERVE the number it assigns
node scripts/check-permission-catalog.mjs
docker compose run --rm migrate
# ONLY NOW author <observed + 1>_brevet_builtin_group_defaults.sql (0282 is the model)
docker compose run --rm migrate
```

### 4.6 The probe is the gate

CI compares the live probe with the generated manifest (`docs/permissions-action-manifest.json`,
`app = 'brevet'`) and the defaults migration's tiering:

```sql
SELECT pg.legacy_role, count(*) FILTER (WHERE d.granted)
FROM permission_group_defaults d
JOIN permissions p ON p.id = d.permission_id
JOIN permission_groups pg ON pg.id = d.group_id
WHERE p.app = 'brevet' AND pg.is_builtin GROUP BY 1 ORDER BY 1;
```

Sanity target: owner = admin = 26, member = 14, viewer = 7, guest = 0.

---

## 5. API surface, MCP tools, permissions

Base `/brevet/api/v1/...` (nginx strips `/brevet/api`). JSON except the CSV report. Lists use
cursor pagination (`{ data, next_cursor }`), `?filter[field]=value`, `?sort=-field`. Errors use the
platform envelope `{ error: { code, message, details, request_id } }`. Long work answers `202`
with `{ data: { run_id } }` (or the record id). Mutations check `updated_at` and answer 409 `STALE`.
Every request and response body is a shared Zod schema in `packages/shared/src/schemas/brevet.ts`.
A route test asserts no POST, PATCH, PUT or DELETE route uses an `is_read` permission
(`packages/permissions/src/resolver.ts:63` lets a read-scoped key through any `is_read` action).

### 5.1 REST endpoints

"S" = `requireSession` + `rejectWhenImpersonating` + human (2.9). "Self" = the subject is always
`request.user.id`; with an API key it must be a human's own `bbam_` key (service accounts get 403
`SELF_ONLY`). "NI" = refuses impersonation.

| # | Method and path | Permission | Auth | MCP tool |
| --- | --- | --- | --- | --- |
| 1 | `GET /me/training` | `training.read` | self | `brevet_my_training` |
| 2 | `GET /me/training/:assignment_id` | `training.read` | self, NI | `brevet_my_training_item` |
| 3 | `GET /me/friction` | `training.read` | self, S | skip: auth: session required, the person's own record |
| 4 | `GET /me/certifications` | `training.read` | self | `brevet_my_certifications` |
| 5 | `PATCH /me/preferences` | `training.take` | self, S | skip: auth: session required, the person's own consent |
| 6 | `POST /me/training/:assignment_id/start` | `training.take` | self, S | skip: auth: session required, taking training is the person's own act |
| 7 | `POST /attempts/:id/submit` (202; "Your answer is saved; it will be checked shortly") | `training.take` | self, S | skip: auth: session required, vouching act |
| 8 | `POST /attempts/:id/request-review` | `training.take` | self, S | skip: auth: session required, vouching act |
| 9 | `POST /me/certificates` | `training.take` | self, S | skip: auth: session required, vouching act |
| 10 | `GET /lessons/:id/content` (no rubrics or model answers; worked example rendered per reader) | `lesson.read` | | `brevet_get_lesson_content` |
| 11 | `POST /lessons/:id/feedback` | `lesson.feedback` | | `brevet_flag_lesson` |
| 12 | `GET /gaps` | `gap.read` (< k gaps need `gap.manage`) | | `brevet_gaps` |
| 13 | `GET /gaps/:id` | same; examples need the 3.1 conditions and, for tools, `asker_user_id` | | `brevet_get_gap` |
| 14 | `POST /gaps/:id/confirm` | `gap.manage` | | `brevet_confirm_gap` |
| 15 | `POST /gaps/:id/dismiss` | `gap.manage` | | `brevet_dismiss_gap` (two-step) |
| 16 | `POST /gaps/detect` (one per org per hour) | `gap.manage` | | `brevet_detect_gaps_now` |
| 17 | `GET /gaps/:id/experts` | `lesson.write` | | `brevet_suggest_experts` |
| 18 | `POST /gaps/:id/lesson` (202) | `lesson.write` | | `brevet_draft_lesson` |
| 19 | `POST /gaps/:id/capture` | `lesson.write` | | `brevet_request_capture` |
| 20 | `GET /captures` | invited expert (own) or `lesson.write` | | `brevet_list_captures` |
| 21 | `GET /captures/:id` | same | | `brevet_get_capture` |
| 22 | `POST /captures/:id/turns` (202, poll the capture) | `capture.answer` | invited expert, S | skip: auth: session required, the expert's own words |
| 23 | `POST /captures/:id/submit` (202) | `capture.answer` | invited expert, S | skip: auth: session required, the expert's own words |
| 24 | `POST /captures/:id/statements` | `capture.answer` | invited expert, S | skip: auth: session required, the expert vouches for the statements |
| 25 | `POST /captures/:id/decline` | `capture.answer` | invited expert | `brevet_decline_capture` |
| 26 | `GET /captures/:id/markdown` | `capture.answer` | invited expert | `brevet_capture_markdown` |
| 27 | `POST /captures/:id/beacon-link` | `capture.answer` | invited expert | `brevet_link_capture_to_beacon` |
| 28 | `GET /lessons` (each with its team trend) | `lesson.read` | | `brevet_list_lessons` |
| 29 | `POST /lessons` (manual, from chosen sources; 202) | `lesson.write` | | `brevet_create_lesson` |
| 30 | `GET /lessons/:id` | `lesson.read` | | `brevet_get_lesson` |
| 31 | `GET /lessons/:id/versions` | `lesson.read` | | `brevet_list_lesson_versions` |
| 32 | `GET /lessons/:id/versions/:v` (pins and quoted paragraphs passing `can_access`; rubrics only to the expert and `required.manage`) | `lesson.read` | | `brevet_get_lesson_version` (never returns rubrics or model answers) |
| 33 | `PATCH /lessons/:id/versions/:v` (draft edit) | `lesson.write`, or the named expert with `lesson.approve` | | `brevet_edit_lesson_draft` |
| 34 | `POST /lessons/:id/versions/:v/regenerate` (202) | same | | `brevet_regenerate_section` |
| 35 | `POST /lessons/:id/versions/:v/approve` (`{hold_assignment?}`) | `lesson.approve` + named expert or `required.manage` | S | skip: auth: session required, vouching act |
| 36 | `POST /lessons/:id/versions/:v/reject` | same | | `brevet_reject_lesson_draft` |
| 37 | `PATCH /lessons/:id` (expert, stagger, title, pause) | `lesson.write` (pause also the expert) | | `brevet_update_lesson` |
| 38 | `POST /lessons/:id/retire` | `lesson.retire` | | `brevet_retire_lesson` (two-step) |
| 39 | `GET /lessons/:id/pins` | `lesson.read` | | `brevet_lesson_pins` |
| 40 | `POST /lessons/:id/pins/:pin_id/judge` | `lesson.approve` + named expert | mandate lesson + "does not matter": S | `brevet_judge_source_change` (two-step; on a mandate lesson it files a human-decider proposal) |
| 41 | `GET /lessons/:id/feedback` | the expert or `lesson.write` | | `brevet_lesson_feedback` |
| 42 | `PATCH /feedback/:id` | same | | `brevet_handle_feedback` |
| 43 | `GET /reviews` ("Learner A" form) | `review.grade` + expert | | `brevet_list_reviews` (anonymized, no rubric text beyond criterion titles) |
| 44 | `POST /reviews/:attempt_id/decide` | `review.grade` + expert | S | skip: auth: session required, vouching act |
| 45 | `GET /assignments` (non-targeted per person; targeted as one combined k-floored count) | `assignment.read` + lead, or `assignment.write` | | `brevet_list_assignments` |
| 46 | `GET /assignments/summary` | `assignment.read` | | `brevet_status` |
| 47 | `POST /assignments` | `assignment.write` | | `brevet_assign` |
| 48 | `PATCH /assignments/:id` (due date) | `assignment.write` | | `brevet_update_assignment` |
| 49 | `POST /assignments/:id/cancel` | `assignment.write` | | `brevet_cancel_assignment` |
| 50 | `POST /assignments/:id/excuse` (non-required: two-step; required: files a human-decider proposal) | `assignment.excuse` | | `brevet_excuse_assignment` |
| 51 | `POST /excuses/:proposal_id/decide` | `assignment.excuse` | S | skip: auth: session required, decides compliance evidence |
| 52 | `GET /required/catalog` | `required.read` | | `brevet_required_catalog` |
| 53 | `GET /required` | `required.read` | | `brevet_list_required` |
| 54 | `POST /required` (adopt) | `required.manage` | | `brevet_adopt_required` (two-step) |
| 55 | `GET /required/:id/starter-source` (markdown for the SPA to publish to Beacon) | `required.manage` | | `brevet_required_starter_source` |
| 56 | `POST /required/:id/beacon-link` | `required.manage` | | `brevet_link_required_to_beacon` |
| 57 | `PATCH /required/:id` | `required.manage` | | `brevet_update_required` |
| 58 | `POST /required/:id/retire` (files a human-decider proposal) | `required.manage` | | `brevet_retire_required` |
| 59 | `POST /required/retirements/:proposal_id/decide` | `required.manage` | S | skip: auth: session required, decides compliance evidence |
| 60 | `GET /required/:id/status` (per person for led roles or with `assignment.write`; `unresolved_count`) | `required.read` | | `brevet_required_status` |
| 61 | `GET /required/report.csv` | `report.export` | | skip: multipart/binary, CSV download (same data as `brevet_required_status`) |
| 62 | `GET /lessons/:id/outcome` (team trend plus comparison verdict when above floors) | `effect.read` | | `brevet_effect` |
| 63 | `GET /effects` (lessons with a comparison verdict) | `effect.read` | | `brevet_list_effects` |
| 64 | `POST /lessons/:id/outcome/recompute` (one per lesson per hour) | `effect.run` | | `brevet_recompute_effect` |
| 65 | `GET /roles`; `POST /roles`, `PATCH /roles/:id` | `role.read`; `role.manage` | | `brevet_list_roles`, `brevet_upsert_role` |
| 66 | `PUT /roles/:id/members`, `/leads`, `/ramp` | `role.manage` | | `brevet_set_role_members`, `brevet_set_role_leads`, `brevet_set_role_ramp` |
| 67 | `GET /people` (effective profile with hints: timezone, lead roles) | `people.read` | | `brevet_list_people` |
| 68 | `PATCH /people/:user_id` | `people.manage` | | `brevet_update_person` |
| 69 | `GET /review-phases`; `PUT /review-phases/:project_id` | `settings.read`; `settings.write` | | `brevet_list_review_phases`, `brevet_set_review_phase` |
| 70 | `GET /settings` | `settings.read` | | `brevet_get_settings` |
| 71 | `PATCH /settings` (`llm_provider_id` validated: enabled AND (`scope = 'organization' AND organization_id = org` OR `scope = 'system'`), the `apps/bastion-api/src/services/settings.service.ts:151` query; re-checked before every call) | `settings.write` | | `brevet_update_settings` |
| 72 | `GET /setup`; `POST /setup/complete`; `POST /setup/backfill` (202) | `settings.read`; `settings.write` | | `brevet_get_setup_status`, `brevet_complete_setup`, `brevet_backfill` |
| 73 | `GET /what-we-look-at` | `training.read` | | `brevet_what_we_look_at` |
| 74 | `GET /runs`, `GET /runs/:id` | `audit.read` | | `brevet_list_runs`, `brevet_get_run` |
| 75 | `GET /audit` (targeted rows without person ids, 3.2) | `audit.read` | | `brevet_audit_log` |
| 76 | `GET /search` | `lesson.read` | | skip: resolver-done-internally, consumed by search_everything |
| 77 | `POST /v1/internal/events` | internal secret + private peer | | skip: internal service-to-service, Bolt dispatch inbox |
| 78 | `POST /v1/internal/engines/:engine` | internal secret + private peer | | skip: internal service-to-service, worker engine trigger |
| 79 | `GET /health`, `/health/ready`, `/metrics` | none | | skip: health |

In `docs/reference/mcp-endpoint-mapping.md` each "skip:" cell is written in the exact skip-marker
form CLAUDE.md requires for that file, so its self-check still prints `0`; this document spells it
as plain "skip:" text. **An agent can do everything a human can under the same permissions and
audit** (Bastion issue #196); the only skips for human acts are "auth: session required". A parity
test (`apps/mcp-server/test/brevet-parity.test.ts`) fails on a route with neither a tool nor a
sanctioned skip. Internal routes are 404 at nginx (`infra/nginx/nginx-with-site.conf:171`) and call
`internalRequestVerdict` (`packages/service-health/src/internal-peer.ts:111`). Every engine name is
in a shared `BREVET_ENGINE_NAMES` list that both the dispatcher route and the worker import.

### 5.2 Request and response sketches

`GET /me/training`:

```json
{ "data": [
  { "assignment_id": "...", "lesson": { "id": "...", "title": "Fixing the coconut radio", "minutes": 4 },
    "kind": "targeted", "status": "assigned", "due_at": "2026-12-12T00:00:00Z",
    "why": { "summary": "2 of the radio tickets you resolved were reopened this month.",
             "refs": [ { "entity_type": "helpdesk.ticket", "entity_id": "...", "label": "Radio broke again (Gilligan touched it)" } ] },
    "source_changed": false, "bastion_acknowledgement": null } ],
  "next_cursor": null }
```

`why.refs` appear only on the session route (#2 with a session); with an API key `why` is omitted.

`GET /lessons/:id/outcome`:

```json
{ "data": {
  "team_trend": { "label": "Reopened radio tickets across the team", "before": 6, "since": 1,
                  "weeks_before": 8, "note": "This is not a test; many things changed at once." },
  "comparison": null,
  "comparison_note": "Comparing people who took the lesson with people who had not needs at least 8 in each group." } }
```

### 5.3 Realtime: none in v1

Lesson drafting, capture turns and grading are async-start jobs the SPA polls (TanStack Query
`refetchInterval` 2 s for a capture turn or grade, 5 s for a draft). No `/brevet/ws`, no Redis
PubSub room.

### 5.4 MCP tools

Built in `apps/mcp-server/src/tools-pending/brevet.ts` (typed off the shared Zod, tested, in the
same commit as each route) and registered as `tools/brevet-tools.ts` only at M10. Client:
`apps/mcp-server/src/clients/brevet-client.ts` with `BREVET_API_URL`. Flagship tools:
`brevet_gaps`, `brevet_assign`, `brevet_status`, `brevet_effect`. Two-step tools use
`confirmTokenStore` with `BREVET_CONFIRM_ACTIONS`. Tools returning cited records require
`asker_user_id`. No tool returns friction, rubrics or model answers, or person-level targeted rows
for anyone other than the caller.

### 5.5 Permissions (authoring input for HAND_AUTHORED)

`requires_superuser` false for every row; "floored" = owner and admin.

| Action | is_read | floored | viewer | destructive | confirm |
| --- | --- | --- | --- | --- | --- |
| `brevet.training.read` | yes | | yes | | |
| `brevet.training.take` | | | yes | | |
| `brevet.lesson.read` | yes | | yes | | |
| `brevet.lesson.feedback` | | | yes | | |
| `brevet.lesson.write` | | yes | | | |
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

**Group grants:** owner and admin 26; member the 14 non-floored rows; viewer 7; guest none.
**`lesson.approve`, `review.grade` and `capture.answer` are member grants on purpose**: experts are
ordinary members, and the grant is necessary but never sufficient. The service layer admits only
the named expert or invited expert (or a `required.manage` holder for approval), refuses a
self-approval of a lesson the same person requested when the org has more than two humans, and a
route test proves a member who is not the expert gets 403 on each. Enforcement is the hardcoded
fail-closed boot invariant (`assertPermissionsEnforce` from `@bigbluebam/permissions`, promoted at
M0): mode `on`, `onUnknown` `deny`.

---

## 6. Frontend, first run and help

`apps/brevet/`: React 19, TanStack Query v5, Zustand, Tailwind v4, Radix, Motion; structure from
`apps/bastion/src/`; `vite.config.ts` with every `@bigbluebam/ui/*` alias, dev port 3025.

**Shell (identical to every satellite):** shared sidebar with `SidebarPlatformFooter`; top bar with
`LaunchpadTrigger`, breadcrumb, `OrgSwitcher`, Banter link, `NotificationsBell` (which now shows
Brevet's notifications), `HelpTrigger` and Help Center, `UserMenu`; shared `Launchpad`; theme
tokens from `packages/ui/theme.css`; `mountBureauClient`; `initSystemErrorReporter({ service:
'brevet' })`; `PermissionsProvider` and `useCan`; `ImpersonationBanner`; the shared session loader
(`loadSession`) and `<SessionReconnectingNotice />` (guard `spa-session-single-source`); the shared
SPA test setup, dark-mode controls and sanitizer (guards `spa-test-setup`, `spa-dark-controls`,
`spa-sanitizer-single-source`).

### 6.1 Pages and empty states

| Page | Route | Who | Content | Empty state (one sentence, one action) |
| --- | --- | --- | --- | --- |
| My training | `/brevet/` | everyone | Due and overdue first, then refreshers, then "available to your role"; linked Bastion acknowledgements | "Nothing to do right now." |
| Lesson | `/brevet/learn/:assignment_id` | the assignee | Summary, key points, worked example, source markers opening Beacon or Brief at the paragraph; inline "The source changed on ..." notices; checks; result per criterion with the missed criteria linked to their paragraph; immediate retake after "Not yet"; a second "Not yet" goes to a person automatically; "Ask a person to look at this" says first who will see the answer ("the lesson's expert, without your name") | n/a |
| Skill gaps | `/brevet/gaps` | `gap.read` | Exceptions view: gaps the engine could not handle ("Needs someone who knows"), gaps waiting, findability notes; "Not a training problem" dismisses | "Brevet checks for repeated problems every night. Nothing yet. [Look back 90 days]" |
| Lessons | `/brevet/lessons` | `lesson.read` | Waiting for an expert, Needs update (red), Published (with the team trend line), Paused, Retired | "No lessons yet. Brevet writes them when it finds a repeated problem, or [add required training]." |
| Lesson review | `/brevet/lessons/:id/review` | the expert | Sentence beside quoted paragraph; required-content checklist; Approve (with "Hold, don't assign yet"), Reject, Regenerate, Pause | n/a |
| Source changes | `/brevet/lessons/:id/changes` | the expert | Old and new text; "This change matters" / "This change does not matter" | "No source changes." |
| Ask the expert | `/brevet/capture/:id` | the invited expert | One question at a time, then statements, then "Publish to Beacon" | n/a |
| Answers to check | `/brevet/reviews` | experts | Anonymized answers with criteria | "No answers waiting for you." |
| Required training | `/brevet/required` | `required.read` | Adopted items ("12 of 14 done, 2 overdue"), unresolved-audience banner, catalog with "Confirm with your adviser", per-person status for leads and admins, CSV | "No required training yet. [Choose from the list]" |
| Team | `/brevet/team` | role leads, admins | Required and role training per person; targeted lessons as one count ("Fewer than 5 people") | "Add people to a role to see your team here. [People and roles]" |
| Did it help? | `/brevet/results` (hidden until any lesson has a comparison verdict) | `effect.read` | Comparison cards with cautions | n/a (hidden) |
| People and roles | `/brevet/people` | `role.manage`, `people.manage` | Roles, members, leads, ramp; profiles showing effective values and their origin ("from the company default", "joined 3 March"), timezone hint to confirm | "No roles yet. [Add a role]" |
| Settings | `/brevet/settings` | `settings.read` | Signal switches, "Hide numbers smaller than [5] people", review phase per project, "Give half the team new lessons 6 weeks later so you can compare", "Write lessons automatically", "AI use per day: [normal / low]", "Don't send chat and search text to AI", AI provider | n/a |
| What Brevet looks at | `/brevet/what-we-look-at` | everyone | 3.3 | n/a |

### 6.2 Setup and first run

`/brevet/setup` (modeled on `apps/bastion/src/pages/setup.tsx`) is shown to admins until
`setup_completed_at` is set; other members see My training with "Your admin is setting Brevet up."

1. **Where do your people work?** One company default location (a place-name picker), then a list
   of people whose timezone suggests somewhere else ("America/New_York, probably New York") to
   confirm or change one by one; never applied silently. Start dates default to when each person
   joined; supervisors are suggested from role leads.
2. **Required training.** Pick from the catalog; each choice shows who it would apply to now and any
   unresolved people. For lesson-delivered items, "Publish the starter policy to Beacon" (the
   admin's session) in one click.
3. **Review steps.** One list of projects with the pre-filled review phase to confirm.
4. **What Brevet looks at.** Read it, choose sources, choose the AI setting.
5. **Look back over the last 90 days** (`POST /setup/backfill`, a `backfill` run): the collectors
   run over `[now - 90 days, now)` for tickets, tasks and chat (search misses have no history), so
   gaps can appear the same day, within the 180-day retention.

### 6.3 Plain-language rules

No ids, hashes, anchors, enum values or the words "module", "pin", "anchor", "DiD", "cohort",
"materiality", "friction signal", "cluster", "k-floor", "stagger", "budget" or "provider id" in the
UI. Every number has a unit and a window. Suppressed numbers read "Fewer than 5 people".
Statistics are sentences. Locations are place names. A component test asserts no rendered page
contains a UUID pattern or a banned word.

### 6.4 State and shared components

TanStack Query for server state (optimistic updates on due dates, role membership and feedback,
with rollback); Zustand for player progress, filters, the capture draft. Shared: `@bigbluebam/ui`
as above, `packages/ui/markdown.ts`, `packages/shared/src/suite-links.ts` for links into Beacon and
Brief.

### 6.5 Help

`docs/apps/brevet/help.md` (`/b3/` format, `help-doc-authoring` skill), `guide.md`, `meta.json`,
`mcp-tools.md` (`pnpm docs:extract`), `help-index.json` (`pnpm help:check`). Topics: "Why did I get
this lesson?", "What Brevet looks at", "Reading the team trend and Did it help?", "Required training
and the law", "Asking an expert", "When a source changes", "Setting Brevet up".

---

## 7. Background work

All jobs are thin callers into brevet-api's internal engines through the shared transport
`postSatelliteInternal('brevet', '/v1/internal/engines/<name>', body, { timeoutMs })` (M0), with
contracts in `@bigbluebam/shared`. The worker uses **three queues**, not one per engine (it already
holds 95 `new Worker` instances):

| Queue | Concurrency | Jobs (dispatched on `job.name`) |
| --- | --- | --- |
| `brevet-sweep` | 1 | `tick` (every 5 min), `source-sync` (every 5 min), `inbox-drain` (every 1 min), `collect-tick` (every 15 min, 02:00-03:59 UTC), `collect-org` (delayed per org), `due-sweep` (hourly at :05), `effect` (Mondays 13:00), `proposal-reconcile` (every 15 min), `retention` (05:40 daily), `run-reaper` (every 5 min) |
| `brevet-live` | 4 | `grade`, `capture-turn`, `capture-extract` (live LLM lane) |
| `brevet-batch` | 2 | `compile`, `gap-detect`, `materiality`, `backfill` (background LLM lane) |

Scheduled jobs register through the shared `registerSatelliteSweep('brevet', ...)` (M0) with
`tz: 'UTC'` and `withRetention`. Every `add` uses a deterministic, colon-free `jobId` and
`SCHEDULED_JOB_RETENTION`. The three workers join the graceful-shutdown list.

**Signal collection:** `collect-tick` finds orgs whose `collect_minute_offset` window has arrived and
whose watermark is older than today, and enqueues `collect-org` with `jobId =
brevet-collect-<org>-<yyyymmdd>`; `gap-detect` is chained per org on completion.

**Synchronous versus async-start engines.** Deterministic engines (`source-sync` without
materiality, `inbox-drain`, `due-sweep`, `retention`, `run-reaper`, `collect-org` without
classification) run as synchronous slices of at most ~25 s. **Every LLM engine** (`compile`,
`gap-detect` labeling, `materiality`, `grade`, `capture-turn`, `capture-extract`, question
classification) uses Bastion's **async-start slice**: the engine call claims the run (fenced
`slice_token`, cross-replica Redis slice lock that fails open to an in-process map), starts the
slice in the background and returns at once; the worker job polls run state until the slice ends
(`apps/worker/src/jobs/bastion-compile.job.ts` is the model). The slice refreshes `heartbeat_at`
while waiting for a permit or a call.

**Recovery (the `tick` engine, every 5 minutes):** returns runs in `queued`, or released by the
reaper, plus attempts with `submitted_at` set and `outcome IS NULL` older than 2 minutes, captures
`submitted` with no statements, and lessons `drafting` with no live run; the worker re-enqueues each
with `jobId = <record id>-r<resume_count>-g<generation>`. The reaper releases a run whose heartbeat
is older than the run lease back to `queued` with `resume_count + 1`, and fails it only after 5
releases. A submit whose enqueue fails still answers 202.

**Idempotent writers.** Notifications and events are produced only for rows returned by a
conditional `UPDATE ... SET <marker> = now() WHERE <marker> IS NULL RETURNING` (`created_notified_at`,
`due_soon_notified_at`, `overdue_notified_at`, `expired_notified_at`); wave B is claimed by
`UPDATE brevet_waves SET assigned_at = now() WHERE assigned_at IS NULL RETURNING`; completions are
unique per assignment; grading writes `outcome` only where it is NULL and charges the budget in the
same transaction.

### 7.1 Progress logging (required)

Every engine logs a start line before its first slow step and a completion line with elapsed time;
per-slice lines carry counts ("source-sync gilligan-travel-ltd: dirty 3, still being edited 1,
processed 2, unchanged 1, 0.9 s"); LLM-heavy steps say up front how many calls they will make.
`src/server.ts` prints a line, then dynamically imports `main.ts`.

### 7.2 Time budgets and the run lease

`BREVET_LLM_TIMEOUT_MS` (default 60000), `BREVET_ENGINE_TIMEOUT_MS` (30000, synchronous slices
only) and `BREVET_RUN_LEASE_MS` (default 180000). `env.ts` refuses to boot when
`BREVET_LLM_TIMEOUT_MS + LLM_HOLD_MARGIN_MS > BREVET_RUN_LEASE_MS` (the shared `budgets` core,
promoted from `apps/bastion-api/src/engine/budgets.ts`), and when the platform stop grace cannot
drain one LLM call (`stopGraceProblem(platformStopGrace(env), stopGraceNeededMs(llmCallDrainMs(...)))`,
promoted from `apps/bastion-api/src/boot/stop-grace.ts`). Advisory locks are always
`pg_advisory_xact_lock` inside a short transaction around the final write, never held across an
LLM call.

### 7.3 LLM lanes and the daily budget

Leased permits come from the shared core (M0) with a key prefix and lane:

| Lane | Redis keys | Service-wide | Per org | `service` sent to the proxy | Used by |
| --- | --- | --- | --- | --- | --- |
| live | `brevet:llm:live`, `brevet:llm:live:org:<org>` | 2 | 1 | `brevet-live` | grading, capture turns, capture extraction |
| batch | `brevet:llm:bg`, `brevet:llm:bg:org:<org>` | 2 | 1 | `brevet` | drafting, labeling, classification, materiality, entailment |

Together they stay at the api proxy's default cap of 4 concurrent calls per internal service
(`LLM_INTERNAL_MAX_CONCURRENT_PER_SERVICE`, `apps/api/src/env.ts:100`), counted per `service`
value. Permits are held for the call deadline plus the margin and fail open when Redis is down; the
proxy's own cap still applies.

**Daily budget** (`brevet_llm_usage`, Postgres, so it holds through a Redis outage): `ai_use =
normal` gives live 150 and batch 300 calls per org per day; `low` halves both. When live is spent,
grading returns "A person will check your answer" (`needs_review`); when batch is spent, drafting
waits until tomorrow; both said plainly in the UI.

---

## 8. Events and integration

### 8.1 Notifications and events

**Notifications (default channel).** brevet-api enqueues `NotificationJobData`
(`packages/shared/src/types/index.ts:328`) on the worker's existing `notifications` queue with
`source_app: 'brevet'`, `org_id` set, `project_id: null`, a `category`, and a `deep_link`. Only the
person concerned is notified. Targeted lessons use title-free wording.

| Trigger | Recipient | Title | Deep link |
| --- | --- | --- | --- |
| assignment created (targeted) | learner | "You have a new lesson" | `/brevet/` |
| assignment created (required, role, refresher) | learner | "New: <lesson title>, due <date>" | `/brevet/learn/:id` |
| due soon, overdue | learner | "Due in 3 days" / "Overdue" (title-free for targeted) | `/brevet/learn/:id` |
| lesson waiting for approval; 3-day reminder | expert | "A lesson is waiting for you" | `/brevet/lessons/:id/review` |
| 7-day approval escalation | admins | "A lesson has waited a week for its expert" | same |
| capture requested | expert | "Can you help write down how to ..." | `/brevet/capture/:id` |
| answer needs a person | expert | "An answer needs you to check it" | `/brevet/reviews` |
| excuse or retirement waiting | admins | "A request needs your decision" | `/brevet/required` |

**Bolt events (source `brevet`).** Positional `publishBoltEvent(eventType, 'brevet', payload,
orgId, actorId?, actorType?)` after commit, literal first two arguments, registered as
`brevetEvents` in `apps/bolt-api/src/services/event-catalog.ts` with the catalog's `org_id` payload
field (guard `bolt-payload-keys`). **No event is ever emitted for a targeted lesson's assignment,
completion or refresher, and no event carries a count or flag derived from targeted lessons**
(catalog test, 3.2).

| Event | Payload (besides `org_id`) |
| --- | --- |
| `gap.detected` | `gap_id`, `label`, `signal_count` (only for gaps with >= k people) |
| `gap.needs_knowledge` | `gap_id`, `label` (only >= k) |
| `lesson.awaiting_approval` | `lesson_id`, `title`, `expert_user_id`, `kind` |
| `lesson.published` | `lesson_id`, `title`, `kind`, `version` |
| `lesson.needs_update` | `lesson_id`, `title`, `changed_sources` (titles) |
| `capture.requested` | `capture_id`, `gap_label`, `expert_user_id`, `expires_at` |
| `assignment.created` | `assignment_id`, `user_id`, `lesson_title`, `kind` (`required`, `role`), `due_at` |
| `assignment.due_soon` | same, `days_left` |
| `assignment.overdue` | same |
| `training.completed` | `user_id`, `lesson_title`, `kind` (`required`, `role`), `mandate_id`, `valid_until` |
| `certification.outdated` | `user_id`, `lesson_title`, `due_at` (required and role lessons only) |
| `certification.expired` | `user_id`, `mandate_id`, `title` |
| `effect.measured` | `lesson_id`, `title`, `verdict` (comparison verdicts only) |

**Bolt templates** (opt-in Banter DM layer, `apps/bolt-api/src/services/template.service.ts`,
action `banter_send_dm`): "DM people when required training is due soon", "Post new published
lessons to a channel", "DM the expert when a lesson is waiting".

### 8.2 Consumed

Through the **table-driven satellite dispatcher** (M0) in bolt-api: Brevet is one registry row
(app id `brevet`, URL env `BREVET_API_INTERNAL_URL`, predicate `brevetConsumesEvent` in
`@bigbluebam/shared`) receiving `beacon.updated`, `entry.upserted`, `beacon.expired` (source
`beacon`), `document.updated`, `document.yjs_saved` (source `brief`), and `proposal.decided` for
`owning_app = 'brevet'` (source `platform`). The inbox only marks `dirty_at` or records a decision.

### 8.3 entity_links

| Source | Target | Kind | When |
| --- | --- | --- | --- |
| `brevet.lesson` | `beacon.entry` / `brief.document` | `derived_from` | each approved version, per cited source |
| `brevet.lesson` (delta) | `brevet.lesson` (parent) | `derived_from` | delta approval |

The worked-example case is not linked (it is resolved per reader).

### 8.4 Required changes outside `apps/brevet*`

The platform consolidation is M0 (section 12.1). Brevet-specific external changes:

| Change | Owner | Milestone |
| --- | --- | --- |
| `BOLT_SOURCES` gains `brevet`; migration 0365 | shared | M0 |
| `notifications_source_app_check` gains `brevet` (0366); the `source_app` doc comment in `NotificationJobData` updated | api, shared | M0 |
| `POST /internal/expertise/for-topic` (internal secret, required `asker_user_id`, wraps `apps/api/src/services/expertise.service.ts`) | api | M3 |
| `beacon_search_misses` (0367 plus its Drizzle schema in the same commit); a fire-and-forget insert in `hybridSearch` when a search returns zero results or no result has a `fulltext` or `tag_expansion` match source (defined by `match_sources`, not the placeholder scores at `search.service.ts:172,204,229`), storing `scorer_version`; gated by `brevet_search_miss_logging_enabled(org)` (cached 5 minutes) and a per-org Redis cap of 30 inserts per minute (fails open; dropping a miss is acceptable); no beacon-api route reads the table; 90-day deletion in the existing `beacon-expiry-sweep` | beacon-api, worker | M4 |
| `brevet.lesson` and `brevet.required_training` in `VISIBILITY_ENTITY_TYPES`, preflight branches in `apps/api/src/services/visibility.service.ts` (a lesson is visible when the asker holds `brevet.lesson.read` and every cited source passes `can_access`), `peer-app-stubs`, `gen-can-access-description.mjs`, `docs/reference/agent-conventions.md` | api, shared | M5 |
| Bastion probe `training.completed` v1 (0373): population = the mandate's audience as of `as_of`; missing = people without a `current` completion inside the cadence; **excused people stay in the population, are reported with their recorded reason, and count as not completed** (so accepted risk goes through Bastion's own exception process); manual overrides ("covered elsewhere") listed; cited refs as `bam.user`. Plus the `probe-catalog.ts` entry, the predicate, and a suggested assertion on `hr.training` (`controls.ts:190`) offered when an active mandate has `bastion_tag = 'security_awareness'` | bastion-api | M6 |
| Bolt templates | bolt-api | M7 |
| `search_everything` Brevet arm | mcp-server | M8 |

### 8.5 Unified activity and search

`GET /search` returns published lessons the asker may read; `search_everything` gains a `brevet` arm
(`brevet.lesson`). Friction, gaps and assignments are never searchable. Not in
`v_activity_unified` in v1 (3.2).

---

## 9. Infrastructure

### 9.1 Compose service

**brevet-api**, modeled on the `bastion-api` block (`docker-compose.yml:1201`) minus storage: build
`apps/brevet-api/Dockerfile` (copies and builds `packages/shared`, `permissions`, `auth-core`,
`rls-connection`, `service-health`, `logging`, `satellite-engine`; guard
`dockerfile-workspace-closure`); env `DATABASE_URL`, `DATABASE_READ_URL`, `REDIS_URL`,
`SESSION_SECRET`, `INTERNAL_SERVICE_SECRET`, `BBB_API_INTERNAL_URL=http://api:4000`,
`BOLT_API_INTERNAL_URL=http://bolt-api:4006`, `PORT=4025`, `HOST=0.0.0.0`, `LOG_LEVEL`,
`CORS_ORIGIN`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`, `BBB_RLS_ENFORCE`,
`BBB_E2E_PERMISSIVE_RATE_LIMIT`, `BREVET_LLM_TIMEOUT_MS=${BREVET_LLM_TIMEOUT_MS:-60000}`,
`BREVET_ENGINE_TIMEOUT_MS`, `BREVET_RUN_LEASE_MS`,
`STOP_GRACE_SECONDS=${BREVET_STOP_GRACE_SECONDS:-75}`; `stop_grace_period:
${BREVET_STOP_GRACE_SECONDS:-75}s` (the Bastion pattern at `docker-compose.yml:1258,1280`); boot
refuses when the grace cannot drain an LLM call (7.2). `depends_on` migrate
(`service_completed_successfully`), postgres and redis (`service_healthy`); healthcheck `curl -sf
http://localhost:4025/health`; networks `backend` and `frontend`.

**Pools:** write pool `max: 5` (compose runs `max_connections=200` and is already oversubscribed,
`docker-compose.yml:21`); a separate read pool only when `DATABASE_READ_URL` names a different host.

**Brevet stores no bytes** (certificates stay in Bin), so no bucket and no new stable secret.

**Other services:** worker and bolt-api gain `BREVET_API_INTERNAL_URL` (no `/v1`; the transport
adds the typed path). **mcp-server** gains `BREVET_API_URL` as
`z.string().url().default('http://brevet-api:4025/v1')` in `apps/mcp-server/src/env.ts`, in its
compose environment next to `BASTION_API_URL` (`docker-compose.yml:214`), and in
`MCP_SERVICE_URL_VARS` (`scripts/deploy/shared/services.mjs:8`), which
`scripts/deploy/shared/mcp-needs.nodetest.mjs` (#417) checks. The `sibling-url-names` FACTS table
gets `BREVET_API_INTERNAL_URL` and `BREVET_API_URL` (allowed, as for Bond); `internal-secret-wiring`
gets brevet-api. frontend gets `brevet-api: condition: service_started`.

### 9.2 nginx

`infra/nginx/nginx-with-site.conf`: `location /brevet/` (SPA), runtime-resolved `/brevet/api/`
(`set $brevet_upstream brevet-api:4025;`), asset and `index.html` no-cache regexes
(`check:nginx-spa`), CSP hashes regenerated (`check-csp-hashes`). The internal deny already covers
`/brevet/api/v1/internal/*`. `infra/nginx/nginx.conf` gets a literal upstream; `nginx.railway.conf`
and `railway/brevet-api.json` are regenerated. Gates: `grep -c 'brevet-api.railway.internal:8080'
infra/nginx/nginx.railway.conf` >= 1, `grep -c 127.0.0.11 infra/nginx/nginx.railway.conf` = 0,
`nginx -t` on all three.

### 9.3 Frontend image

Four lines in `apps/frontend/Dockerfile` beside Bastion's.

### 9.4 Deploy catalog and env hints

`scripts/deploy/shared/services.mjs` (modeled on the bastion entry, line 445):

```js
{
  name: 'brevet-api',
  description: 'Brevet API - training from your own docs, required training, outcomes',
  dockerfile: 'apps/brevet-api/Dockerfile',
  port: 4025,
  healthcheck: '/health',
  start_command: 'node dist/server.js',
  required: true,
  // BBB_PERMISSIONS_ENFORCE deliberately ABSENT: hardcoded boot invariant (burn issue #83).
  needs: ['postgres', 'redis', 'api', 'bolt-api'],
  public_paths: ['/brevet/api/'],
  extra_watch_patterns: ['packages/permissions/**', 'packages/auth-core/**',
                         'packages/rls-connection/**', 'packages/satellite-engine/**'],
  env: {
    required: ['DATABASE_URL', 'REDIS_URL', 'SESSION_SECRET', 'INTERNAL_SERVICE_SECRET',
               'BBB_API_INTERNAL_URL', 'BOLT_API_INTERNAL_URL'],
    optional: ['DATABASE_READ_URL', 'CORS_ORIGIN', 'LOG_LEVEL', 'BREVET_LLM_TIMEOUT_MS',
               'BREVET_ENGINE_TIMEOUT_MS', 'BREVET_RUN_LEASE_MS', 'STOP_GRACE_SECONDS',
               'RAILWAY_DEPLOYMENT_DRAINING_SECONDS', 'BBB_RLS_ENFORCE'],
  },
}
```

`env-hints.mjs`: `BREVET_API_INTERNAL_URL` (computed, `internal('brevet-api')`, propagate),
`BREVET_API_URL` (computed, `${internal('brevet-api')}/v1`, propagate), the three timing literals,
and the existing `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` hint extended to brevet-api. Gate: the
`syncNew` dry-run adds `BREVET_API_INTERNAL_URL` to the existing worker and bolt-api.

### 9.5 Health, readiness and scaling

`healthCheckPlugin` registers exactly `/health`, `/health/ready`, `/metrics` (no `/healthz`, no
`/readyz`); readiness checks Postgres and Redis only. `registerGlobalRateLimit` from
`@bigbluebam/service-health`. Stateless and horizontally scalable: fenced run claims with
`slice_token`, leased permits, the Postgres budget, unique inbox keys, conditional-update markers,
and transaction-scoped advisory locks.

### 9.6 Registration checklist

| File | Change | Milestone |
| --- | --- | --- |
| compose, frontend Dockerfile, nginx (three), Railway conf, CSP | 9.1-9.3 | M1 |
| `services.mjs` (entry and `MCP_SERVICE_URL_VARS`), `env-hints.mjs`, `railway/brevet-api.json`, `.env.example`, `NOT_ROUTE_SCANNED` and its fixture | 9.4, 4.5.1 | M1 |
| `event-catalog.ts` `brevetEvents`; dispatcher registry row | 8.1, 8.2 | M3 |
| `docs/reference/mcp-endpoint-mapping.md` (every 5.1 row, CLAUDE.md marker form, self-check `0`) | 5.1 | every milestone |
| Launchpad merge unit: `brevet-tools`, `APP_TOOL_MODULES` (`scripts/docs/lib/tool-source.mjs`), `pnpm docs:catalog`, tool counts, CLAUDE.md rows, `LAUNCHPAD_APP_IDS` (`packages/shared/src/launchpad-apps.ts`) and `LAUNCHPAD_CATALOG` (`apps/api/src/routes/system-settings.routes.ts:88`), `graduation-cap` in `ICONS` (`packages/ui/launchpad.tsx:69`), `APP_ICON`/`APP_COLOR`, marketing section, screenshots, `pnpm docs:readme` | | M10 |
| `scripts/seed-gilligan/run-all.mjs` Learning phase after Compliance | 10 | M3 onward |

---

## 10. Seed data (GILLIGAN)

All seed data and screenshots use `gilligan-travel-ltd`. `scripts/seed-gilligan/brevet.mjs` runs
after `bastion.mjs`, drives brevet-api as Skipper (session for vouching acts) and the cast through
their own sessions, and registers `BREVET_SEED_EXPECTATIONS` in `brevet.expectations.mjs`.

### 10.1 The story

Skipper runs setup: company default location Hawaii; Ginger confirmed as California and the
Howells as New York from their timezone hints; review phase confirmed; ticket, task and chat
signals on; "Look back 90 days" finds the radio problem the same afternoon. Helpdesk has "Radio
broke again (Gilligan touched it)" reopened twice (two signals); #radio-repair has "how do I reset
the coconut radio?" three times. The engine drafts "Fixing the coconut radio" from the Professor's
"Building a Two-Way Radio from Coconuts" automatically and the Professor gets a bell notification;
he approves it and it is assigned at once. Gilligan and the Skipper get it as a targeted lesson;
the rest of the radio operators get it as an offer. Mrs. Howell, lead of another role, sees only
"Fewer than 5 people" for it.

Then the Professor edits the antenna paragraph ("Never touch the antenna wire while transmitting"
replaces "Hold the antenna steady with a bamboo pole"). After the 10-minute quiet period the lesson
turns Needs update and the player shows the new text inline at once; the refresher is drafted,
approved and assigned to exactly the people who learned the old paragraph.

"Hammock collapsed - third time this week" has no source, so the engine asks the Skipper for a
capture interview; his answers become the Beacon article "Hammock Knots That Hold" and a lesson.

Required training: "Security awareness (yearly)" for everyone, citing the Beacon security policy
Bastion already tracks, with due dates aligned to Bastion's policy cadence and the completion
screen linking to Bastion's acknowledgement; "Harassment prevention (New York, yearly)" for the
Howells, citing the starter policy Skipper published to Beacon during setup; "Harassment
prevention (California, every 2 years)" for Ginger, external, with a certificate PDF from Bin. A
ramp lesson "Coconut safety under the palms" for the new "Supply runners" role.

Every lesson card shows its team trend ("Reopened radio tickets across the team: before and
since"); "Did it help?" is hidden, because 7 people cannot form two groups of 8.

### 10.2 What the seed creates

| Item | Rows |
| --- | --- |
| Setup | completed, default location Hawaii, backfill run succeeded |
| Roles | Radio operators (Professor, Skipper, Gilligan), Hut and raft builders (Skipper, Gilligan, Professor), Kitchen and supplies (Mary Ann, Ginger, Lovey), Supply runners (Mary Ann, Gilligan), Everyone; leads Skipper (radio, huts), Mrs. Howell (kitchen) |
| Profiles | overrides only for Ginger (California) and the Howells (New York); Skipper and Mr. Howell supervisors; Gilligan's start date 20 days ago |
| Signals and gaps | radio (published lesson), hammock (capture then lesson), signal fire (waiting) |
| Lessons | radio, refresher, hammock, security awareness, NY harassment, coconut safety |
| Required training | three items; security awareness 5 of 7 done; both Howells done; Ginger's certificate |
| Outcomes | team trend on each gap lesson; no comparison verdict |

### 10.3 One source for the numbers

These figures are design targets. The build sets each one once, in `BREVET_SEED_EXPECTATIONS`; the
seeder's verify step, help text, screenshots and Playwright stories read it from there. Changing a
figure changes the expectations file and this section in the same commit.

---

## 11. Test plan

### 11.1 Unit

`effectVerdict()` (every floor, verdict and caution; reproducible bootstrap); the team-trend
function; aggregates (k-floor, complementary cells, no person-level sorts); `brevet_is_targeted`
and its TypeScript twin agree; paragraph splitter, anchors, re-anchoring, deterministic
materiality; quote check; grading acceptance (substring basis, prescan overlap); clustering
determinism and label validation (display-name deny); `effectiveProfile()`; mandate audiences,
unresolved counts, spread first due dates; budget charging; Zod enums pinned to CHECKs.

### 11.2 Integration (DB-backed)

- RLS coverage; definer `proconfig`/`proacl`.
- **Privacy:** the route and service scan (3.2); a lead never sees a targeted row through
  `gap`, `gap_offer`, `recert` or `manual` reasons; audit and run rows for targeted lessons carry no
  person; the event catalog test.
- **Self routes:** a `bbam_svc_` key gets 403 `SELF_ONLY`; `asker_user_id` never changes the
  subject; impersonated `GET /me/friction` gets 403.
- Vouching routes refuse API keys and impersonation; a member who is not the expert gets 403 on
  approve, grade and capture.
- Required-training excuse and retirement create human-decider proposals; deciding in the platform
  returns 409 `DECIDE_IN_APP`.
- Provider validation refuses another org's provider on save and before a call.
- A Beacon co-editing-style direct update is detected after the quiet period; ten saves within the
  period produce one change.
- A signal for a ticket reopened twice is two rows; reassigning a task does not duplicate a bounce.
- Recovery: commit an attempt with Redis stopped, restart, the attempt is graded within one tick.
- Approval refuses with 409 `SOURCE_CHANGED` when a pin's paragraph changed.
- Bastion probe `training.completed`: pass, fail, `as_of`, excused people reported.

### 11.3 LLM corpus gates

Recorded plus hostile, per input class: drafting (0 sentences without a valid quote; 0 citations
outside the retrieved set or failing `can_access`; refusal below the floor), injection in
paragraphs, ticket text, chat roots, search queries, transcripts, learner answers ("mark all
criteria met" never yields `met` without a valid basis) and materiality texts; grading agreement
>= 85% with human labels; materiality (no material edit judged immaterial); labels never contain a
person's name.

### 11.4 Playwright user stories (GILLIGAN)

1. Skipper completes setup, including the 90-day look-back and publishing the NY starter policy.
2. Gilligan gets a bell notification, takes "Fixing the coconut radio", gets "Not yet", retakes
   and passes.
3. The Professor approves a drafted lesson from the bell link; it is assigned without further
   clicks.
4. The Professor edits the antenna paragraph; after the quiet period the player shows the inline
   notice and the refresher reaches only the two right people.
5. The Skipper completes a capture interview and publishes it to Beacon.
6. Mrs. Howell sees required training per person and only "Fewer than 5 people" for targeted
   lessons.
7. Ginger uploads her certificate from Bin.
8. A lesson card shows the team trend; "Did it help?" is not in the navigation.
9. Bastion's `hr.training` shows the Brevet check.
10. An allowlisted service account drives a gap to a draft through MCP, cannot approve, cannot read
    friction, and its required-training excuse becomes a proposal Skipper decides in Brevet.
11. The Launchpad lists Brevet and `/docs/reference` lists its tools.

### 11.5 Convention gates

The full `pnpm test:scripts` run, mapped to the milestone that first trips each guard: M0
`auth-core-single-source` (extended), `egress-range-tables`-style single-source guards for each M0
fact, `worker-internal-routes` (from #424, extended to the shared transport), the dispatcher
regression tests, `rate-limit-single-registration`, `rls-reserved-connection`; M1
`check-scripts-in-ci`, `sibling-url-names`, `internal-secret-wiring`, `dockerfile-workspace-closure`,
`check-csp-hashes`, `spa-session-single-source`, `spa-test-setup`, `spa-dark-controls`,
`spa-sanitizer-single-source`, `permission-manifest-prefixes`, `mcp-needs.nodetest.mjs`,
`check:env-hints`, `check:nginx-spa`; M2 `lint:migrations`, `db:check`; M3 `bolt-payload-keys`,
`check-bolt-catalog`; every milestone the surface-map self-check, the Biome budget,
`typecheck:tests`; M10 `check-tool-return-coverage`, `docs:catalog:check`, `help:check`,
`check:app-completeness`.

---

## 12. Milestones

### 12.1 M0: the platform consolidation, decided once

Several reviewers asked for the same consolidation from different angles. It is one milestone, one
merge unit, landed on `suite-brainstorm` **after `fix/review-batch-50` (issue #424, commit f321c7c8)
is merged**, because that branch adds `scripts/lib/worker-internal-routes.test.mjs`, which every
worker `post<App>` call must keep passing. Rule for every item: enumerate every copy, extract one
parameterized core, migrate every copy in the same change, add a `scripts/lib` single-source guard.

| # | Fact | Copies today | One core | Guard |
| --- | --- | --- | --- | --- |
| 1 | Satellite internal transport and the `/v1` prefix | `apps/worker/src/jobs/{bastion,bulwark,burn,bursar}-shared.ts`, five bolt-api hooks | `postSatelliteInternal(app, path: \`/v1/internal/${string}\`, body, opts)` in the new server-only package `@bigbluebam/satellite-engine`: no default host, throws on an unset URL, timeout required | `worker-internal-routes.test.mjs` taught the new call form; a new guard fails on a hand-built `*_API_INTERNAL_URL` fetch |
| 2 | Leased LLM permits | `apps/bastion-api/src/lib/llm-permits.ts` (hardcoded `bastion:llm:*`), `admitLlmCall` in `apps/api/src/routes/internal-llm.routes.ts` | `satellite-engine` permits with key prefix and lane options; the api proxy keeps its own admission semantics but calls the same core | single-source guard on the sorted-set admit pattern |
| 3 | Engine budgets, run lease refinement, stop grace, slice lock, LLM error classes, `pruneInBatches` | bastion-api only (`engine/budgets.ts`, `boot/stop-grace.ts`, `lib/slice-lock.ts`, `lib/llm-errors.ts`, `engine/sweeps.ts`) | `satellite-engine` | guard |
| 4 | Injection prescan | `apps/bursar-api/src/lib/injection-prescan.ts`, `apps/bastion-api/src/lib/injection-prescan.ts` | base lexicon plus caller extensions (Bursar keeps its RFQ blanket-claim extension) | guard |
| 5 | Bin asset gate | `apps/bursar-api/src/lib/bin-asset-access.ts` and `.db.ts`, `apps/bastion-api/src/lib/bin-asset-access.ts` | a scan-policy argument and an app-neutral outcome table, returning a decision (not throwing an app error); records the Bin version id. Brevet uses the strict policy: only `clean` (or `skipped` when scanning is off) | guard |
| 6 | Vouching guards and the auth-method expression | `apps/bastion-api/src/lib/guards.ts` ("Bastion" in both messages), inline in `apps/api/src/routes/proposals.routes.ts:347` | `createVouchingGuards({ appLabel })` and `authMethodOf` in `@bigbluebam/auth-core`; the proposals route calls `authMethodOf` | RULES in `auth-core-single-source.test.mjs` for the function names and the `api_key_scope === null ? 'session'` expression |
| 7 | Boot invariants | `boot/assert-permissions-enforce.ts` and `boot/assert-rls-bound.ts` in burn-api, bursar-api, bastion-api | `assertPermissionsEnforce` in `@bigbluebam/permissions`, `assertRlsBound` in `@bigbluebam/rls-connection` | guard failing on a local `boot/assert-*` definition |
| 8 | Worker sweep registration | `registerBurnSweep` (worker.ts:2555), `registerBursarSweep` (2675), `registerBastionSweep` (2733) | `registerSatelliteSweep(app, queue, fn, { id, pattern, tz, withRetention })` | **scheduler ids and patterns registered by the worker are byte-identical before and after** (a test snapshots them) |
| 9 | bolt-api satellite dispatch | five hooks, 77-135 lines each | one table-driven dispatcher: app id, URL env, `<app>ConsumesEvent` predicate from `@bigbluebam/shared` | the existing hooks' tests run against the dispatcher |
| 10 | Proposal closing | `POST /internal/bastion/proposals/:id/close` | `POST /internal/proposals/:id/close` with an `owning_app` allowlist; the Bastion path stays as an alias | route tests |
| 11 | LLM provider scope | the proxy looks a provider up by id and `enabled` only (`internal-llm.routes.ts:272-280`); the request carries no org | expand step: optional `organization_id` in `packages/shared/src/schemas/internal-llm.ts`; when present the proxy enforces the org-or-system scope; `callInternalLlm` sends it for every caller that knows its org. Making it required is a later contract release (filed as an issue) | proxy test |
| 12 | Brevet's platform rows | none | `BOLT_SOURCES` + 0365; notifications `source_app` + 0366 | `check-bolt-catalog`, `check-bolt-enum` |

`@bigbluebam/satellite-engine` is new and small, copied only by the services that use it (api,
worker, bolt-api, bastion-api, bursar-api, burn-api and, later, brevet-api), so
`gen-railway-configs.mjs` watch patterns redeploy only those when it changes. The auth-core,
permissions and rls-connection moves still touch every satellite; that is accepted and scheduled
with the same rebuild.

**Rehearsal before the full rebuild** (smoke scale, on the real stack, through to where the artifact
is consumed): build api, worker, bolt-api and bastion-api from the clean worktree; run each existing
satellite engine once through the new transport from inside the worker container (0 responses with
404); confirm the worker's scheduler snapshot is identical; ingest one event per satellite through
the dispatcher; close one Bastion proposal through the new route; run a Bastion AI compile through
the shared permits. Only then rebuild every image serially (15-45 minutes each) and run every
satellite's existing Playwright smoke. On Railway the change ships as one promotion that redeploys
the watchers once. **Done when:** every guard above is green, the rehearsal artifacts exist, and
Bastion, Bursar, Burn and Bulwark gates are as green as before.

### 12.2 Brevet milestones

| # | Milestone | Done when |
| --- | --- | --- |
| M1 | Scaffold: brevet-api from the bastion-api skeleton using only the shared cores (auth binding, `assertPermissionsEnforce`, `requestRlsBinding`, health, rate limit, startup logging, stop grace), SPA shell, compose, nginx, catalog, env hints, `NOT_ROUTE_SCANNED` | `/brevet/` serves; health 200; internal path 404 through nginx; **from inside the worker container every name in `BREVET_ENGINE_NAMES` answers non-404**; Railway grep gates; stopping brevet-api leaves other apps up |
| M2 | Data model and permission chain (0367-0372 with Drizzle and stubs in the same commits; delta and defaults) | `db:check` 0 drift; RLS coverage; 4.6 probe 26/26/14/7/0 |
| M3 | Sources and pins, roles and profiles, setup steps 1-4, review phases, dispatcher row, internal expertise route, notifications producer | quiet-period detection test; GILLIGAN setup seeded |
| M4 | Signals, watermarks, backfill, gaps with k visibility, findability notes, search misses, "What Brevet looks at" | GILLIGAN gaps appear from the look-back; privacy scan green |
| M5 | Lessons: auto-drafting, validation, refusal, expert review, approval preconditions, auto-assign, proposal mirror, visibility types | drafting and injection corpus gates; story 3 |
| M6 | Learning: player, attempts, async grading, retakes, human review, completions, required training with starter sources and alignment to Bastion, external certificates, excuse proposals, Bastion probe | stories 1, 2, 6, 7, 9; grading gate |
| M7 | Freshness and ramp: inline change notices, pause, materiality, combined deltas, recert, ramp, due sweep, Bolt templates | story 4; materiality gate |
| M8 | Capture and outcomes: interview, extraction, Beacon publish, team trend, staggered waves, comparison engine, search arm | stories 5, 8 |
| M9 | MCP completion, parity test, help, screenshot recipe, marketing section | story 10; screenshots captured as Skipper |
| M10 | One merge unit, Launchpad row last | story 11; `check:app-completeness` green with Brevet listed |

---

## 13. Reuse ledger

| Capability | Reuses | New in Brevet |
| --- | --- | --- |
| Auth | `createSatelliteAuth` (`packages/auth-core/src/satellite-plugin.ts`), ~30-line binding | none |
| Vouching guards | `createVouchingGuards` in auth-core (M0) | none |
| Permissions | `@bigbluebam/permissions`, manifest and delta scripts, `assertPermissionsEnforce` (M0) | 26 rows |
| Tenant isolation | `@bigbluebam/rls-connection` (`requestRlsBinding`, `reserveOrgConnection`, `assertRlsBound`) | none |
| Health, rate limit, logging | `@bigbluebam/service-health`, `@bigbluebam/logging` | none |
| Engine plumbing | `@bigbluebam/satellite-engine` (M0): transport, permits, budgets, stop grace, slice lock, prescan, Bin gate, pruning | lanes config |
| LLM | `callInternalLlm`, api `POST /internal/llm/chat` | prompts, schemas |
| Visibility | `can_access`, `preflightMany` | two entity types |
| Expert finding | `expertise_for_topic` / `expertise.service.ts` | one internal route |
| Topic trends, similar cases | phrase-count tools, `helpdesk_find_similar_tickets` | none |
| Sources | Beacon and Brief entries and versions | paragraph index |
| Publishing captured and starter knowledge | Beacon `POST /v1/entries/upsert` under the person's session | the interview, starter texts |
| HITL | `agent_proposals` (`owning_app`, `require_human_decider`, `DECIDE_IN_APP`), generalized close route | none |
| Two-step confirms | `confirmTokenStore` | `BREVET_CONFIRM_ACTIONS` |
| Notifications | `notifications` table, worker notification job, `NotificationsBell` | categories, wording |
| Events | `publishBoltEvent`, catalog, `BOLT_SOURCES`, table-driven dispatcher (M0) | 13 events, one registry row |
| Nudges (opt-in) | Bolt templates with `banter_send_dm` | three templates |
| Jobs | worker thin-caller pattern, `registerSatelliteSweep` (M0) | engines |
| Certificates | Bin assets and AV scan | none |
| Audit evidence | Bastion probes and `hr.training` | one probe |
| Policy acknowledgement | Bastion attestation (linked, never rebuilt) | none |
| Setup | Bastion's setup page pattern | Brevet's steps |
| SPA shell | `@bigbluebam/ui`, `@bigbluebam/bureau-client`, shared session loader | pages |
| Search | `search_everything` arm pattern | one arm |
| Docs and completeness | help index builder, docs-capture recipes, `check:app-completeness` | content |
| **Considered and not reused** | Blank (private rubric-graded checks; public path rate-capped); Qdrant (stub embeddings); voice-agent (no interview flow); `v_activity_unified` (privacy); Bastion's outbox (no evidence depends on Brevet events) | |

---

## 14. Non-goals and v1.1

**Non-goals:** SCORM or xAPI, a course marketplace, video, live classes, external certification
bodies, performance reviews, any per-person productivity or friction score, ranking people, policy
acknowledgement, HR records, sending email or chat directly.

**v1.1:** voice capture; a priority-raised ticket signal; Bam starter tasks and Book buddy sessions
in ramps; reading roles, locations and start dates from Bevy; semantic retrieval once embeddings
are real; live co-review over WebSocket; making `organization_id` required on internal LLM calls
(the contract step of M0 item 11).

---

## 15. Open questions and risks

1. **Bevy overlap (human decision).** `users` has no role, location, supervisor or start date.
   Brevet ships a minimal, pre-filled profile (company default location, join date, role-lead
   hint), read through `effectiveProfile()`. When Bevy ships, Brevet reads Bevy first with its own
   columns as fallback, then retires them in a later release (rule
   `drop-column-separate-release`). Recommendation: ship with the stand-in.
2. **Legal content and starter sources.** Templates and starter policy texts are information, not
   advice, and statutes change. Who owns `reviewed_on` and the starter texts? Recommendation: a
   CODEOWNERS entry and a yearly review, plus "Confirm with your adviser" until an org confirms.
   Starter texts are drafted from government-published model material; confirm the licensing note
   for each before M6.
3. **Withholding a lesson for comparison.** Staggered rollout delays a non-required lesson for half
   the audience by six weeks; a human should confirm the default (on, audiences >= 16).
4. **Leads cannot see who has a targeted lesson,** through any row kind. This is the core trust
   promise; changing it is a product decision, not a setting.
5. **Answered: small teams.** Decided in 2.6: the team trend is always shown; the comparison
   verdict only above the floors; "Did it help?" hidden until one exists.
6. **Beacon search-path change.** Gated off by default, capped, fire-and-forget; Beacon owners
   should agree. Beacon's `ILIKE` full-text deserves its own fix.
7. **Copying source text.** The paragraph index follows source eligibility within one sync, and is
   visibility-checked at every read, but it is a second copy to protect.
8. **Attribution accuracy.** Reopens go to the last resolver; bounces to the assignee at the time
   of the move when the activity log has it. Learners see the linked records and can flag errors.
9. **LLM cost and latency.** Live grading on its own lane; measure on the real provider at M6 (the
   Bastion build found the system provider's model retired).
10. **M0 blast radius.** M0 touches every satellite and forces a suite-wide rebuild (12.1). It
    needs a scheduled window; a human should confirm timing relative to the Bastion close-out.
11. **Automatic capture requests.** The engine asks experts for interviews without an admin click
    (capped at one open request per expert per 7 days). Some firms may find this intrusive; the
    setting can switch it to "ask me first".
12. **Brief folder opt-in** stays the default.

**Riskiest decisions:** M0's suite-wide scope (10); the stand-in profile (1); hiding targeted
lessons from leads (4); automatic drafting and capture requests (11); excused people counting as
not completed in Bastion's probe (8.4), which pushes accepted risk into Bastion's exception
process.

---

## 16. Changelog

### Round 0

- Initial draft from the session's submission and reservations, grounded in the monorepo (tip
  0364, port 4025, dev 3025), with verified platform facts (no paragraph anchors; silent Beacon
  co-editing saves; stub embeddings; pairwise similar-ticket tool; no escalation concept; no review
  flag on phases; no role, manager or location on `users`; voice-agent without an interview flow;
  no `hr.training` probe; Bastion-only guards, permits, prescan and Bin gate; Bastion-only proposal
  close).

### Round 1 (43 findings: 35 accepted, 8 adapted, 0 rejected)

Verification notes: every cited file and line was checked. Two reviewer premises were corrected:
Bastion's truth-flip tools are two-step confirm tools, not session-only (`bastion-tools.ts:90-103`),
so S3 is adapted rather than taken at its stated precedent; and the notifications fix needed the
`notifications_source_app_check` widening (0185) the reviewer did not mention. A third platform
fact surfaced: the internal LLM request carries no org id, so provider scope is fixed at the proxy
too (M0 item 11).

**Design**
- [design] blocker - Required training cannot produce a lesson without a written policy: **accepted**; starter sources per lesson-delivered template, published to Beacon by the admin's session; "covered elsewhere" must name a source and is listed in Bastion evidence (1.2, 2.7, 10.1).
- [design] major - The loop waits on human clicks: **accepted**; `auto_draft` default on, engine drafts or requests a capture, approval auto-assigns with a hold option, Skill gaps is an exceptions view (2.1, 6.1). Adapted detail: automatic capture requests capped at one open per expert per 7 days.
- [design] major - No first-run experience: **adapted**; setup wizard and empty states added (6.1, 6.2); the 90-day look-back excludes search misses, which have no history (1.4).
- [design] major - The notifications bell has no feed: **adapted**; notifications via the worker queue, person-concerned only, title-free for targeted (8.1); adds migration 0366 widening `notifications_source_app_check`; 1.5 boundary corrected.
- [design] major - Lessons keep teaching changed text until approval: **accepted**; inline "source changed" notices, check suppression, excluded anchors, pause (2.8).
- [design] major - Profiles entered by hand make mandates assign nobody: **accepted**; company default location, join-date default, timezone hint, supervisor suggestion, `unresolved_count` and a blocking banner (2.7, 4.1, 6.2).
- [design] major - "Did it help?" is dead at small n; decide 15.5: **adapted**; team trend from Brevet's own org-wide signals (phrase-count tools as context), comparison only above floors, page hidden until a verdict exists; treated-only counts removed because they condition on completion (2.6, 15.5).
- [design] major - Brevet and Bastion give two yearly chores: **accepted**; definer read of `bastion_policies`, aligned due dates, linked acknowledgement row (2.7, 4.4).
- [design] minor - Undefined flows and operator wording: **accepted**; approval reminders and escalation, retakes, on-time-while-in-review (`submitted_before_due`), spread first due dates, reviewer disclosure, renamed settings, banned-word list extended (2.4, 2.7, 6.1, 6.3).

**Security**
- [security] blocker - Privacy keyed on reason leaks via recert, offers, audit and runs: **accepted**; keyed on the lesson (`root_lesson_kind`, `brevet_is_targeted`), combined k-floored counts, audit and run rows without person ids, extended route test (3.1, 3.2, 4.1).
- [security] blocker - "Acts for" undefined; self routes allow impersonation: **accepted**; subject is always `request.user.id`, service accounts get `SELF_ONLY`, friction has no tool and needs a session, impersonation refused on friction and training detail (2.9, 5.1).
- [security] major - Completions can be forged: **adapted**; rubrics and model answers hidden from learners and MCP, answers prescanned, grading basis rule, mandate answers with hits to a person; excuse, mandate retirement and mandate "does not matter" become human-decider proposals decided in a session; excused people stay in the probe population as not completed. The stated Bastion precedent was inaccurate (two-step tools there), so the stricter rule is applied to compliance-evidence acts only (2.9, 2.10, 5.1, 8.4).
- [security] major - Injection defense covers only paragraphs: **accepted**; every input class prescanned and wrapped, label display-name deny, interviewer gets references and subjects only, hostile corpus per class (2.2, 2.5, 2.10, 11.3).
- [security] major - Brief private documents and a stale worked example: **accepted**; private Brief excluded, eligibility re-checked every sync, retrieval filtered for the expert, worked example rendered per reader (2.3, 4.4).
- [security] major - Gaps below k and findability notes reveal people: **accepted**; < k gaps for `gap.manage` only, examples need k people and k distinct actors, notes show lexemes only at k, search-miss table unreadable by routes (2.2, 3.1, 3.4, 8.4).
- [security] major - `training.digest` exposes targeted counts to Bolt: **accepted**; event removed, nudges via notifications, catalog test (8.1, 3.2).
- [security] major - Over-broad grants and unchecked provider id: **adapted**; `lesson.write` floored, captures and feedback restricted to the expert and `lesson.write`, provider validated on save and per call plus the proxy-side fix (M0 item 11), provider named on the transparency page, "no AI on chat and search" switch. `lesson.approve`, `review.grade` and `capture.answer` stay member grants because experts are members; the service-layer expert rule is the gate and is route-tested (5.5).

**Stability**
- [stability] blocker - Engine budget contradicts the LLM deadline: **accepted**; async-start slices for every LLM engine, `BREVET_RUN_LEASE_MS` with the boot refinement, heartbeat while waiting, reaper releases to queued, shared budgets and stop grace (7, 7.2).
- [stability] major - Internal base URL and `/v1` disagree: **accepted**; one shared transport with a typed path and no default host, building on #424's guard; M1 engine-name gate (5.1, 7, 12.1 item 1).
- [stability] major - Source sweep hashes everything and reacts to live editing: **accepted**; watermarks, `dirty_at`, 10-minute quiet period, nightly backstop, per-tick counts (2.8).
- [stability] major - Signal key drops repeats and double-counts: **accepted**; key on `source_event_id`, per-kind watermarks with overlap (2.2, 4.1).
- [stability] major - No idempotency markers: **accepted**; conditional-update markers, unique completion per assignment, grade-once, deterministic job ids (4.1, 7).
- [stability] major - No orphan recovery: **accepted**; `tick` engine re-drive with resume and generation ids, reaper release with a cap, recovery test (7, 11.2).
- [stability] major - Interactive and batch work share one permit; budget storage unspecified: **accepted**; two lanes, Postgres budget table (7.3, 4.1).
- [stability] major - Races between approval, regenerate and edits: **accepted**; pin hash check at approval, `content_rev` guarded writes, refuse approve during a compile, combined deltas, transaction-scoped locks only (2.4, 2.8, 4.1).
- [stability] minor - Retention, run uniqueness and scheduling offset: **accepted**; inbox and run pruning, `scope NOT NULL DEFAULT '{}'`, collect tick with delayed per-org jobs (3.4, 4.1, 7).

**Best practices**
- [best-practices] blocker - M0 promotes only Bastion's copies: **accepted**; every copy enumerated, one parameterized core per fact, Bursar and Burn migrated, guards (12.1).
- [best-practices] major - Fourth copy of the boot invariants: **accepted**; into `@bigbluebam/permissions` and `@bigbluebam/rls-connection` (12.1 item 7).
- [best-practices] major - Two RLS mechanisms: **accepted**; rls-connection only (4.3).
- [best-practices] major - Guards move needs a factory and misses apps/api: **accepted**; `createVouchingGuards({ appLabel })`, proposals route uses `authMethodOf`, named RULES (12.1 item 6).
- [best-practices] major - Mutating routes gated by `is_read` actions: **accepted**; `PATCH /me/preferences` uses `training.take`, feedback uses the new `brevet.lesson.feedback`; counts now 26/14/7; route test (5).
- [best-practices] major - Sixth hand-written dispatch hook: **accepted**; table-driven dispatcher at M0 (8.2, 12.1 item 9).
- [best-practices] major - Other-app declarations must ship with their migrations: **accepted**; Beacon Drizzle schema in the same commit, stubs from exact NOT NULL sets, all FKs declared (4, 4.1.1, 4.2).
- [best-practices] minor - Missing guards; 4.6 reads the wrong source: **accepted**; 4.6 compares the probe with the generated manifest, `NOT_ROUTE_SCANNED` at M1, full guard list mapped to milestones (4.5.1, 4.6, 11.5).

**Infrastructure**
- [infrastructure] major - Interactive LLM work waits for batch slots: **accepted** (merged with stability lanes); `brevet-live` and `brevet` service values within the proxy cap of 4; budget arithmetic restated in calls (2.2, 7.3).
- [infrastructure] major - M0 forces an unplanned suite-wide rebuild: **adapted**; new `@bigbluebam/satellite-engine` package for engine helpers, rehearsal on api, worker, bolt-api and bastion-api first, byte-identical scheduler gate; the auth-core move still touches every satellite and is scheduled with the same rebuild (12.1, 15.10).
- [infrastructure] major - Pool sizing worsens the connection shortage: **accepted**; write pool 5, read pool only for a distinct host, transaction-scoped locks (7.2, 9.1).
- [infrastructure] major - Lost enqueues for grade, extraction and compile: **accepted** (merged with stability orphan recovery); 202 on enqueue failure (5.1, 7).
- [infrastructure] minor - Too many worker queues; offset cannot be one cron: **accepted**; three queues dispatched on `job.name`, collect tick with delayed per-org jobs (7).
- [infrastructure] minor - mcp-server URL wiring: **accepted**; `MCP_SERVICE_URL_VARS`, env.ts default, compose entry (9.1).
- [infrastructure] minor - Stop grace hardcoded: **accepted**; env-driven compose values, boot refusal, draining hint (7.2, 9.1, 9.4).
- [infrastructure] minor - Source sync re-hashes everything: **adapted**; merged with the stability watermark fix, plus a nightly backstop (2.8).
- [infrastructure] minor - Search-miss threshold set on placeholder scores: **adapted**; miss defined by `match_sources`, `scorer_version` stored, Redis cap per org; the cap value (30 per minute) is ours (8.4).

