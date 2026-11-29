# Brevet - App Design Specification

> **STATUS: DRAFT, round 2 folded in (round 1: 43 findings, 35 accepted, 8 adapted; round 2: 41
> findings, 37 accepted, 4 adapted; 0 rejected in either round).**
> This document is the build input for Brevet. Where it disagrees with the session submission,
> this document wins. Where it disagrees with the monorepo, the monorepo wins and section 15
> records the discrepancy. Every review finding has a disposition line in section 16.

**Session:** 2026_11_28_20_06
**Winner:** Seat B's learning-and-enablement submission ("Boost", 26 points; runner-up Bevy at 25),
which already absorbed Seat A's friction targeting (Brevet), Seat C's expert capture interview
(Beeline), Seat D's mandate catalog and scenario grading (Bloom), and Seat F's paragraph-pinned
"red build" invalidation and outcome-based ramp (Bootcamp).
**Final name:** **Brevet** (app id `brevet`, a certificate of competence). "Boost" collides with
live ranking vocabulary (`apps/banter-api/src/services/feed-read.service.ts` relevance tier,
Beacon's authority boost, Helpdesk's same-requester boost), so the word "boost" is never used as a
Brevet table, column, tool, route, event, or UI term.
**API:** `brevet-api`, internal `:4025` | **SPA:** `/brevet/`, dev `:3025` | **Realtime:** none in v1 (5.3)

> **Counting rule.** Permissions are counted from the generated manifest
> (`docs/permissions-action-manifest.json`, built from `HAND_AUTHORED` in
> `scripts/generate-permission-manifest.mjs`) against the live probe in 4.6; the 5.5 table is the
> authoring input for `HAND_AUTHORED` and must match it. Tables are enumerated by the generated RLS
> loop over the `brevet_` prefix. MCP tools are counted from the registered file at the Launchpad
> milestone. Seed figures have exactly one source (10.3).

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
12. Milestones (M0a, M0b, M0c platform consolidation, then M1-M10)
13. Reuse ledger
14. Non-goals and v1.1
15. Decisions taken, open questions and risks
16. Changelog

Mapping to the orchestrator's required structure: Overview (1), AI-native design (2, 3), Data model
(4), API surface (5), Frontend (6), Background work (7), Events and integration (8), Infrastructure
(9), Reuse ledger (13), Open questions and risks (15).

---

## 1. Overview and positioning

### 1.1 One-liner

Brevet notices where your team keeps tripping (reopened tickets, work bounced back in review, the
same "how do I" question, searches that find nothing), writes a short lesson from your own docs or
from the one person who knows, teaches it to the people it helps, re-teaches only what changed when
a source paragraph is edited, and shows whether the tripping went down, saying plainly when a team
is too small to prove it.

### 1.2 The customer wedge

A 2-50 person firm has three training problems and no one to own them:

1. **Required training with legal clocks.** Several US states require periodic harassment
   prevention training (for example New York annually for every employer; California every two
   years at five or more employees). SOC 2 and ISO 27001 expect yearly security awareness training.
   This is the urgent, budgeted wedge (reservation (d)). It turns Bastion's `hr.training` control
   from a manual upload into native evidence (8.4), and works on day one with no written policy,
   because each lesson-delivered mandate ships a starter source the admin publishes and edits (2.7).
2. **New-hire ramp.** "Shadow someone for two weeks" plus a wiki that is out of date.
3. **Repeated mistakes.** The same ticket reopened, the same review bounced, the same chat question
   every month. Nobody connects these to training.

LMS products (TalentLMS, Trainual, 360Learning) sit empty because nobody writes courses, and measure
completion, not behavior. Compliance-course vendors (KnowBe4, EasyLlama) sell generic content that
does not match your policy and resend the whole course on every change. Brevet needs no author,
pins lessons to the exact paragraphs they teach, and shows the outcome it was aimed at.

### 1.3 Answering the voters' reservations

| Reservation | Design answer | Where |
| --- | --- | --- |
| (a) Generated-lesson quality is the whole product | Refuses to write what sources do not cover; every sentence carries a pinned citation checked by a quote check plus an entailment check; nothing reaches a learner until the named expert approves it in a session; learners flag "this looks wrong"; a changed source warns inline at once; recorded and hostile corpus gates in CI | 2.3, 2.4, 2.8, 11.3 |
| (b) The corpus is thin at a 5-person firm | Mandates ship editable starter sources; uncovered gaps lead to an expert capture interview published to Beacon, so using Brevet thickens the knowledge base; "Nobody has written this down" is an output; a 90-day look-back finds gaps on day one | 2.5, 2.7, 6.2 |
| (c) The course-and-quiz surface is near commodity | A deliberately small player; the value is zero authoring, paragraph-pinned freshness, targeting from real friction, and an honest outcome view | 1.6, 14 |
| (d) Lower urgency than HR core | Lead with required-training clocks, setup, and the Bastion evidence feed; friction mining is the retention loop | 1.2, 6.2, 8.4 |

### 1.4 Honest limits

- **The suite sees some of the work, not all of it.** A firm that does support in Gmail gets
  required training and ramp, and little gap detection.
- **Small teams cannot produce comparisons.** At 7 people (GILLIGAN) no lesson shows a comparison
  verdict; every gap lesson instead shows the team-wide topic trend, labeled "not a test" (2.6).
- **Statutory content minimums.** Where a statute fixes a duration or format (California's two-hour
  supervisor course), Brevet runs the clock and records an external certificate. Brevet is not legal
  advice: every template carries `reviewed_on`, a source URL, and the UI note "This is not legal
  advice. Review it with your lawyer or adviser." (decision D3, section 15).
- **Beacon's semantic search is a stub.** `apps/beacon-api/src/services/embedding.service.ts`
  returns zero vectors; Beacon's full text is `ILIKE` on title and summary (`search.service.ts:545`).
  Brevet does its own paragraph-level full-text retrieval with an LLM re-rank (2.3).
- **Search misses have no history.** The 90-day look-back covers tickets, tasks and chat only.

### 1.5 Category boundary

| App | Object | Brevet's relationship |
| --- | --- | --- |
| **Beacon** | Knowledge articles | Source of truth Brevet cites. Brevet never edits Beacon content; captures and starter sources are created and published to Beacon by a person's own session. Beacon gains a search-miss table and an org setting (8.4). |
| **Brief** | Documents | Second citable source, non-private documents only. Read only. |
| **Bastion** | Policy acknowledgement, the `hr.training` control | Brevet never records acknowledgement; it records competence, links the mandate to the Bastion policy it teaches, and computes due dates that never fall after the person's Bastion due date (2.7). Bastion reads Brevet completions through a new probe (8.4). |
| **Helpdesk, Bam, Banter** | Tickets, tasks, chat | Read-only signal sources. |
| **Bolt** | Automation | Events with no person ids and no friction content; one optional channel template. |
| **Platform notifications** | `notifications`, worker `notifications` queue | Brevet's per-person nudge channel, delivered through Brevet's outbox (8.1). |
| **Bevy** (runner-up, next in line) | Employment record | Brevet ships a minimal pre-filled learner profile now; Bevy will own the record, and 15 (decision D2) gives the migration path. |
| **Blank** | Public forms | Not reused for checks (13). |

**The enforceable boundary:** Brevet writes zero rows in other apps' tables except through existing
platform paths: `agent_proposals` and `entity_links` inserts, and per-person `notifications` rows
written by the worker's notification job from jobs Brevet's outbox enqueues. Proposal closing goes
through the api route (8.4). Beacon writes happen in the browser under the person's own session.

### 1.6 Cadence

Daily: learners get a bell notification and open "My training"; signals collected nightly; changed
sources processed after a quiet period. Weekly: outcome measurement. Episodic: a new hire's ramp, a
policy edit triggering recertification, a mandate renewal season.

---

## 2. AI-native design

Five AI mechanisms, each with a deterministic core. **The LLM never decides who is assigned, never
grades without a quoted basis, never computes an outcome number, never marks anyone complete, and
never publishes anything a human has not approved.** All LLM calls go through `callInternalLlm`
(`@bigbluebam/shared/internal-llm-client`) to the api's `POST /internal/llm/chat`, each preceded by
a committed budget reservation (7.3) and a leased permit in one of two lanes, and every untrusted
input passes the shared injection prescan (2.10).

### 2.1 The loop, and who drives it

```
signals (nightly) -> clusters -> gaps (window: trailing 30 days from detection)
   -> covered by sources? yes -> engine drafts (cited, pinned) -> expert approves -> assign run
                          no  -> capture request (automatic only if auto_capture) -> Beacon (published) -> draft
   -> learners take it (session) -> completions (append-only)
   -> source paragraph changes -> inline warning at once -> delta -> recertify affected people
   -> outcome view (weekly): team trend for gap lessons; comparison verdict only above the floors
```

**Automation settings (decision D6):**

- `auto_draft` (default **on**): the engine drafts lessons for gaps that pass the thresholds and
  are covered by sources. It does nothing for gaps found by the setup look-back until the admin
  has acted on setup step 6 "What we found" (6.2), so nothing is written about old friction before
  the admin has seen it.
- `auto_capture` (default **off**): when on, the engine asks the top eligible expert for an
  interview on a `needs_knowledge` gap (at most one open automatic request per expert per 7 days).
  When off, the gap waits on Skill gaps with "Ask someone who knows".

All automatic actions are budget-bounded and recorded with `created_by_kind = 'system'` under the
Brevet System user (`...0000b6`). **Approval queues an `assign` run** (scope: the lesson version)
unless the expert ticks "Hold, don't assign yet"; assignment runs in pages (7). With `auto_draft`
off, Skill gaps is a work queue with "Write a lesson" per gap; with it on, an exceptions view.

### 2.2 Friction signals and gap detection

**Signal kinds.** Each signal is one source **event**, attributed to one person, collected by
hardened definer functions (4.4), each with an exposure denominator.

| Kind | Source event (`source_event_id`) | Attributed to | Exposure |
| --- | --- | --- | --- |
| `ticket_reopened` | a `ticket.reopened` row in `ticket_activity_log` (`apps/helpdesk-api/src/lib/ticket-activity.ts:32`) for a ticket resolved in the previous 14 days; event id = activity row id | the agent whose `ticket.status_changed` to resolved (or `ticket.closed`) preceded the reopen | topic tickets they resolved |
| `task_bounced` | a `task.moved` row in Bam `activity_log` (`apps/api/src/services/task.service.ts:1256`) from the confirmed review phase to an earlier phase | the assignee at the time of the move (latest assignment activity at or before it; else current assignee, recorded as approximate) | topic tasks they moved into review |
| `question_asked` | a thread-root `banter_messages` row in a `type = 'public'` channel, after classification | the author | active weeks |
| `search_missed` | a `beacon_search_misses` row (8.4) | the searcher | active weeks |

Unique key `(organization_id, kind, source_event_id)`; `user_id` is data. Collection is watermarked
per org and kind (`brevet_signal_watermarks`): `[watermark - 1 day, now)` with `ON CONFLICT DO
NOTHING`, advanced only when a slice completes.

**Question classification without loss.** Prefilter survivors (`how do i`, `how do we`, `where is`,
`does anyone know`, ends with `?`) are stored as **pending** signals (`classified_at NULL`); the
collection watermark advances independently. A separate `classify` run on the batch lane classifies
pending rows oldest first across nights within budget (batches of 20 messages per call, closed
schema `{is_how_to, topic_phrase}`); rows classified `false` are deleted; only classified rows count
anywhere. The backlog size is in the progress line. With "Don't send chat and search text to AI"
on, rows are classified lexically (prefilter match = how-to).

Not collected: DMs, group DMs, private channels, message bodies beyond public thread roots, time
entries, presence. Helpdesk has no escalation concept.

**Review phase** per project (`brevet_review_phases`), pre-filled by name (`review`, `QA`, `check`),
confirmed in setup.

**Clustering.** Lexical and deterministic (`to_tsvector('english', ...)`, greedy agglomerative on
Jaccard of lexemes at 0.34, seeded by yesterday's clusters). The LLM supplies only a label and a
topic query: label <= 60 characters, every word in the cluster's lexemes or the stopword list, no
org member display name; query lexemes in at least half the signals; otherwise the top three
lexemes. The topic query is stored on the gap and frozen once a lesson is assigned (it defines the
team trend, 2.6).

**A gap is** a cluster with at least `min_gap_signals` (default 4, CHECK `>= 2`) signals from at
least `min_gap_people` (default 2, CHECK `>= 2`) people in the trailing 30 days from detection.

**The k rule, one function.** `gapAtOrAboveK(gap)` (TypeScript) and `brevet_gap_at_or_above_k(gap_id)`
(SQL) return whether `people_count >= k`. Every gap-derived surface calls it (3.1): the gap map,
examples, the capture screen, the worked example, findability notes, `gap.*` and `capture.*`
events, and notifications. `helpdesk_find_similar_tickets` widens the example set only at or above
k.

**Findability versus knowledge.** Before a search-miss cluster becomes a gap, Brevet runs its own
paragraph retrieval; if a paragraph covers it, the cluster becomes a **findability note** for the
article's owner showing the article and matched words (lexemes), never raw queries, and only when at
least `k` distinct people searched.

### 2.3 Lesson writing (grounded, pinned, refusing when uncovered)

**Eligible sources.** Beacon entries with status **Active** and visibility Organization or Project;
Brief documents with visibility `organization` or `project` (never `private`,
`apps/brief-api/src/db/schema/brief-documents.ts:30`) in admin-opted folders. Eligibility is
re-checked every sync; a source that tightens or leaves a folder is dropped and its lessons go to
Needs update.

**Audience and source visibility (one rule).** Gap, required and ramp lessons draft from
**Organization-visible** sources only. A Project-visible source may be used only when the lesson's
whole audience is members of that project (checked at draft time), and then the lesson's audience
is limited to that project. At every assignment (`assign` run, manual `POST /assignments`,
mandate audience recompute, delta recert) each person must pass `preflightMany` on every cited
source; anyone who fails is skipped and counted, and the admin sees "2 people can't see the source
this lesson teaches from [Fix]". `GET /lessons/:id/content` and the lesson reads re-check it per
reader.

**Paragraphs** (`brevet_source_paragraphs`): markdown blocks, each with `anchor` = SHA-256 of the
normalized text, `heading_path`, `ordinal`, text and `tsvector`.

**Retrieval:** `websearch_to_tsquery` over the topic query plus the cluster's top lexemes, top 40,
filtered by `can_access` for the expert, then an LLM re-rank returning ids and scores from the
candidate set. **Coverage** = share of the gap's example cases with a relevant top-8 paragraph at
confidence >= 0.6. **Refusal** below `min_coverage` (0.5): the gap becomes `needs_knowledge`.

**Writing:** one call per section, closed schema: `summary`, `key_points`, `worked_example`
(reference plus template plus hypothetical fallback; **only the hypothetical when the gap is below
k**), `checks` (2-4 questions, rubric criteria and a model answer). Every sentence and rubric
criterion cites `[{paragraph_id, quote}]` (8-40 words).

**Validation:** quote check (normalized substring) drops failures; batched entailment check drops
`unsupported` and highlights `partially`; > 30% dropped rewrites once then `drafting_failed`; inputs
prescanned (2.10).

**Worked example per reader:** re-checked with `preflightMany` at read time; deny means the
hypothetical. Case text never sits in the immutable version row.

**Pins** record paragraph, anchor, SHA-256 of the taught text, and the source version.

**Authorship of edits.** Each sentence and criterion records its author. Only the named expert, in
a session, may save a sentence without a valid quote (`expert_statement`). Others' edits must carry
valid quotes or are dropped, and non-expert edits are highlighted to the expert. Rubric criteria
always cite a pin.

### 2.4 Expert approval

**Choosing the expert:** the top `expertise_for_topic` result who can see every cited source and
**is not one of the gap's signal people** (the friction-makers are rarely the experts); else the
next such result; else the Beacon owner of the most-cited entry; else an admin. Admin can reassign.

The review screen shows each sentence beside its quoted paragraph, dropped and partial sentences
marked, and non-expert edits highlighted. The expert can edit, regenerate a section, reject, pause,
or approve.

**Approval is a vouching act** (auth-core vouching guards, `users.kind = 'human'`, auth method
recorded). **Preconditions,** in one short transaction under
`pg_advisory_xact_lock(hashtext('brevet:lesson:' || lesson_id))`: every pin's `text_sha256` matches
its current paragraph (else 409 `SOURCE_CHANGED`, re-draft queued); no compile or regenerate run for
the version is live (else 409 `DRAFT_IN_PROGRESS`); mandate required elements covered (2.7). The
commit writes the status change, an `assign` run, and outbox rows (notification, proposal close).
A mirror in `agent_proposals` (`owning_app = 'brevet'`, `require_human_decider = true`) shows the
request in the platform queue; deciding it outside Brevet returns 409 `DECIDE_IN_APP`.

**Stalls:** bell notification at request, reminder after 3 days, admin told after 7 days with
"Ask someone else".

### 2.5 Expert capture interview

For a `needs_knowledge` gap, a capture is requested by an admin, an agent, or the engine when
`auto_capture` is on. The expert gets a bell notification ("Can you help write something down?";
the gap label only when the gap is at or above k). Text interview in the SPA, v1:

1. **At or above k:** the gap label and up to five example cases as references with subjects that
   pass `can_access` for the expert; customer-authored ticket bodies are never fed to the
   interviewer. **Below k:** the label only, no cases.
2. The interviewer asks one question at a time (12 turns max, 15-minute target). Each turn is a
   `capture_turn` run on the live lane; the SPA polls.
3. The expert answers in their own words (session only).
4. On submit, a `capture_extract` run proposes statements, each quoting the transcript; prescanned
   turns are flagged and excluded. The expert approves, edits or drops each.
5. **Publish to Beacon.** The SPA, in the expert's session, calls
   `POST /beacon/api/v1/entries/upsert` with `visibility: 'Organization'` explicitly (the upsert
   otherwise defaults to `'Project'` and always inserts `Draft`,
   `apps/beacon-api/src/services/entry-upsert.service.ts:160`), then
   `POST /beacon/api/v1/beacons/:id/publish` (`apps/beacon-api/src/routes/beacon.routes.ts:309`),
   then tells Brevet the entry id. Brevet verifies org and creator. Drafting starts when Brevet sees
   the entry Active (consumed `beacon.published`, 8.2). If the expert declines to publish, the
   statements become a `brevet.capture` source visible only to lesson readers.

**Voice is v1.1** (`apps/voice-agent/src/pipeline.py:15-33` runs log-only without the LiveKit SDK).

### 2.6 Outcomes: the team trend for gap lessons, the comparison only when it means something

**Decision (former open question 15.5):** every **gap lesson** shows the team-wide topic trend; the
comparison verdict appears only above its floors; "Did it help?" is hidden until any lesson has one.

**Team trend.** Counted by the gap's **frozen topic query** matched against the lexemes of the
primary signal kind across the whole org (not by cluster membership, so re-clustering or resolving
the gap cannot change it). **Equal windows, rates:** the "before" rate (events per 4 weeks over the
8 weeks before first assignment) is computed and **stored at first assignment**
(`brevet_lessons.trend_baseline`), so it survives the 180-day signal retention; "now" is the rate
over the latest 8 weeks. Wording: "Reopened radio tickets across the team: about 3 every 4 weeks
before the lesson, about 1 every 4 weeks lately. This is not a test; many things changed at once."
Under 3 events in either window: "Too little activity on this topic to show a trend." A unit test
proves resolving or re-clustering the gap leaves the trend unchanged.

**Who sees it:** `effect.read` holders; for a lesson whose gap is below k, only `gap.manage`
holders.

**Comparison test (above the floors only).** Population: people in the gap's roles with exposure in
the pre-window. **Staggered rollout is off by default (decision D4)**; when an admin turns it on for
a lesson with an audience of at least 16, people are split by a hash of `(lesson_id, user_id)` into
wave A (now) and wave B (6 weeks later). Otherwise treated = completed in the 2-week washout,
comparison = not completed by the end of post; late completers excluded. Windows from assignment `A`:
pre `[A-8w, A)`, washout `[A, A+2w)`, post `[A+2w, A+10w)`. Pooled rates per 10 exposure units;
`DiD = (r(T,post) - r(T,pre)) - (r(C,post) - r(C,pre))`; person-level cluster bootstrap, 2,000
replicates, seeded by run id, 90% interval.

**Floors** (`effectVerdict()`, unit-tested): treated >= 8 and comparison >= 8, both >= `k`; every
group-period exposure >= 20; >= 10 events across cells. Below any floor: no comparison card. Treated
before/after counts are never shown.

**Verdicts** (`m` = 20% of `r(T,pre)`): Helped (interval below 0); Got worse (above 0; to the
expert); No meaningful effect (inside `(-m, +m)`; queues rewrite or retire); No clear effect yet.
Cautions: diverging pre-trends, self-selection without stagger, regression to the mean.

### 2.7 Required training and role ramp

**Catalog** (`apps/brevet-api/src/library/mandates.ts`): templates with key, title, jurisdiction,
applicability, size threshold, **statutory cadence**, first-due rule, delivery (`lesson` or
`external`), required content elements, `source_url`, `reviewed_on`, and for `lesson` delivery a
**starter source** (plain-language policy text drawn from government-published model material).
v1 set: yearly security awareness, data-protection awareness (good practice), harassment
prevention for US-CA, US-NY, US-IL, US-CT, US-DE, US-ME. CA and CT are `external`. Every template
and starter text shows "This is not legal advice. Review it with your lawyer or adviser." The
licensing check of each starter text is a HUMAN_SETUP item before promotion (D3).

**Adoption** asks two questions:

1. **"Which policy does this teach?"** A list of the org's active Bastion policies (definer
   `brevet_bastion_policies_v1`, 4.4), their Beacon articles, or "None yet". Choosing one makes that
   Beacon entry the lesson's required source.
2. If none: **"Publish the starter policy"**: the admin's session creates the Beacon entry
   (`visibility: 'Organization'`) as a **Draft** titled for example "Our harassment prevention
   policy (from the New York model, edit me)". The mandate shows **"Waiting for your policy to be
   published in Beacon [Open it]"** until the entry is Active; drafting starts on `beacon.published`.

**Audience** (roles, work locations, supervisors flag, start-date window) through
`effectiveProfile()`. Unresolved people (no effective location) are counted: `GET
/required/:id/status` returns `unresolved_count`, and Required training shows a blocking banner
"3 people have no work location, so Brevet can't tell if this applies to them [Fix]".

**Coverage** of required content as in round 1: every element covered or "covered elsewhere" with a
named source, listed in Bastion evidence as a manual override.

**Due dates with a linked Bastion policy.** Bastion's acknowledgement is current only for the
current `beacon_version` and within `cadence_days` of that person's own `attested_at`
(`attestedPeople`, `apps/bastion-api/src/services/policies.service.ts:159-169`). So Brevet computes
each person's due date as `min(statutory due, that person's Bastion acknowledgement due)` and
recomputes it when Bastion's `attestation.signed`-equivalent change is seen through the definer
read on each due sweep. **A Bastion cadence never lengthens a statutory cadence.** Bastion-linked
mandates are not spread. On a Beacon version change, My training shows the Bastion re-acknowledgement
row at once with "Bastion asks you to confirm the new version now; Brevet's refresher follows when
it is ready."

**Spreading** first due dates across the first-due window applies only to mandates with no linked
policy.

**Renewal:** reassigned 14 days before expiry.

**Role ramp:** an ordered path of published lessons per role; ramp outcome per role, k-floored.

### 2.8 Delta recertification (the "red build")

**Detecting change.** Events (`beacon.updated`, `entry.upserted`, `beacon.published`,
`beacon.expired`, `document.updated`, `document.yjs_saved`) only set `dirty_at` (and
`first_dirty_at` when null). `source-sync` selects sources that are dirty or whose source watermark
(Beacon `GREATEST(updated_at, yjs_last_saved_at)`, Brief `updated_at`) exceeds the stored
`seen_watermark` minus a 2-minute overlap; Beacon co-editing saves write no version row and no event
(`yjs-persistence.service.ts:16-25`). **Quiet period:** process only after 10 minutes without a
save, **or** once `now() - first_dirty_at > 60 minutes` (maximum deferral). After processing,
`seen_watermark` is set to the watermark **read at slice start**, and `dirty_at` is cleared only
`WHERE dirty_at <= <slice start>`, so a save during processing is seen next tick. A nightly
full-hash backstop catches anything else.

**Re-anchoring, materiality:** as before (anchor equal, trigram >= 0.6 edited, else removed;
deterministic rules then a `materiality` run on the batch lane).

**At once.** On `material` or `unsure`: Needs update; the player shows the new paragraph inline
beside each affected sentence; checks citing the pin are suppressed. **If fewer than half of the
checks remain gradable, new attempts are held** ("This lesson is being updated; we'll tell you when
it's ready") and open due dates extend by `recert_grace_days`. A completion earned with an excluded
anchor stores it; **for a mandate lesson such a completion is stored `outdated`** until the
refresher is done, and Bastion's probe treats it as not completed. The expert can pause.

**The delta** (sentences citing changed pins plus one check per point) supersedes any open delta for
the same parent; after approval an `assign` run assigns it to people pinned to an old anchor or with
it excluded.

**Human override:** "does not matter" with a reason; agents two-step on non-mandate lessons; on a
mandate lesson a human-decider proposal with the four-eyes rule (2.9).

### 2.9 What agents may do, and guardrails

| Action | Autonomous | Needs a human |
| --- | --- | --- |
| Read gaps at or above k, lessons, required-training status, outcomes | yes (`effect.read` for outcomes) | |
| Read gaps below k | `gap.manage`, no examples | |
| Read my own training | subject = caller; a human's own `bbam_` key; service accounts 403 `SELF_ONLY` | |
| Read anyone's friction | **never** | |
| Confirm a gap, run detection, draft, regenerate, request a capture | yes | |
| Dismiss a gap; retire a non-mandate lesson; "does not matter" on a non-mandate lesson | two-step confirm | |
| Assign published lessons (by role or audience for targeted lessons); change due dates of non-targeted assignments | yes, cap 200 per org per day | |
| Excuse from required training; retire a mandate; "does not matter" on a mandate lesson | proposes only | a human decides in Brevet, session, not impersonated, **not the subject and not the proposer** when the org has more than two humans; otherwise the owner decides and the audit and the Bastion probe record `sole_decider` |
| Adopt a mandate | two-step confirm | |
| Approve, answer a capture, take a check, upload a certificate, grade | **never** | the person, session |

**Guardrails:** agent policies via `registerTool`; `asker_user_id` narrows only and is never a
subject; every citation passes `can_access` for caller and asker; no rubric, model answer or friction
through MCP.

### 2.10 Untrusted input

Every LLM input class (paragraphs, customer-written ticket text, chat roots, search queries,
transcript turns, learner answers, materiality texts) is wrapped as data and passes the shared
prescan (base lexicon plus Brevet's grading extension). Hits are counted on the run. Paragraphs with
hits are excluded; signals with hits are clustered but never sent to the labeler or writer; flagged
turns are excluded from extraction; a `met` criterion needs a quoted basis that is a substring of
the answer and does not overlap a hit. **On every mandate lesson,** an answer with a hit or a
low-confidence grade goes to a person.

**Rubrics and model answers** go only to the lesson's expert and `required.manage` holders, and
never to anyone with an open assignment on that lesson; an attempt submitted after its author viewed
the rubric goes to a person. Never through MCP.

---

## 3. Privacy: friction without surveillance

### 3.1 The rule is keyed on the lesson, and on k

**Targeted lesson:** `kind = 'gap'`, or a delta whose root parent is a gap lesson
(`root_lesson_kind`). Every assignment, attempt, completion, audit row, run row, outbox row, event
and notification about a targeted lesson is targeted, whatever its reason. One SQL predicate
(`brevet_is_targeted`) and one TypeScript filter (`engine/aggregates.ts`) enforce it.

**Gap at or above k:** the single `gapAtOrAboveK` rule (2.2).

| Data | Learner | Role lead | Admin | Expert | Agent |
| --- | --- | --- | --- | --- | --- |
| Own friction ("why you got this") | yes, session, not impersonated | no | no | no | no |
| Gaps at or above k | yes | yes | yes | yes | yes |
| Gaps below k | no | no | `gap.manage`, label and counts only | no | `gap.manage` |
| Gap examples | n/a | at or above k and >= k distinct actors among examples, only accessible records, never labeled with who | same | same, for drafting; capture screen below k shows the label only | same, `asker_user_id` |
| Targeted lessons per person | own | **no**: one combined k-floored count | **no** | no | own only |
| Required and role training per person | own | led roles | yes | no | per permissions |
| Answers and scores | own | no | no | "Learner A" only | never |
| Team trend | gap lessons at or above k with `effect.read` | same | same; below k with `gap.manage` | same | same |

**Audience padding** at fewer than k friction people: the lesson is also offered to the rest of the
gap's roles; offered and targeted rows are only ever counted together.

**Targeted assignment is by audience only.** `POST /assignments` for a targeted lesson accepts only
roles or the gap audience and returns the same aggregate response whoever already holds it; no
per-person row is created or listed in the response; PATCH and cancel by id on a targeted
assignment are refused except for the system. `GET /assignments/summary` uses the same combined
k-floored count as `GET /assignments`.

### 3.2 Server-side enforcement

- `GET /me/friction`: session, `request.user.id`, refuses impersonation. **`GET /me/training` and
  `GET /me/certifications` under impersonation omit `why` and filter out targeted rows**, and the
  read is audited. `test/privacy-routes.test.ts` covers impersonated reads too.
- The route and service scan fails if anything outside `services/me.service.ts` and the engines
  selects friction, or if a person-level projection of assignments, completions, attempts, audit,
  outbox or run rows skips the targeted filter, or if a gap-derived surface skips `gapAtOrAboveK`
  (capture and compile paths included).
- k-floor in SQL, `k >= 3`, default 5; **differencing guard** with a stated sibling set: for any
  aggregate cell, the siblings are the same cell under each other value of each filter dimension
  (role, gap, lesson, month) and the unfiltered total; a cell is suppressed when it or its
  difference from any sibling is under k.
- No person ranking or leaderboard.
- Targeted audit rows carry the lesson as subject; `subject_user_id` readable only by that person.
- Run and outbox rows carry no person ids except the outbox `notification` payload's recipient,
  which no route returns.
- **Events carry no `user_id`** (8.1); a catalog test fails on any `brevet` payload field naming a
  person unless it is on an explicit allowlist with a reason (the allowlist is empty in v1), or on
  any count, flag or title derived from targeted lessons.
- Not in `v_activity_unified`.

### 3.3 Transparency and control

"What Brevet looks at" (every member): each signal, whether it is on, retention, who sees what, the
AI provider's name, and Beacon's search-miss setting with a link to change it. Per-source switches,
"Don't send chat and search text to AI", and the learner's own targeting opt-out (session only; not
part of `GET /people` or `PATCH /people/:user_id`).

### 3.4 Retention

Friction signals 180 days (the team-trend baseline is stored on the lesson); `beacon_search_misses`
90 days (pruned in batches); answers while current plus 1 year; capture transcripts 30 days after
decision; inbox 14 days; runs and delivered outbox rows 30 days; all through the shared
`pruneInBatches`.

---

## 4. Data model and migrations

All tables are prefixed `brevet_`, carry `organization_id uuid NOT NULL REFERENCES organizations(id)
ON DELETE CASCADE`, are covered by the generated RLS loop, declare every FK in Drizzle with
`.references()` and matching `onDelete`, and stub other apps' columns with exact nullability
(`pnpm db:check`, #160, #359). User references on append-only tables are plain uuids.

### 4.1 Tables

Every table has `id uuid PRIMARY KEY DEFAULT gen_random_uuid()` unless a composite key is stated;
mutable tables have `created_at`/`updated_at`; enumerations are CHECKed text pinned to the shared
Zod enums in `packages/shared/src/schemas/brevet.ts`.

**Core (migration 0367)**

1. **`brevet_org_settings`** (PK `organization_id`): `setup_completed_at`, `setup_review_done_at`
   (step 6), `default_work_location varchar(6)`, `k_floor int DEFAULT 5 CHECK (k_floor >= 3)`,
   `signals jsonb`, `ai_on_chat_text boolean DEFAULT true`, `auto_draft boolean DEFAULT true`,
   `auto_capture boolean DEFAULT false`, `min_gap_signals int DEFAULT 4 CHECK (>= 2)`,
   `min_gap_people int DEFAULT 2 CHECK (>= 2)`, `min_coverage numeric(3,2) DEFAULT 0.50`,
   `stagger_default boolean DEFAULT false`, `stagger_min_audience int DEFAULT 16`,
   `meaningful_change numeric(3,2) DEFAULT 0.20`, `recert_grace_days int DEFAULT 14`,
   `llm_provider_id uuid`, `ai_use` CHECK in (`normal`, `low`), `collect_minute_offset int`,
   `brief_folder_ids uuid[]`.
2. **`brevet_roles`**, 3. **`brevet_role_members`**, 4. **`brevet_role_leads`** (as round 1).
5. **`brevet_learner_profiles`** (PK `(organization_id, user_id)`): `work_location` (NULL = org
   default), `is_supervisor` (NULL = not set), `started_on` (NULL = `organization_memberships.joined_at`),
   `targeting_opt_out`, `updated_by`, `source` CHECK in (`brevet`, `bevy`) DEFAULT `brevet` (D2).
   Read only through `effectiveProfile()`.
6. **`brevet_review_phases`** (PK `(organization_id, project_id)`).
7. **`brevet_runs`**: `kind` CHECK in (`source_sync`, `signal_collect`, `classify`, `gap_detect`,
   `compile`, `regenerate`, `materiality`, `grade`, `capture_turn`, `capture_extract`, `assign`,
   `effect`, `backfill`); `lane` CHECK in (`live`, `batch`, `none`); `scope jsonb NOT NULL DEFAULT
   '{}'` (attempt id, pin id, lesson version id, section id, capture id); `status` (`queued`,
   `running`, `succeeded`, `partial`, `failed`); `claimed_by`, `slice_token`, `heartbeat_at`,
   `resume_count`, `generation`, `wait_deadline_at` (for `grade`, 3 minutes after queueing),
   `params`, `progress`, `error`, `llm_calls`, `started_at`, `finished_at`. Partial unique
   `(organization_id, kind, scope)` where status in (`queued`, `running`), so a second run of the
   same work is refused. No person ids.
8. **`brevet_audit_log`** (append-only), 9. **`brevet_inbox`**, 10. **`brevet_signal_watermarks`**.
11. **`brevet_llm_usage`** (PK `(organization_id, day, lane)`): `used`, `cap`. **Reserved before
    the call** as its own committed statement (`UPDATE ... SET used = used + 1 WHERE used < cap
    RETURNING`); never refunded.
12. **`brevet_outbox`**: `kind` CHECK in (`notification`, `bolt_event`, `proposal_close`),
    `ordering_key text`, `payload jsonb`, `idempotency_key text`, `status` CHECK in (`pending`,
    `delivered`, `dead`), `attempts int`, `next_attempt_at`, `last_error`, `created_at`
    (`clock_timestamp()`, so rows in one transaction keep their order, Bastion M4 lesson),
    `delivered_at`. Unique `(organization_id, idempotency_key)`. Written in the same transaction as
    the state change and its marker; drained outside any transaction by the shared outbox core
    (backoff 30 s to 6 h, then `dead`; a 4xx is `dead` at once, Bastion #203).

Also in 0367: the Brevet System user `...0000b6`.

**Content (migration 0368)**

13. **`brevet_sources`**: as round 1 plus `first_dirty_at`, `seen_watermark` (replaces
    `last_saved_at`), `status` (`active`, `waiting_publish`, `gone`, `ineligible`).
14. **`brevet_source_paragraphs`** (as round 1).
15. **`brevet_lessons`**: as round 1 plus `audience_project_id uuid NULL` (when limited to a
    project, 2.3), `trend_baseline jsonb NULL`, `held_for_update boolean`.
16. **`brevet_lesson_versions`**: as round 1; sentences and criteria carry `author_user_id` and
    `author_kind`.
17. **`brevet_pins`**, 18. **`brevet_captures`**, 19. **`brevet_feedback`** (as round 1).

**Friction and learning (migration 0369)**

20. **`brevet_friction_signals`**: as round 1 plus `classified_at NULL` (pending questions).
    Unique `(organization_id, kind, source_event_id)`.
21. **`brevet_gaps`**: as round 1 plus `topic_query_frozen_at`, `from_backfill boolean`.
22. **`brevet_mandates`**: as round 1 with `bastion_policy_id` chosen at adoption, `status` adds
    `waiting_policy`.
23. **`brevet_waves`**, 24. **`brevet_assignments`** (as round 1; per-person due date may be
    recomputed for Bastion-linked mandates; `due_recomputed_at`).
25. **`brevet_attempts`**: as round 1 plus `viewed_rubric boolean`.
26. **`brevet_completions`**: as round 1; `assignment_id` UNIQUE; unique `(organization_id,
    mandate_id, certificate_sha256)` where a certificate is present; certificate rows require
    `uploaded_by = user_id`; `status` may start `outdated` (2.8).
27. **`brevet_effect_runs`**: as round 1.

#### 4.1.1 Enumerated table list

27 Brevet tables, asserted by `apps/brevet-api/test/db/rls-coverage.test.ts`. One Beacon-owned table,
`beacon_search_misses`, declared in `apps/beacon-api/src/db/schema/beacon-search-misses.ts` in the
same commit as its migration.

### 4.2 Reused platform tables

| Table | Use | How |
| --- | --- | --- |
| `users`, `organizations` (incl. `settings.beacon.log_search_misses`), `organization_memberships`, `projects`, `phases` | identity, defaults | read; stubs in `bbb-refs.ts` |
| `beacon_entries`, `brief_documents`, `bastion_policies`, `bastion_policy_attestations` | sources, policy alignment | definer functions only |
| signal tables | signals | definer functions only |
| `agent_proposals`, `entity_links` | mirrors, provenance | insert; close through the api route |
| `notifications` | nudges | worker job from outbox; `source_app` CHECK widened |
| `llm_providers` | provider choice | validated on save and before each call |

### 4.3 RLS posture (one mechanism)

Generated policy with `NULLIF(current_setting('app.current_org_id', true), '')::uuid`. Routes use
`requestRlsBinding` on the **route pool**; engine slices use `reserveOrgConnection` /
`releaseOrgConnection` per write on the **engine pool** (9.1), never `.reserve()` directly. Explicit
`organization_id` predicates everywhere; shared `assertRlsBound` (M0a). Cross-org listing via
`brevet_orgs_with_work()`.

### 4.4 Definer functions (migration 0370)

Hardened as round 1 (definer, `STABLE`, fixed search path, PUBLIC revoked, guarded `bam_app` grant,
org guard; params bound as text). PL/pgSQL so bodies may reference tables created later.

| Function | Returns |
| --- | --- |
| `brevet_orgs_with_work()`, `brevet_is_targeted(lesson_id)`, `brevet_gap_at_or_above_k(gap_id)` | as named |
| `brevet_source_changes_v1(org, since)`, `brevet_source_hashes_v1(org, ids)`, `brevet_source_text_v1(org, type, ids)` | as round 1 |
| `brevet_beacon_entry_state_v1(org, ids)` | status and visibility for waiting starter and capture entries |
| `brevet_collect_reopens_v1`, `_bounces_v1`, `_questions_v1` | signal rows with cursors |
| `brevet_exposure_v1(...)` | exposure counts |
| `brevet_bastion_policies_v1(org)` | active Bastion policies: id, title, Beacon entry, `cadence_days` |
| `brevet_bastion_ack_due_v1(org, policy_id, user_ids)` | each person's Bastion acknowledgement due date for the current version (mirrors `attestedPeople`) |

`brevet_collect_search_misses_v1` ships with `beacon_search_misses` (4.5).

### 4.5 Migration plan

Tip at drafting: `0364_bastion_export_dismiss.sql` (re-verified in round 2: no remote branch uses
0365-0379). **Re-verify before each milestone and renumber.** M0 has no migrations.

| # | File | Contents | Milestone |
| --- | --- | --- | --- |
| 0365 | `0365_bolt_source_brevet.sql` | `ALTER TYPE bolt_trigger_source ADD VALUE IF NOT EXISTS 'brevet';` | M1 |
| 0366 | `0366_notifications_source_brevet.sql` | guarded drop and re-add of `notifications_source_app_check` (0185 list plus `brevet`) | M1 |
| 0367 | `0367_brevet_core.sql` | tables 1-12, audit and outbox triggers, Brevet System user | M2 |
| 0368 | `0368_brevet_content.sql` | tables 13-19 | M2 |
| 0369 | `0369_brevet_learning.sql` | tables 20-27 | M2 |
| 0370 | `0370_brevet_functions.sql` | 4.4 | M2 |
| 0371 | `0371_brevet_rls.sql` | RLS loop | M2 |
| observed | `<observed>_permissions_seed_actions_delta_034.sql` | generator output | M2 |
| observed + 1 | `<observed+1>_brevet_builtin_group_defaults.sql` | after the delta applies | M2 |
| next | `<next>_beacon_search_misses.sql` | table, RLS, index, `brevet_collect_search_misses_v1`; Drizzle schema in the same commit | M4 |
| next | `<next>_bastion_probe_training_completed.sql` | Bastion probe (8.4) | M6 |

Headers, `IF NOT EXISTS`, `DROP ... IF EXISTS` before triggers and policies, guarded `DO $$` for the
0366 constraint swap. `pnpm lint:migrations` and `pnpm db:check` at every milestone.

#### 4.5.1 The permission procedure

`brevet-api` in `NOT_ROUTE_SCANNED` and the `permission-manifest-prefixes.test.mjs` fixture at M1;
rows in `HAND_AUTHORED` at M2; then generate, codegen, delta (observe the number), check, migrate,
author defaults at observed + 1, migrate (0282 is the model); `check:permission-catalog` at M2.

### 4.6 The probe is the gate

CI compares the live probe (`permission_group_defaults` joined by `legacy_role`, `app = 'brevet'`)
with the generated manifest and the defaults tiering. Sanity target: owner = admin = 30, member =
17, viewer = 7, guest = 0.

---

## 5. API surface, MCP tools, permissions

Base `/brevet/api/v1/...`. JSON except the CSV report. Cursor pagination `{ data, next_cursor }`,
`?filter[field]=value`, `?sort=-field`; platform error envelope; long work `202`; 409 `STALE` on
`updated_at` conflicts; every body a shared Zod schema. **Two route tests:** no mutating route uses
an `is_read` action; every GET route uses an `is_read` action unless listed in a short allowlist with
a reason (currently empty).

### 5.1 REST endpoints

"S" = session + not impersonated + human. "Self" = subject is `request.user.id`; API key must be a
human's own `bbam_` key (else 403 `SELF_ONLY`). "NI" = refuses impersonation. "IF" = under
impersonation omits `why` and targeted rows.

| # | Method and path | Permission | Auth | MCP tool |
| --- | --- | --- | --- | --- |
| 1 | `GET /me/training` | `training.read` | self, IF | `brevet_my_training` |
| 2 | `GET /me/training/:assignment_id` | `training.read` | self, NI | `brevet_my_training_item` |
| 3 | `GET /me/friction` | `training.read` | self, S | skip: auth: session required, the person's own record |
| 4 | `GET /me/certifications` | `training.read` | self, IF | `brevet_my_certifications` |
| 5 | `PATCH /me/preferences` | `training.take` | self, S | skip: auth: session required, the person's own consent |
| 6 | `POST /me/training/:id/start` | `training.take` | self, S | skip: auth: session required, the person's own act |
| 7 | `POST /attempts/:id/submit` (202) | `training.take` | self, S | skip: auth: session required, vouching act |
| 8 | `POST /attempts/:id/request-review` | `training.take` | self, S | skip: auth: session required, vouching act |
| 9 | `POST /me/certificates` (uploader must be the caller) | `training.take` | self, S | skip: auth: session required, vouching act |
| 10 | `GET /lessons/:id/content` | `lesson.read` + source visibility (2.3) | | `brevet_get_lesson_content` |
| 11 | `POST /lessons/:id/feedback` | `lesson.feedback` | | `brevet_flag_lesson` |
| 12 | `GET /gaps` | `gap.read` (below k: `gap.manage`) | | `brevet_gaps` |
| 13 | `GET /gaps/:id` | same | | `brevet_get_gap` |
| 14 | `POST /gaps/:id/confirm` | `gap.manage` | | `brevet_confirm_gap` |
| 15 | `POST /gaps/:id/dismiss` | `gap.manage` | | `brevet_dismiss_gap` (two-step) |
| 16 | `POST /gaps/detect` | `gap.manage` | | `brevet_detect_gaps_now` |
| 17 | `GET /gaps/:id/experts` | `gap.read` (at or above k) or `gap.manage` | | `brevet_suggest_experts` |
| 18 | `POST /gaps/:id/lesson` (202) | `lesson.write` | | `brevet_draft_lesson` |
| 19 | `POST /gaps/:id/capture` | `lesson.write` | | `brevet_request_capture` |
| 20 | `GET /captures` | `capture.read` + invited expert or `lesson.write` | | `brevet_list_captures` |
| 21 | `GET /captures/:id` | same | | `brevet_get_capture` |
| 22 | `POST /captures/:id/turns` (202) | `capture.answer` + invited | S | skip: auth: session required, the expert's own words |
| 23 | `POST /captures/:id/submit` (202) | same | S | skip: auth: session required, the expert's own words |
| 24 | `POST /captures/:id/statements` | same | S | skip: auth: session required, the expert vouches |
| 25 | `POST /captures/:id/decline` | `capture.answer` + invited | | `brevet_decline_capture` |
| 26 | `GET /captures/:id/markdown` | `capture.read` + invited | | `brevet_capture_markdown` |
| 27 | `POST /captures/:id/beacon-link` | `capture.answer` + invited | | `brevet_link_capture_to_beacon` |
| 28 | `GET /lessons` (team trend only per 2.6) | `lesson.read` | | `brevet_list_lessons` |
| 29 | `POST /lessons` (202) | `lesson.write` | | `brevet_create_lesson` |
| 30 | `GET /lessons/:id` | `lesson.read` + source visibility | | `brevet_get_lesson` |
| 31 | `GET /lessons/:id/versions` | `lesson.read` | | `brevet_list_lesson_versions` |
| 32 | `GET /lessons/:id/versions/:v` (rubrics per 2.10) | `lesson.read` + source visibility | | `brevet_get_lesson_version` (never rubrics) |
| 33 | `PATCH /lessons/:id/versions/:v` | `lesson.write`, or the named expert with `lesson.approve` | uncited sentences: expert, S | `brevet_edit_lesson_draft` (quoted edits only) |
| 34 | `POST /lessons/:id/versions/:v/regenerate` (202) | same | | `brevet_regenerate_section` |
| 35 | `POST /lessons/:id/versions/:v/approve` | `lesson.approve` + named expert or `required.manage` | S | skip: auth: session required, vouching act |
| 36 | `POST /lessons/:id/versions/:v/reject` | same | | `brevet_reject_lesson_draft` |
| 37 | `PATCH /lessons/:id` | `lesson.write` (pause also the expert) | | `brevet_update_lesson` |
| 38 | `POST /lessons/:id/retire` | `lesson.retire` | | `brevet_retire_lesson` (two-step) |
| 39 | `GET /lessons/:id/pins` | `lesson.read` | | `brevet_lesson_pins` |
| 40 | `POST /lessons/:id/pins/:pin_id/judge` | `lesson.approve` + expert | mandate "does not matter": proposal | `brevet_judge_source_change` |
| 41 | `GET /lessons/:id/feedback` | `feedback.read` + expert or `lesson.write` | | `brevet_lesson_feedback` |
| 42 | `PATCH /feedback/:id` | `lesson.write` or expert with `lesson.approve` | | `brevet_handle_feedback` |
| 43 | `GET /reviews` | `review.read` + expert | | `brevet_list_reviews` |
| 44 | `POST /reviews/:attempt_id/decide` | `review.grade` + expert | S | skip: auth: session required, vouching act |
| 45 | `GET /assignments` | `assignment.read` + lead, or `assignment.write` | | `brevet_list_assignments` |
| 46 | `GET /assignments/summary` (same combined k-floored count) | `assignment.read` | | `brevet_status` |
| 47 | `POST /assignments` (targeted: audience only, aggregate response) | `assignment.write` | | `brevet_assign` |
| 48 | `PATCH /assignments/:id` (not targeted) | `assignment.write` | | `brevet_update_assignment` |
| 49 | `POST /assignments/:id/cancel` (not targeted) | `assignment.write` | | `brevet_cancel_assignment` |
| 50 | `POST /assignments/:id/excuse` | `assignment.excuse` | required: proposal | `brevet_excuse_assignment` |
| 51 | `POST /excuses/:proposal_id/decide` (four-eyes) | `assignment.excuse` | S | skip: auth: session required, decides compliance evidence |
| 52 | `GET /required/catalog` | `required.read` | | `brevet_required_catalog` |
| 53 | `GET /required` | `required.read` | | `brevet_list_required` |
| 54 | `POST /required` (adopt; policy question) | `required.manage` | | `brevet_adopt_required` (two-step) |
| 55 | `GET /required/:id/starter-source` | `required.read_source` | | `brevet_required_starter_source` |
| 56 | `POST /required/:id/beacon-link` | `required.manage` | | `brevet_link_required_to_beacon` |
| 57 | `PATCH /required/:id` | `required.manage` | | `brevet_update_required` |
| 58 | `POST /required/:id/retire` (proposal) | `required.manage` | | `brevet_retire_required` |
| 59 | `POST /required/retirements/:proposal_id/decide` (four-eyes) | `required.manage` | S | skip: auth: session required, decides compliance evidence |
| 60 | `GET /required/:id/status` | `required.read` (per person for led roles or `assignment.write`) | | `brevet_required_status` |
| 61 | `GET /required/report.csv` | `report.export` | | skip: multipart/binary, CSV download (same data as `brevet_required_status`) |
| 62 | `GET /lessons/:id/outcome` | `effect.read` (below-k gap: `gap.manage`) | | `brevet_effect` |
| 63 | `GET /effects` | `effect.read` | | `brevet_list_effects` |
| 64 | `POST /lessons/:id/outcome/recompute` | `effect.run` | | `brevet_recompute_effect` |
| 65 | `GET /roles`; `POST`, `PATCH /roles/:id` | `role.read`; `role.manage` | | `brevet_list_roles`, `brevet_upsert_role` |
| 66 | `PUT /roles/:id/members`, `/leads`, `/ramp` | `role.manage` | | `brevet_set_role_members`, `brevet_set_role_leads`, `brevet_set_role_ramp` |
| 67 | `GET /people` (no opt-out field) | `people.read` | | `brevet_list_people` |
| 68 | `PATCH /people/:user_id` (no opt-out field) | `people.manage` | | `brevet_update_person` |
| 69 | `GET /review-phases`; `PUT /review-phases/:project_id` | `settings.read`; `settings.write` | | `brevet_list_review_phases`, `brevet_set_review_phase` |
| 70 | `GET /settings` | `settings.read` | | `brevet_get_settings` |
| 71 | `PATCH /settings` (`llm_provider_id` validated as `apps/bastion-api/src/services/settings.service.ts:150-152`: enabled AND (`scope = 'organization' AND organization_id = org` OR `scope = 'system' AND organization_id IS NULL`); re-checked before every call) | `settings.write` | | `brevet_update_settings` |
| 72 | `GET /setup`; `POST /setup/complete`; `POST /setup/backfill` (202); `GET /setup/found`; `POST /setup/found/:gap_id` (`write_lessons` or `not_training`) | `settings.read`; `settings.write` | | `brevet_get_setup_status`, `brevet_complete_setup`, `brevet_backfill`, `brevet_setup_found`, `brevet_decide_found_gap` |
| 73 | `GET /what-we-look-at` | `training.read` | | `brevet_what_we_look_at` |
| 74 | `GET /runs`, `GET /runs/:id` | `audit.read` | | `brevet_list_runs`, `brevet_get_run` |
| 75 | `GET /audit` | `audit.read` | | `brevet_audit_log` |
| 76 | `GET /search` (lessons the asker can read, incl. source visibility) | `lesson.read` | | skip: resolver-done-internally, consumed by search_everything |
| 77 | `POST /v1/internal/events` | internal | | skip: internal service-to-service, Bolt dispatch inbox |
| 78 | `POST /v1/internal/engines/:engine` | internal | | skip: internal service-to-service, worker engine trigger |
| 79 | `GET /health`, `/health/ready`, `/metrics` | none | | skip: health |

In `docs/reference/mcp-endpoint-mapping.md` each skip is written in CLAUDE.md's required marker form
so its self-check prints `0`. **An agent can do everything a human can under the same permissions
and audit** (Bastion #196); the parity test (`apps/mcp-server/test/brevet-parity.test.ts`) fails on a
route with neither a tool nor a sanctioned skip. Internal routes are 404 at nginx
(`nginx-with-site.conf:171`) and call `internalRequestVerdict`. `BREVET_ENGINE_NAMES` is shared by the
dispatcher route and the worker.

### 5.2 Response sketches

`GET /me/training` returns rows with `kind` (`targeted`, `required`, `role`, `refresher`,
`assigned`), `due_at`, `source_changed`, `bastion_acknowledgement` (linked policy row), and `why`
(session only, omitted under impersonation and for API keys).

`GET /lessons/:id/outcome`:

```json
{ "data": {
  "team_trend": { "label": "Reopened radio tickets across the team", "before_per_4_weeks": 3.0,
                  "lately_per_4_weeks": 1.0, "note": "This is not a test; many things changed at once." },
  "comparison": null,
  "comparison_note": "Comparing people who took the lesson with people who had not needs at least 8 in each group." } }
```

### 5.3 Realtime: none in v1

Drafts, capture turns and grades are async runs the SPA polls (2 s for a turn or grade, 5 s for a
draft). No `/brevet/ws`.

### 5.4 MCP tools

Built in `apps/mcp-server/src/tools-pending/brevet.ts` with each route, registered at M10. Client
`apps/mcp-server/src/clients/brevet-client.ts` (`BREVET_API_URL`). Flagship: `brevet_gaps`,
`brevet_assign`, `brevet_status`, `brevet_effect`. Two-step tools via `confirmTokenStore`
(`BREVET_CONFIRM_ACTIONS`). Cited reads require `asker_user_id`. No tool returns friction, rubrics,
model answers, or per-person targeted rows for anyone but the caller.

### 5.5 Permissions (authoring input for HAND_AUTHORED)

`requires_superuser` false; "floored" = owner and admin.

| Action | is_read | floored | viewer | destructive | confirm |
| --- | --- | --- | --- | --- | --- |
| `brevet.training.read` | yes | | yes | | |
| `brevet.training.take` | | | yes | | |
| `brevet.lesson.read` | yes | | yes | | |
| `brevet.lesson.feedback` | | | yes | | |
| `brevet.lesson.write` | | yes | | | |
| `brevet.lesson.approve` | | | | | |
| `brevet.lesson.retire` | | yes | | yes | yes |
| `brevet.feedback.read` | yes | | | | |
| `brevet.capture.read` | yes | | | | |
| `brevet.capture.answer` | | | | | |
| `brevet.review.read` | yes | | | | |
| `brevet.review.grade` | | | | | |
| `brevet.gap.read` | yes | | | | |
| `brevet.gap.manage` | | yes | | | |
| `brevet.assignment.read` | yes | | | | |
| `brevet.assignment.write` | | yes | | | |
| `brevet.assignment.excuse` | | yes | | | yes |
| `brevet.required.read` | yes | | yes | | |
| `brevet.required.read_source` | yes | yes | | | |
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

**Grants:** owner and admin 30; member the 17 non-floored; viewer 7; guest none. The expert-scoped
actions (`lesson.approve`, `review.read`, `review.grade`, `capture.read`, `capture.answer`,
`feedback.read`) are member grants because experts are members; the service layer admits only the
named or invited expert (or `required.manage` for approval), and route tests prove a non-expert
member gets 403 on each. **Four-eyes** on compliance-changing decisions (rows 40, 51, 59): the
decider may not be the subject or the proposer when the org has more than two humans; otherwise
the owner decides and `sole_decider` is recorded. Enforcement is the fail-closed boot invariant
(`assertPermissionsEnforcement(..., { appLabel: 'Brevet' })` from `@bigbluebam/permissions`, M0a).

---

## 6. Frontend, first run and help

`apps/brevet/` on the shared stack, structured from `apps/bastion/src/`, dev port 3025. Shell
identical to every satellite (sidebar with `SidebarPlatformFooter`, `LaunchpadTrigger`, `OrgSwitcher`,
`NotificationsBell`, Help Center, `UserMenu`, `Launchpad`, theme tokens, `mountBureauClient`,
`initSystemErrorReporter({ service: 'brevet' })`, `PermissionsProvider`/`useCan`,
`ImpersonationBanner`, shared `loadSession` and `<SessionReconnectingNotice />`, shared SPA test
setup, dark controls and sanitizer).

### 6.1 Pages and empty states

As round 1, with these changes: **Skill gaps** is a work queue ("Write a lesson", "Ask someone who
knows", "Not a training problem") when `auto_draft` is off and an exceptions view when on; empty
state "Brevet checks for repeated problems every night. Nothing yet. [Look back 90 days]". **Lessons**
shows the team trend line only to readers allowed by 2.6. **Required training** shows "Waiting for
your policy to be published in Beacon [Open it]" and the unresolved banner, and the legal note.
**Lesson** shows "This lesson is being updated; we'll tell you when it's ready" while held, and a
learner gets a bell notification when a person-checked or async grade is decided ("Your answer was
checked"; title-free for targeted lessons). **Did it help?** is hidden until any comparison verdict
exists. **Settings:** "Hide numbers smaller than [5] people", "Write lessons automatically" (on),
"Ask experts automatically" (off), "Give half the team new lessons 6 weeks later so you can compare"
(off), "AI use per day: [normal / low]", "Don't send chat and search text to AI".

### 6.2 Setup and first run

`/brevet/setup` (modeled on `apps/bastion/src/pages/setup.tsx`), shown to admins until complete:

1. **Where do your people work?** Company default location; timezone hints to confirm one by one;
   start dates from join dates; supervisors suggested from role leads.
2. **Required training.** Catalog with the legal note; for each choice the policy question (2.7) and,
   if none, "Publish the starter policy" (creates a Beacon Draft in the admin's session).
3. **Review steps.** Pre-filled review phase per project, confirmed in one list.
4. **What Brevet looks at.** Sources and the AI setting.
5. **Look back over the last 90 days** (a `backfill` run on its own worker queue): tickets, tasks,
   chat.
6. **What we found.** Backfilled gaps at or above k with labels and counts; gaps below k as a
   number only ("2 smaller patterns, fewer than 5 people each"). Per gap: "Start writing lessons"
   or "Not a training problem". Engine actions on backfilled gaps wait for this step.

### 6.3 Plain-language rules

No ids, hashes, anchors, enum values or the words "module", "pin", "anchor", "DiD", "cohort",
"materiality", "friction signal", "cluster", "k-floor", "stagger", "budget", "provider id"; numbers
with units and windows; "Fewer than 5 people"; statistics as sentences; place names. Component test
for UUID patterns and banned words.

### 6.4 State and help

TanStack Query with optimistic updates and rollback; Zustand for local UI state. Help:
`docs/apps/brevet/help.md`, `guide.md`, `meta.json`, `mcp-tools.md`, `help-index.json`; topics as
round 1 plus "What the legal templates are and are not".

---

## 7. Background work

All jobs call brevet-api through the shared transport `postSatelliteInternal('brevet',
'/v1/internal/engines/<name>', body, { timeoutMs })` (M0b). Queues (registered with
`registerSatelliteQueue` and `addSatelliteSchedule`, M0b):

| Queue | Concurrency (env-driven) | Jobs |
| --- | --- | --- |
| `brevet-control` | 1 | `tick` (every 5 min), `run-reaper` (every 5 min), `outbox-drain` (every 1 min), `inbox-drain` (every 1 min); each slice at most 25 s, no LLM |
| `brevet-sweep` | 2 | `source-sync` (every 5 min), `collect-tick` (every 15 min, 02:00-03:59 UTC), `collect-org` (delayed per org, `jobId = brevet-collect-<org>-<yyyymmdd>`), `due-sweep` (hourly :05), `assign` (paged slices), `effect` (Monday 13:00), `proposal-reconcile` (every 15 min), `retention` (05:40); synchronous 25 s slices only, never polls an LLM run |
| `brevet-live` | `BREVET_LIVE_CONCURRENCY` (default 8) | per-org lane runner `brevet-live-<org>-g<generation>` |
| `brevet-batch` | `BREVET_BATCH_CONCURRENCY` (default 8) | per-org lane runner `brevet-batch-<org>-g<generation>` |
| `brevet-backfill` | 1 | `backfill` |

**Per-org lane runners.** An LLM run is queued as a `brevet_runs` row (`lane`, `scope`); queueing
also adds the org's lane-runner job (deterministic jobId, so at most one active runner per org per
lane). The runner asks brevet-api for the org's next queued run in that lane, starts it as an
**async-start slice** (claim with fenced `slice_token`, cross-replica slice lock failing open, slice
runs in brevet-api, returns at once) and polls until it ends, then takes the next; it stops after a
poll cap (Bastion #201) and hands over by re-enqueuing with `generation + 1`. One org therefore
holds at most one slot per lane, and other orgs' runners proceed. Starvation test: org A with 6
queued grades, org B's grade starts within one poll.

**Grade wait cap:** a `grade` run not started by `wait_deadline_at` (3 minutes) becomes
`needs_review` ("A person will check your answer").

**Recovery (`tick`):** queued runs without a live runner get their runner re-enqueued; attempts
submitted more than 2 minutes ago with no `grade` run get one (the partial unique refuses
duplicates); captures `submitted` without statements and lessons `drafting` without a live run get
runs. The reaper releases a run whose heartbeat is older than the lease to `queued` with
`resume_count + 1` and fails it after 5 releases. A submit whose enqueue fails still answers 202.

**Outbox.** Every notification, Bolt event and proposal close is an outbox row written in the same
transaction as the state change and its marker (`created_notified_at`, `due_soon_notified_at`,
`overdue_notified_at`, `expired_notified_at` set by conditional `UPDATE ... WHERE marker IS NULL
RETURNING`). `outbox-drain` delivers with the shared outbox core: notifications as
`NotificationJobData` on the worker's `notifications` queue (jobId = idempotency key), events through
`publishBoltEventChecked` (with `_event_id`), proposal closes through the api route.

**Assignment runs.** Approval, mandate audience changes and delta recert create an `assign` run;
`brevet-sweep` assigns in pages of 200 under the partial unique, writing outbox rows per page.

All `add` calls use colon-free deterministic jobIds and `SCHEDULED_JOB_RETENTION`; all workers join
the graceful-shutdown list. **Until the Brevet internal URL is set** (Railway propagation, 9.4), the
worker logs one line and skips registering Brevet queues.

### 7.1 Progress logging

Start line before each slow step and completion line with elapsed time; per-slice counts (source
sync: dirty, still being edited, past maximum deferral, processed, unchanged; classify: backlog);
LLM steps state their call count up front. `src/server.ts` prints a line before dynamically importing
`main.ts`.

### 7.2 Time budgets, the run lease, stop grace

`BREVET_LLM_TIMEOUT_MS` 60000, `BREVET_ENGINE_TIMEOUT_MS` 30000, `BREVET_RUN_LEASE_MS` 180000;
`env.ts` refuses when `LLM_TIMEOUT + hold margin > RUN_LEASE`. Stop grace uses the shared core
(`packages/shared/src/stop-grace.ts`) through the promoted wrapper `stopGraceProblemFor({
llmTimeoutMs, engineTimeoutMs, envName })`, which counts the HTTP-close budget too. A Bastion-style
`SLICE_WRITE_CUTOFF` discards a slice's write that arrives after its lease. Advisory locks are
transaction-scoped around final writes only.

### 7.3 LLM lanes and the budget

| Lane | Redis keys | Service-wide | Per org | `service` | Used by |
| --- | --- | --- | --- | --- | --- |
| live | `brevet:llm:live`, `...:org:<org>` | 2 | 1 | `brevet-live` | grade, capture turn, capture extract |
| batch | `brevet:llm:bg`, `...:org:<org>` | 2 | 1 | `brevet` | compile, regenerate, classify, labels, materiality, entailment |

The proxy buckets per `X-Internal-Service` (`internal-llm.routes.ts:251`), so each value gets the
default cap of 4 and 120 per minute. **Order per call:** reserve budget (committed, never refunded)
-> take the permit -> call -> write the result in its own guarded transaction. Budgets: `normal`
gives live 150 and batch 300 calls per org per day; `low` halves both. Spent live: "A person will
check your answer"; spent batch: drafting and classification wait until tomorrow.

---

## 8. Events and integration

### 8.1 Notifications and events

**Notifications** (outbox, then the worker's `notifications` queue; `source_app: 'brevet'`;
person-concerned only; title-free for targeted lessons; the gap label only when at or above k):
assignment created, due soon, overdue, grade decided, lesson waiting (and reminders, escalation),
capture requested, answer needs a person, excuse or retirement waiting.

**Bolt events (source `brevet`),** delivered through the outbox with `publishBoltEventChecked`,
registered as `brevetEvents` with the catalog's `org_id` field. **No payload contains a person id**
(Burn's shaping, `apps/bolt-api/src/services/event-catalog.ts:3339-3343`, because
`bolt.automation.create` is a member default, `infra/postgres/migrations/0145_permissions_seed_actions.sql:760`).
No event about targeted lessons' assignments, completions or refreshers.

| Event | Payload (besides `org_id`) |
| --- | --- |
| `gap.detected`, `gap.needs_knowledge` | `gap_id`, `label`, `signal_count` (only at or above k) |
| `lesson.awaiting_approval` | `lesson_id`, `title`, `kind` |
| `lesson.published` | `lesson_id`, `title`, `kind`, `version` |
| `lesson.needs_update` | `lesson_id`, `title`, `changed_sources` |
| `capture.requested` | `capture_id`, `expires_at` (no label, no person) |
| `assignment.created`, `assignment.due_soon`, `assignment.overdue` | `assignment_id`, `mandate_id`, `kind` (`required`, `role`), `due_at` |
| `training.completed` | `assignment_id`, `mandate_id`, `kind`, `valid_until` |
| `certification.outdated`, `certification.expired` | `assignment_id` or `completion_id`, `mandate_id` |
| `effect.measured` | `lesson_id`, `title`, `verdict` |

A rule that needs the person resolves it through a permissioned Brevet read (`brevet_required_status`).
**Bolt template:** one, "Post new published lessons to a channel". Per-person nudges are
notifications only.

### 8.2 Consumed

One row in the M0b table-driven dispatcher: `{ app: 'brevet', urlEnv: 'BREVET_API_INTERNAL_URL',
consumes: brevetConsumesEvent, buildBody }` (no `admits` gate). Events: `beacon.updated`,
`entry.upserted`, `beacon.published`, `beacon.expired` (source `beacon`); `document.updated`,
`document.yjs_saved` (source `brief`); `proposal.decided` for `owning_app = 'brevet'` (`platform`).

### 8.3 entity_links

`brevet.lesson` `derived_from` each cited `beacon.entry` or `brief.document`; delta `derived_from`
parent.

### 8.4 Required changes outside `apps/brevet*`

Platform consolidation is M0a/M0b/M0c (12.1). Brevet-specific:

| Change | Owner | Milestone |
| --- | --- | --- |
| `BOLT_SOURCES` gains `brevet` + 0365; notifications `source_app` + 0366 and the `NotificationJobData` comment | shared, api | M1 |
| `POST /internal/expertise/for-topic` (internal secret, required `asker_user_id`) | api | M3 |
| **Beacon search misses** (decision D7): table and Drizzle schema in one commit; insert from `hybridSearch` only when **`top_k > 0`, full-text fallback enabled, the caller is a human session** (not an API key or MCP), and **no result has the `fulltext` match source** (`tag_expansion` ignored, it is seeded by stub semantic hits, `search.service.ts:190-208`); deduped per `(user_id, query_norm)` over 10 minutes; `scorer_version` stored; per-org Redis cap 30 per minute (fails open); gated by **Beacon's org setting `organizations.settings.beacon.log_search_misses`** (absent means on), changed through the api's existing `PATCH` org route (`apps/api/src/routes/org.routes.ts:72`) from a Beacon settings toggle, and read by beacon-api with a 5-minute cache; no route reads the table; 90-day pruning with `pruneInBatches` in the existing `beacon-expiry-sweep` | beacon-api, beacon SPA, worker | M4 |
| Visibility types `brevet.lesson`, `brevet.required_training` (a lesson is visible when the asker holds `brevet.lesson.read` and passes every cited source) | api, shared | M5 |
| Bastion probe `training.completed` v1: population = mandate audience as of `as_of`; missing = no `current` completion in cadence; excused people stay, are reported with reason and `sole_decider` when applicable, and count as not completed; `outdated` completions count as not completed; manual overrides listed; refs as `bam.user`. Probe-catalog entry, predicate, suggested assertion on `hr.training` when a mandate has `bastion_tag = 'security_awareness'` | bastion-api | M6 |
| `search_everything` Brevet arm | mcp-server | M8 |

### 8.5 Search and activity

Published lessons the asker can read (source visibility included); never friction, gaps or
assignments. Not in `v_activity_unified`.

---

## 9. Infrastructure

### 9.1 Compose service

**brevet-api** modeled on `bastion-api` (`docker-compose.yml:1201`) minus storage: packages
`shared`, `permissions`, `auth-core`, `rls-connection`, `service-health`, `logging`,
`satellite-engine`; env as round 1 plus `BREVET_RUN_LEASE_MS`, `BREVET_TRUST_PROXY_HOPS` (default
1, through the suite-wide `resolveTrustProxy`, M0a), `STOP_GRACE_SECONDS=${BREVET_STOP_GRACE_SECONDS:-75}`,
`stop_grace_period: ${BREVET_STOP_GRACE_SECONDS:-75}s`; depends on migrate, postgres, redis;
healthcheck `/health`.

**Pools (Bastion's shape, `apps/bastion-api/src/db/index.ts:6-23`):** a drizzle **route pool**
`max: 4` and a separate raw **engine client** `max: 6` (needed because drizzle's postgres-js
serializers break raw tagged-template binding of Dates and objects). Engine arithmetic: at most 4
concurrent LLM slices (2 live + 2 batch permits) plus 1 synchronous sweep slice plus 1 control slice
(outbox, inbox, tick, reaper), each holding a connection only while writing or heartbeating = 6.
Per replica 10, the Bastion figure, within `max_connections=200` (`docker-compose.yml:21`). Worker
concurrency does not consume brevet-api connections (the worker only polls over HTTP).

No bucket and no new stable secret. **worker** and **bolt-api** gain `BREVET_API_INTERNAL_URL`
(compose and `env.optional` on their `services.mjs` entries, so Railway propagates it). **mcp-server**
gains `BREVET_API_URL` (`env.ts` default `http://brevet-api:4025/v1`, compose next to
`BASTION_API_URL`, `MCP_SERVICE_URL_VARS`). `sibling-url-names` FACTS and `internal-secret-wiring`
updated. frontend depends on brevet-api.

### 9.2 nginx, 9.3 frontend image

As round 1 (`/brevet/` SPA, runtime-resolved `/brevet/api/`, no-cache and asset regexes, CSP hashes,
literal upstream in `nginx.conf`, regenerated Railway conf and gates; four Dockerfile lines).

### 9.4 Deploy catalog and env hints

`services.mjs` entry as round 1 with `BREVET_RUN_LEASE_MS`, `BREVET_TRUST_PROXY_HOPS`,
`BREVET_LIVE_CONCURRENCY`, `BREVET_BATCH_CONCURRENCY` (worker) in optional lists; **`BREVET_API_INTERNAL_URL`
in `env.optional` of the `worker` and `bolt-api` entries** (`buildPropagatedVariables`,
`scripts/deploy/shared/railway-orchestrator.mjs:234`, propagates only listed variables);
`BREVET_API_URL` on mcp-server. Hints: computed URLs with propagate, timing literals,
`BREVET_TRUST_PROXY_HOPS` (`2` on Railway as for Bastion), and the draining-seconds hint extended to
brevet-api. Gate: `syncNew` dry-run adds the URL to the existing worker and bolt-api.

### 9.5 Health and scaling

`/health`, `/health/ready`, `/metrics` only; readiness Postgres and Redis. `registerGlobalRateLimit`
keyed on the client address resolved by the shared trust-proxy rule, with valid internal-secret
callers in `allowList`. Stateless; fenced claims, leased permits, Postgres budget, unique keys,
outbox, transaction-scoped locks.

### 9.6 Registration checklist

As round 1, plus: M1 `services.mjs` worker and bolt-api `env.optional` entries, `NOT_ROUTE_SCANNED`,
0365 and 0366; M4 Beacon schema, setting and SPA toggle; M10 the Launchpad merge unit.

---

## 10. Seed data (GILLIGAN)

`scripts/seed-gilligan/brevet.mjs` after `bastion.mjs`; Skipper and the cast act through their own
sessions; `BREVET_SEED_EXPECTATIONS` in `brevet.expectations.mjs`.

### 10.1 The story

Skipper runs setup: default location Hawaii; Ginger confirmed California and the Howells New York
from timezone hints; review phase confirmed; ticket, task and chat signals on; the look-back finds
the radio problem; in "What we found" Skipper picks "Start writing lessons" for it. Two reopens of
"Radio broke again (Gilligan touched it)" and three #radio-repair questions form a gap of 3 people.
Because the island's floor is set to 3 for the demo ("Hide numbers smaller than [3] people", the
lowest allowed), the gap is visible. The engine drafts "Fixing the coconut radio" from the
Professor's Organization-visible "Building a Two-Way Radio from Coconuts"; the Professor (not one of
the signal people) approves from his bell; the assign run gives it to Gilligan and the Skipper as a
targeted lesson and offers it to the other radio operators. Mrs. Howell sees one combined count.

The Professor edits the antenna paragraph; after the quiet period the lesson shows the new text
inline, and the refresher reaches exactly the people who learned the old paragraph.

"Hammock collapsed - third time this week" has no source; `auto_capture` is off, so Skipper clicks
"Ask someone who knows"; the Skipper's interview is published to Beacon as an Organization-visible,
Active "Hammock Knots That Hold", and the lesson follows.

Required training: "Security awareness (yearly)" linked at adoption to Bastion's security policy, due
dates never later than each person's Bastion acknowledgement; "Harassment prevention (New York)" for
the Howells, from the starter policy Skipper published and then activated in Beacon; "Harassment
prevention (California)" for Ginger, external, certificate from Bin; ramp "Coconut safety under the
palms" for Supply runners. Gap lessons show the team trend; "Did it help?" is hidden.

### 10.2 What the seed creates

Setup complete with step 6 decided; roles, leads and profile overrides as round 1; the k floor at 3;
gaps radio (published), hammock (captured, published), signal fire (waiting, below k, shown to
Skipper only); lessons radio, refresher, hammock, security awareness, NY harassment, coconut safety;
security awareness 5 of 7, both Howells, Ginger's certificate; team trends on gap lessons; no
comparison verdict.

### 10.3 One source for the numbers

Design targets set once in `BREVET_SEED_EXPECTATIONS`; everything else reads from there.

---

## 11. Test plan

### 11.1 Unit

`effectVerdict()`; team trend (frozen query, stored baseline, equal windows; resolving or
re-clustering leaves it unchanged); aggregates and the differencing sibling set; `brevet_is_targeted`
and `gapAtOrAboveK` agree with their SQL twins; paragraphs and re-anchoring; materiality rules;
quote check; grading acceptance; label validation; `effectiveProfile()`; mandate audiences and due
dates as `min(statutory, Bastion)`, never longer than statutory; budget reserve before call.

### 11.2 Integration (DB-backed)

RLS coverage and definer checks; privacy scan incl. impersonated `GET /me/training`, capture and
compile paths below k; self routes and `SELF_ONLY`; vouching routes; non-expert 403s; four-eyes and
`sole_decider`; targeted assignment by audience returns the same response whoever holds it;
provider validation (other org and system-with-org refused); Beacon upsert then publish then
eligible then drafted; Project-source lesson skips non-members and reports them; source sync: a save
during processing is seen next tick, a document edited for 70 minutes is processed at 60; signal
event keys; a second grade run for the same attempt is refused; recovery with Redis stopped; the
outbox delivers after a bolt-api outage and dead-letters a 4xx; held lesson when fewer than half the
checks are gradable; mandate completion with an excluded anchor is `outdated` and fails the probe;
Bastion probe including excused and `sole_decider`; starvation test (7).

### 11.3 LLM corpus gates

Recorded plus hostile per input class (paragraphs, ticket text, chat roots, search queries,
transcripts, learner answers, materiality texts); grading agreement >= 85%; no material edit judged
immaterial; labels never name a person.

### 11.4 Playwright stories (GILLIGAN)

1. Skipper completes setup, including step 6 and publishing then activating the NY starter policy.
2. Gilligan gets a bell notification, takes the radio lesson, gets "Not yet", retakes, passes, and
   is told "Your answer was checked" for a person-checked answer.
3. The Professor approves from the bell; the assign run assigns without further clicks.
4. The antenna edit shows inline after the quiet period; the refresher reaches only the right people.
5. Skipper asks for the hammock capture; the interview is published Active to Beacon; a lesson is
   drafted.
6. Mrs. Howell sees required training per person and one combined count for targeted lessons.
7. Ginger uploads her certificate.
8. A gap lesson card shows the team trend; "Did it help?" is not in the navigation.
9. Bastion's `hr.training` shows the Brevet check.
10. A service account drives a gap to a draft, cannot approve, cannot read friction; its excuse
    becomes a proposal Mr. Howell (admin, not the proposer) decides.
11. The Launchpad lists Brevet; `/docs/reference` lists its tools.

### 11.5 Convention gates

Full `pnpm test:scripts` mapped to milestones as round 1, plus the root gates it does not run:
`check:internal-secret-guard`, `check:dockerfile-chown`, `check:no-coerce-boolean` (M1);
`check:permission-catalog` (M2); `check:mcp-tool-schemas`, `docs:readme:check`, `docs:manual:check`
(M10); and each M0 sub-step's guards (12.1).

---

## 12. Milestones

### 12.1 M0: platform consolidation in three revertible merges, one rebuild window (decision D1)

**When:** after the Bastion close-out has passed and released its gates; M0 is Brevet's first build
step. #424 is already merged (`bb39b3ae`), so `scripts/lib/worker-internal-routes.test.mjs` is the
base the transport extends. Rule for every item: enumerate every copy, one parameterized core,
migrate every copy in the same merge, a `scripts/lib` single-source guard. M0 has no migrations.

**M0a - package extractions, no behavior change.** New server-only package
`@bigbluebam/satellite-engine` (copied only by the services that use it, so watch patterns redeploy
only those).

| # | Fact | Copies | Core | Guard |
| --- | --- | --- | --- | --- |
| a1 | Leased LLM permits | `apps/bastion-api/src/lib/llm-permits.ts`, `admitLlmCall` (`apps/api/src/routes/internal-llm.routes.ts`) | key prefix and lane options | sorted-set admit pattern |
| a2 | Engine budgets and run-lease refinement, slice lock, `pruneInBatches`, the Bastion stop-grace wrapper as `stopGraceProblemFor` over `packages/shared/src/stop-grace.ts` | bastion-api `engine/budgets.ts`, `lib/slice-lock.ts`, `engine/sweeps.ts`, `boot/stop-grace.ts` | satellite-engine | guard |
| a3 | Outbox | `apps/bastion-api/src/engine/outbox.ts` | parameterized kinds, ordering keys, backoff, 4xx dead | guard |
| a4 | Injection prescan | bursar-api and bastion-api `lib/injection-prescan.ts` | base lexicon plus caller extensions | guard |
| a5 | Bin asset gate | bursar-api `bin-asset-access.ts` and `.db.ts`, bastion-api `bin-asset-access.ts` | scan-policy argument, neutral outcome, decision not throw, records the Bin version | guard |
| a6 | Vouching guards, auth method | `apps/bastion-api/src/lib/guards.ts`, inline at `apps/api/src/routes/proposals.routes.ts:347` | `createVouchingGuards({ appLabel })`, `authMethodOf` in auth-core | RULES in `auth-core-single-source.test.mjs` |
| a7 | Boot invariants | `boot/assert-permissions-enforce.ts`, `boot/assert-rls-bound.ts` in burn, bursar, bastion | `assertPermissionsEnforcement(resolved, onUnknown, { appLabel })` in permissions; `readRlsBackstopStatus(execute)` and `assertRlsBound({ execute, logger, appLabel })` in rls-connection (query injected) | guard on those file names and local definitions |
| a8 | Trust proxy (#431) | `apps/bastion-api/src/lib/trust-proxy.ts`; 23 of 25 satellites set none; apps/api uses spoofable `trustProxy: true` | `resolveTrustProxy(hopsEnv)` in `@bigbluebam/service-health`, used by `registerGlobalRateLimit`; each service gets `<APP>_TRUST_PROXY_HOPS` (default 1) | single-source guard; a test that every Fastify service passes a resolved `trustProxy` |

LLM error classes stay in `@bigbluebam/shared/internal-llm-client` (#283); Bursar's
`LlmMalformedError` moves there.

**M0b - worker and bolt-api wiring.**

| # | Fact | Copies | Core | Guard |
| --- | --- | --- | --- | --- |
| b1 | Satellite internal transport and `/v1` | worker `{bastion,bulwark,burn,bursar}-shared.ts`, `braid-proposal-reconcile.job.ts:41,59`, `lib/burn-precheck.ts:103,204`, `apps/{bulwark,burn,bursar}-api/src/lib/braid-resolve.client.ts`, the bolt-api hooks | `postSatelliteInternal(app, path: \`/v1/internal/${string}\`, ...)`, no default host, throws when unset. **Same merge:** add `BURSAR_API_INTERNAL_URL` (and every satellite URL bolt-api and worker rely on by default) to compose for worker and bolt-api, confirm `env-hints.mjs` propagates them, delete the `.default(...)` satellite URLs in `apps/bolt-api/src/env.ts` and the worker's helpers | `worker-internal-routes.test.mjs` taught the call form; a guard on hand-built fetches scoped to `BASTION|BULWARK|BURN|BURSAR|BRAID|BREVET_API_INTERNAL_URL`, allowlisting `BBB`, `BENCH`, `BOOK` |
| b2 | Worker queue registration | `registerBurnSweep` (worker.ts:2555, nullable schedule, concurrency), `registerBursarSweep` (2675, limiter), `registerBastionSweep` (2733, `tz`) | `registerSatelliteQueue(app, queue, handlers: Record<jobName, fn>, { concurrency, limiter })` (one Worker, dispatch on `job.name`) and `addSatelliteSchedule(queue, { id, pattern, tz?, name, opts })` | snapshot of every `upsertJobScheduler` call's full arguments and each Worker's concurrency and limiter, byte-identical before and after; the jobId and retention scan (`src/lib/bastion-jobs.test.ts`) moves into the helper's test |
| b3 | bolt-api satellite dispatch | five hooks | row `{ app, urlEnv, consumes(source, type, payload), admits?(redis, event), buildBody(event) }` with a shared POST, 5 s timeout and secret check; all five predicates in `@bigbluebam/shared`; Bulwark's Redis gate and body mapper as row hooks | the existing hooks' tests run against the dispatcher; `bolt-bastion-enqueues.test.mjs` stays green |

**M0c - api contract steps.**

| # | Change |
| --- | --- |
| c1 | `POST /internal/proposals/:id/close` with an `owning_app` allowlist; the Bastion path stays as an alias |
| c2 | Expand step: optional `organization_id` on the internal LLM request; when present the proxy enforces org-or-system provider scope; `callInternalLlm` sends it. Making it required is a later contract release |

**Rehearsal per sub-step (smoke scale, real stack, through to consumption).** Build from the clean
worktree: api, worker, bolt-api, bastion-api, **bursar-api, burn-api, bulwark-api**, and one
auth-core-only satellite (bond-api). Boot each satellite with `BBB_RLS_ENFORCE=1`. After M0a:
every rebuilt service boots; a Bastion AI compile runs through the shared permits; a bond-api session
and API-key smoke passes; the rate limit keys on the client address behind nginx. After M0b: every
satellite engine answers 2xx through the new transport from inside the worker container with nothing
thrown; the scheduler and Worker snapshot is identical; one event per satellite ingests through the
dispatcher. After M0c: a Bastion proposal closes through the new route; an LLM call with another
org's provider id is refused. Then rebuild every image serially (15-45 minutes each) and run every
satellite's existing smoke.

**Rollback:** each sub-step is one merge commit; on `stable` it rolls back as one revert commit. No
migrations are involved. Promotion is one push that redeploys the watchers once.

**Done when:** every guard is green, the rehearsal artifacts exist, and Bastion, Bursar, Burn,
Bulwark and Braid gates are as green as before.

### 12.2 Brevet milestones

| # | Milestone | Done when |
| --- | --- | --- |
| M1 | Scaffold on the shared cores; SPA shell; compose, nginx, catalog (incl. worker and bolt-api `env.optional`), env hints; `NOT_ROUTE_SCANNED`; 0365 and 0366; dispatcher row stub | `/brevet/` serves; health 200; internal path 404 through nginx; every `BREVET_ENGINE_NAMES` entry non-404 from inside the worker; Railway gates |
| M2 | Data model and permission chain (0367-0371, Drizzle and stubs in the same commits) | `db:check` 0 drift; RLS coverage; probe 30/30/17/7/0 |
| M3 | Sources (watermarks, quiet period, maximum deferral), roles, profiles, setup steps 1-4, review phases, dispatcher row, internal expertise route, outbox and notifications | source-sync tests; GILLIGAN setup seeded |
| M4 | Signals, classify backlog, backfill, setup steps 5-6, gaps and the k rule, findability notes, Beacon search misses, "What Brevet looks at" | GILLIGAN gaps from the look-back; privacy scan |
| M5 | Lessons: drafting with source visibility, validation, refusal, review, approval preconditions, assign runs, proposal mirror, visibility types | drafting and injection gates; story 3 |
| M6 | Learning: player, lane runners, grading, retakes, reviews, completions, required training with the policy question and starter sources, Bastion due alignment, certificates, excuse proposals with four-eyes, Bastion probe | stories 1, 2, 6, 7, 9; grading gate |
| M7 | Freshness and ramp: inline notices, hold when checks drop below half, pause, materiality runs, combined deltas, recert, ramp, due sweep | story 4 |
| M8 | Capture with Beacon publish and activation, team trend, optional staggered waves, comparison engine, search arm | stories 5, 8 |
| M9 | MCP completion, parity, help, screenshots, marketing | story 10 |
| M10 | Launchpad merge unit, row last | story 11; `check:app-completeness` |

---

## 13. Reuse ledger

As round 1, with these changes: engine plumbing is `@bigbluebam/satellite-engine` (permits with
lanes, budgets, slice lock, outbox, prescan, Bin gate, pruning) plus `postSatelliteInternal`,
`registerSatelliteQueue`/`addSatelliteSchedule` and the table-driven dispatcher (M0b); trust proxy
from `@bigbluebam/service-health` (M0a); boot invariants from permissions and rls-connection; stop
grace from `packages/shared/src/stop-grace.ts`; publish to Beacon uses the existing upsert and
publish routes; Bastion policy listing and per-person acknowledgement due dates are read through
definer functions mirroring `attestedPeople`; org settings for the Beacon search-miss switch use the
existing org `PATCH` route. Permissions: 30 rows. Events: 12. Bolt templates: one.

---

## 14. Non-goals and v1.1

Non-goals as round 1. v1.1: voice capture; a priority-raised signal; Bam starter tasks and Book
buddy sessions in ramps; reading the learner record from Bevy (D2); semantic retrieval once
embeddings are real; live co-review; making `organization_id` required on internal LLM calls.

---

## 15. Decisions taken, open questions and risks

### 15.1 Decisions taken by the orchestrator (round 2)

- **D1 M0 timing.** M0 runs after the Bastion close-out has passed and released its gates, as
  Brevet's first build step, as M0a, M0b and M0c inside one rebuild window. Reason: it touches
  every satellite and must not compete with Bastion's final rebuilds; three revertible merges keep
  rollback simple.
- **D2 Learner profile.** Ship the minimal profile now; Bevy (runner-up, next in line) will own
  the record. Migration path when Bevy lands: (1) expand: `effectiveProfile()` reads Bevy's record
  first and Brevet's columns as fallback, and Bevy's `person.*` events mark profiles stale; (2)
  backfill: a one-off job copies any Brevet override Bevy lacks into Bevy for an admin to confirm,
  then sets `source = 'bevy'`; (3) contract, in a later release under rule
  `drop-column-separate-release`: drop `work_location`, `is_supervisor`, `started_on` from
  `brevet_learner_profiles`, keeping `targeting_opt_out` (Brevet's own consent). Reason: required
  training cannot wait, and the stand-in is small and read through one function.
- **D3 Legal templates and starter texts.** Each ships with `reviewed_on`, a source URL and the UI
  note "This is not legal advice. Review it with your lawyer or adviser."; the HUMAN_SETUP doc lists
  a licensing check on every starter text before promotion; the build loop does not wait on it.
- **D4 Staggered rollout off by default.** A 2-50 firm rarely has the cohort size for a meaningful
  comparison, and delaying lessons for half the team is a poor first impression; admins can turn
  it on.
- **D5 Leads never see who has a targeted lesson.** Kept; it is the core trust promise.
- **D6 Automation.** `auto_capture` separate and off; `auto_draft` on but gated behind setup step 6.
- **D7 Beacon search-miss write.** Accepted with the tightened definition, behind a Beacon org
  setting that defaults on (8.4).
- **Rate-limit trust proxy (#431).** A pre-existing suite-wide defect; fixed suite-wide as M0a item
  a8, not as a Brevet-only setting.

### 15.2 Open questions

1. **Excused people in the Bastion probe** count as not completed, pushing accepted risk into
   Bastion's exception process. Confirm with Bastion's owner before M6.
2. **Small-team floor for the demo.** The GILLIGAN seed lowers `k` to 3 (the minimum) so the radio
   gap is visible; real small firms may want the same. Leaving the default at 5 is the privacy-safe
   choice.
3. **Satellite URL defaults removed in M0b** change how a bare `docker run` of bolt-api behaves; any
   environment that relied on the defaults needs the variables set. The rehearsal checks compose and
   Railway; other deployments are unknown.
4. **Beacon search-miss setting default on** means Beacon logs per-person query text for 90 days even
   in orgs that never use Brevet's search signal. Decided (D7), recorded here as a privacy cost.

### 15.3 Risks

M0's suite-wide scope; lesson quality on thin corpora; LLM cost and grading latency on the real
provider (the Bastion build found the system provider's model retired); attribution approximations;
the paragraph index as a second copy of source text; automatic drafting at firms that leave step 6
undone (nothing is drafted from backfill until they act).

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
`notifications_source_app_check` widening (0185) the reviewer did not mention. A third platform fact
surfaced: the internal LLM request carries no org id, so provider scope is fixed at the proxy too.

**Design**
- [design] blocker - Required training cannot produce a lesson without a written policy: **accepted**; starter sources per lesson-delivered template, published to Beacon by the admin's session; "covered elsewhere" must name a source and is listed in Bastion evidence.
- [design] major - The loop waits on human clicks: **accepted**; `auto_draft`, engine drafts or requests a capture, approval auto-assigns with a hold option, Skill gaps is an exceptions view; automatic capture requests capped.
- [design] major - No first-run experience: **adapted**; setup wizard and empty states; the look-back excludes search misses, which have no history.
- [design] major - The notifications bell has no feed: **adapted**; notifications via the worker queue, title-free for targeted; adds the `source_app` CHECK widening; boundary corrected.
- [design] major - Lessons keep teaching changed text until approval: **accepted**; inline notices, check suppression, excluded anchors, pause.
- [design] major - Profiles entered by hand make mandates assign nobody: **accepted**; defaults, hints, `unresolved_count`, blocking banner.
- [design] major - "Did it help?" is dead at small n; decide 15.5: **adapted**; team trend, comparison only above floors, page hidden until a verdict exists.
- [design] major - Brevet and Bastion give two yearly chores: **accepted**; Bastion policy read, aligned due dates, linked acknowledgement row.
- [design] minor - Undefined flows and operator wording: **accepted**; reminders, retakes, on-time-while-in-review, spread first due dates, reviewer disclosure, renamed settings.

**Security**
- [security] blocker - Privacy keyed on reason leaks via recert, offers, audit and runs: **accepted**; keyed on the lesson, combined counts, extended tests.
- [security] blocker - "Acts for" undefined; self routes allow impersonation: **accepted**; subject is the caller, `SELF_ONLY`, friction session-only with no tool.
- [security] major - Completions can be forged: **adapted**; rubrics hidden, answers prescanned, grading basis rule; compliance-evidence acts become human-decider proposals; excused stay in the probe population.
- [security] major - Injection defense covers only paragraphs: **accepted**; every input class prescanned.
- [security] major - Brief private documents and a stale worked example: **accepted**.
- [security] major - Gaps below k and findability notes reveal people: **accepted**.
- [security] major - `training.digest` exposes targeted counts to Bolt: **accepted**; event removed.
- [security] major - Over-broad grants and unchecked provider id: **adapted**; `lesson.write` floored, provider validated, proxy fix; expert actions stay member grants behind the service rule.

**Stability**
- [stability] blocker - Engine budget contradicts the LLM deadline: **accepted**; async-start slices, run lease, shared budgets.
- [stability] major - Internal base URL and `/v1` disagree: **accepted**; one shared transport.
- [stability] major - Source sweep hashes everything and reacts to live editing: **accepted**; watermarks, quiet period.
- [stability] major - Signal key drops repeats and double-counts: **accepted**; event key, watermarks.
- [stability] major - No idempotency markers: **accepted**.
- [stability] major - No orphan recovery: **accepted**; `tick` re-drive.
- [stability] major - Interactive and batch share one permit; budget storage unspecified: **accepted**; two lanes, Postgres budget.
- [stability] major - Races between approval, regenerate and edits: **accepted**.
- [stability] minor - Retention, run uniqueness and scheduling offset: **accepted**.

**Best practices**
- [best-practices] blocker - M0 promotes only Bastion's copies: **accepted**; every copy enumerated.
- [best-practices] major - Fourth copy of the boot invariants: **accepted**.
- [best-practices] major - Two RLS mechanisms: **accepted**; rls-connection only.
- [best-practices] major - Guards move needs a factory and misses apps/api: **accepted**.
- [best-practices] major - Mutating routes gated by `is_read` actions: **accepted**.
- [best-practices] major - Sixth hand-written dispatch hook: **accepted**; table-driven dispatcher.
- [best-practices] major - Other-app declarations must ship with their migrations: **accepted**.
- [best-practices] minor - Missing guards; 4.6 reads the wrong source: **accepted**.

**Infrastructure**
- [infrastructure] major - Interactive LLM work waits for batch slots: **accepted**; two `service` values.
- [infrastructure] major - M0 forces an unplanned suite-wide rebuild: **adapted**; `satellite-engine` package, rehearsal, scheduler snapshot gate.
- [infrastructure] major - Pool sizing worsens the connection shortage: **accepted**.
- [infrastructure] major - Lost enqueues for grade, extraction and compile: **accepted**.
- [infrastructure] minor - Too many worker queues; offset cannot be one cron: **accepted**.
- [infrastructure] minor - mcp-server URL wiring: **accepted**.
- [infrastructure] minor - Stop grace hardcoded: **accepted**.
- [infrastructure] minor - Source sync re-hashes everything: **adapted**; merged with watermarks plus a nightly backstop.
- [infrastructure] minor - Search-miss threshold set on placeholder scores: **adapted**; defined by match sources.

### Round 2 (41 findings: 37 accepted, 4 adapted, 0 rejected)

Verification notes: every claim checked against the repo and holds: Beacon upsert inserts `Draft`
and defaults `Project` (`entry-upsert.service.ts:160`), publish is a separate route
(`beacon.routes.ts:309`); `attestedPeople` is per person and per version
(`policies.service.ts:159-169`); `bolt.automation.create` is a member default (0145:760); #424 is
merged (`bb39b3ae`); compose sets no Bursar URL on worker or bolt-api while code defaults exist
(`bolt-api/src/env.ts:32`, `bursar-shared.ts:11`); Bastion splits pools 4 and 6
(`bastion-api/src/db/index.ts:22-23`); the Beacon SPA sends count-only searches with `top_k: 0`
(`apps/beacon/src/hooks/use-search.ts`); `buildPropagatedVariables` reads only listed env
(`railway-orchestrator.mjs:234`); the stop-grace core is in `packages/shared/src/stop-grace.ts`;
Bursar's `LlmMalformedError` is the only addition to the shared error classes. Beacon has no
settings table, so the search-miss switch uses `organizations.settings` through the existing org
`PATCH` route (`org.routes.ts:72`).

**Stability**
- [stability] major - Grade, materiality, classification and capture-turn work has no run row or claim: **accepted**; new run kinds with scoped partial unique, deterministic runner jobIds, 3-minute grade wait cap (4.1, 7).
- [stability] major - Budget checked after the call: **accepted**; reserve as its own committed statement before the permit, never refunded (4.1, 7.3).
- [stability] major - No outbox for notifications, events and proposal closes: **accepted**; `brevet_outbox` (table 12, 27 tables now) and the outbox core promoted at M0a (4.1, 7, 12.1 a3).
- [stability] major - Source watermark and dirty flag can lose edits; endless edits never processed: **accepted**; watermark read at slice start, guarded dirty clear, 60-minute maximum deferral, test (2.8).
- [stability] major - One pool for routes and slices: **accepted**; route pool 4, engine client 6, arithmetic stated (9.1).
- [stability] major - Polling jobs hold worker slots; classification location unspecified: **accepted**; per-org lane runners, concurrency 8, separate backfill queue, `classify` on the batch lane, nothing on `brevet-sweep` polls (2.2, 7).
- [stability] minor - Chat questions above the cap are dropped: **accepted**; pending classification rows (2.2, 4.1).
- [stability] minor - Assignment fan-out has no home: **accepted**; `assign` runs in pages (7).

**Design**
- [design] blocker - Beacon upsert lands Draft/Project so starter sources and captures are ineligible: **accepted**; explicit Organization visibility, publish call, "Waiting for your policy to be published" state, `beacon.published` consumed, integration test (2.5, 2.7, 8.2, 11.2).
- [design] major - Bastion alignment cannot work as written: **adapted**; policy question at adoption, per-person due date `min(statutory, Bastion due)`, no spreading for linked mandates, statutory cadence never lengthened; recomputed by the due sweep through a definer read rather than on a Bastion event, since Bastion does not emit a per-person attest event Brevet consumes (2.7, 4.4).
- [design] major - The team trend is biased and degrades: **accepted**; frozen topic query, stored baseline, equal-window rates, test (2.6).
- [design] major - Lesson cards show the trend to every viewer: **accepted**; `effect.read`, below k only `gap.manage` (2.6, 5.1).
- [design] major - Auto-assignment ignores source visibility: **accepted**; Organization-only drafting, project-limited audiences, per-assignee preflight with a "can't see the source" list (2.3).
- [design] major - Suppressed checks can leave nothing gradable; window completions count as evidence: **accepted**; hold below half, extend due dates, mandate completions stored `outdated` (2.8).
- [design] major - Setup plus `auto_draft` acts on old friction unseen: **accepted**; setup step 6 "What we found", trailing 30-day gap window (2.1, 2.2, 6.2).
- [design] minor - Smaller gaps (split automation, work queue, expert not a signal person, grade notification, trend scope): **accepted**; all five (2.1, 2.4, 2.6, 6.1).

**Security**
- [security] major - Gaps below k leak through capture, drafting and `capture.requested`: **accepted**; one `gapAtOrAboveK` rule, label-only capture below k, hypothetical example only, event without label, CHECKs, tests (2.2, 2.3, 2.5, 8.1).
- [security] major - Impersonated `GET /me/training` exposes friction: **accepted**; IF rule on rows 1 and 4, test (3.2, 5.1).
- [security] major - Per-person required-training events reach any member through Bolt: **adapted**; Burn's shaping (no person ids, catalog test); the per-person Banter DM templates are dropped rather than made to resolve people, and per-person nudges are notifications only (8.1).
- [security] major - Project-scoped knowledge taught org-wide: **accepted** (merged with the design source-visibility finding) (2.3).
- [security] major - No four-eyes on compliance decisions: **accepted**; decider not subject or proposer above two humans, else owner with `sole_decider` recorded (2.9, 5.5).
- [security] minor - `POST /assignments` oracle: **accepted**; audience-only targeted assignment with identical aggregate response, no PATCH or cancel by id, same summary count, sibling set specified (3.1, 3.2).
- [security] minor - Non-expert edits labelled `expert_statement`: **accepted**; per-sentence authorship, expert-only uncited sentences, highlights, criteria must cite (2.3).
- [security] minor - Rubric access, grading carve-out, certificate ownership: **accepted**; rubric withheld from open assignees, prescan-to-person on every mandate, uploader = caller, certificate uniqueness, provider check keeps `organization_id IS NULL`, opt-out out of people routes (2.10, 4.1, 5.1).

**Best practices**
- [best-practices] major - "No default host" breaks Bursar on compose: **accepted**; satellite URLs added to compose for worker and bolt-api, defaults deleted in the same merge, rehearsal requires 2xx with nothing thrown (12.1 b1).
- [best-practices] major - Transport copies incomplete; guard too broad: **accepted**; extra copies listed and migrated, guard scoped with an allowlist (12.1 b1).
- [best-practices] major - Dispatcher row cannot express the hooks: **accepted**; row with `consumes`, `admits`, `buildBody`, predicates in shared (8.2, 12.1 b3).
- [best-practices] major - Sweep signature does not unify the helpers or fit Brevet: **accepted**; `registerSatelliteQueue` plus `addSatelliteSchedule`, full-argument snapshot (7, 12.1 b2).
- [best-practices] major - M0 too large; item 12 is product scope: **accepted**; M0a, M0b, M0c (decision D1), item 12 moved to M1, merged precondition dropped (12.1).
- [best-practices] major - GET routes gated by write actions: **accepted**; `capture.read`, `review.read`, `feedback.read`, `required.read_source`; experts row uses `gap.read`; inverse route test; counts 30/17/7 (5).
- [best-practices] minor - LLM error classes already shared: **accepted**; removed from M0, `LlmMalformedError` moves to shared (12.1).
- [best-practices] minor - Wrong boot-invariant names and injected db: **accepted** (12.1 a7).
- [best-practices] minor - Root `check:*` gates missing: **accepted** (11.5).

**Infrastructure**
- [infrastructure] major - Write pool of 5 too small: **accepted** (merged with stability pools) (9.1).
- [infrastructure] major - Sweep core cannot express the queue; recovery can stall: **accepted** (merged with best-practices b2); `brevet-control` separate from `brevet-sweep` (7).
- [infrastructure] major - Polling jobs starve other orgs: **accepted** (merged with stability polling); starvation test (7, 11.2).
- [infrastructure] major - Search-miss definition logs count queries and keystrokes: **adapted**; tightened definition, dedupe, pruning, one milestone; gated by a Beacon org setting defaulting on per decision D7 instead of Brevet's switch (8.4).
- [infrastructure] major - Railway never propagates the URL to worker and bolt-api: **accepted**; `env.optional` entries, worker skips Brevet queues while unset (7, 9.4).
- [infrastructure] major - Rehearsal skips the services M0 changes; no rollback: **accepted**; bursar, burn, bulwark and bond added with `BBB_RLS_ENFORCE=1`, rollback by revert (12.1).
- [infrastructure] major - Rate limit keys on nginx's address: **adapted**; fixed suite-wide as M0a a8 (#431) per the orchestrator, Brevet gets `BREVET_TRUST_PROXY_HOPS` from it (9.1, 12.1).
- [infrastructure] minor - Stop-grace core already shared; watermark clock skew: **accepted**; wrapper only, `seen_watermark` with overlap (2.8, 7.2).
