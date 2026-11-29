# Brevet - App Design Specification

> **Spec status:** Converged after 3 adversarial rounds (2026-11-29); round-3 fixes not re-reviewed,
> so M0 and each milestone review must re-check them. Post-convergence edit (2026-11-29, issues #442
> and #443): the document is self-contained, and the row-lease helper is M0a item a9.
>
> **Review record:** round 1: 43 findings (35 accepted, 8 adapted); round 2: 41 findings (37
> accepted, 4 adapted); round 3: 31 findings (26 accepted, 5 adapted); 0 rejected in any round.
> This document is the build input for Brevet. Where it disagrees with the session submission,
> this document wins. Where it disagrees with the monorepo, the monorepo wins and section 15
> records the discrepancy. Every review finding has a disposition line in section 16.

**Session:** 2026_11_28_20_06
**Winner:** Seat B's learning-and-enablement submission ("Boost", 26 points; runner-up Bevy at 25),
which already absorbed Seat A's friction targeting (Brevet), Seat C's expert capture interview
(Beeline), Seat D's mandate catalog and scenario grading (Bloom), and Seat F's paragraph-pinned
"red build" invalidation and outcome-based ramp (Bootcamp).
**Final name:** **Brevet** (app id `brevet`, a certificate of competence). "Boost" collides with live
ranking vocabulary (`apps/banter-api/src/services/feed-read.service.ts` relevance tier, Beacon's
authority boost, Helpdesk's same-requester boost), so "boost" is never a Brevet table, column, tool,
route, event, or UI term.
**API:** `brevet-api`, internal `:4025` | **SPA:** `/brevet/`, dev `:3025` | **Realtime:** none in v1 (5.3)

> **Counting rule.** Permissions are counted from the generated manifest
> (`docs/permissions-action-manifest.json`, built from `HAND_AUTHORED` in
> `scripts/generate-permission-manifest.mjs`) against the live probe in 4.6; the 5.5 table is the
> authoring input and must match it. Tables are enumerated by the RLS loop over `brevet_`. MCP tools
> are counted from the registered file at M10. Seed figures have one source (10.3). **Migration
> numbers are symbolic (`<tip+n>`) and resolved at each milestone's start** (4.5).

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

1. **Required training with legal clocks.** Several US states require periodic harassment
   prevention training (New York annually for every employer; California every two years at five
   or more employees). SOC 2 and ISO 27001 expect yearly security awareness training. This is the
   urgent, budgeted wedge (reservation (d)). It turns Bastion's `hr.training` control from a manual
   upload into native evidence (8.4) and works on day one with no written policy, because each
   lesson-delivered mandate ships a starter source the admin publishes and edits (2.7).
2. **New-hire ramp.** "Shadow someone for two weeks" plus an out-of-date wiki.
3. **Repeated mistakes.** The same ticket reopened, the same review bounced, the same chat question
   every month.

LMS products (TalentLMS, Trainual, 360Learning) sit empty because nobody writes courses and measure
completion, not behavior; compliance-course vendors (KnowBe4, EasyLlama) sell generic content and
resend whole courses on every change. Brevet needs no author, pins lessons to paragraphs, and shows
the outcome it was aimed at.

### 1.3 Answering the voters' reservations

| Reservation | Design answer | Where |
| --- | --- | --- |
| (a) Lesson quality is the whole product | Refuses to write what sources do not cover; every sentence cites a pinned paragraph checked by a quote check and an entailment check; the named expert approves in a session; learners flag errors; changed sources warn inline at once; corpus gates in CI | 2.3, 2.4, 2.8, 11.3 |
| (b) Thin corpus at a 5-person firm | Editable starter sources for mandates; capture interviews published to Beacon; "Nobody has written this down"; 90-day look-back | 2.5, 2.7, 6.2 |
| (c) Near-commodity course surface | Small player; value is zero authoring, freshness, targeting, honest outcomes | 1.6, 14 |
| (d) Lower urgency than HR core | Lead with required-training clocks, setup, Bastion evidence | 1.2, 6.2, 8.4 |

### 1.4 Honest limits

- The suite sees only work done in the suite; Gmail-only support gets little gap detection.
- At 7 people (GILLIGAN) no comparison verdict is possible; gap lessons show the team trend when at
  least k people are involved, labeled "not a test" (2.6).
- Where a statute fixes a duration or format (California's two-hour supervisor course), Brevet runs
  the clock and records an external certificate that a second person accepts. Every template shows
  `reviewed_on`, a source URL and "This is not legal advice. Review it with your lawyer or adviser."
- Beacon's semantic search is a stub (`apps/beacon-api/src/services/embedding.service.ts` returns
  zero vectors; full text is `ILIKE` on title and summary, `search.service.ts:545`); Brevet does its
  own paragraph retrieval with an LLM re-rank.
- Search misses have no history and are logged only once an admin turns that signal on (D7, revised).
- **Beacon's lifecycle moves sources under Brevet** (`apps/worker/src/jobs/beacon-expiry-sweep.job.ts`):
  Active entries become `PendingReview` at `expires_at` (default 90 days from the upsert,
  `entry-upsert.service.ts` `resolveDefaultExpiryDays`), `PendingReview` becomes `Archived` after a
  grace period, and Drafts older than 60 days are deleted (30-day notice). The sweep emits no Bolt
  event. Brevet treats `PendingReview` as still eligible and handles the rest explicitly (2.3, 2.7).

### 1.5 Category boundary

| App | Object | Brevet's relationship |
| --- | --- | --- |
| **Beacon** | Knowledge articles | Source of truth Brevet cites; Brevet never edits content; captures and starter sources are created and published by a person's own session. Beacon gains a search-miss table and an org setting (off by default) (8.4). |
| **Brief** | Documents | Non-private documents in opted-in folders. Read only. |
| **Bastion** | Acknowledgement, `hr.training` | Brevet records competence, never acknowledgement; it links a mandate to the Bastion policy it teaches (Organization or Public only) and lets a current acknowledgement shorten a renewal, never the first due date (2.7). Bastion reads Brevet completions through a new probe (8.4). |
| **Helpdesk, Bam, Banter** | Tickets, tasks, chat | Read-only signal sources. |
| **Bolt** | Automation | Events with no person ids, no actor, no friction; one optional channel template. |
| **Platform notifications** | `notifications`, worker queue | Per-person nudges through Brevet's outbox. |
| **Bevy** (next in line) | Employment record | Minimal pre-filled learner profile now; migration path in D2. |
| **Blank** | Public forms | Not reused for checks (13). |

**Boundary:** Brevet writes zero rows in other apps' tables except `agent_proposals` and
`entity_links` inserts and per-person `notifications` rows written by the worker's notification job
from Brevet's outbox. Proposal closing goes through the api route. Beacon writes, and the one org
setting write (D7), happen under a person's own session through existing routes.

### 1.6 Cadence

Daily bell notifications and "My training"; nightly signal collection; source changes processed
after a quiet period; weekly outcomes; episodic ramps, recertification and renewal seasons.

---

## 2. AI-native design

Five AI mechanisms, each with a deterministic core. **The LLM never decides who is assigned, never
grades without a quoted basis, never computes an outcome number, never marks anyone complete, and
never publishes anything a human has not approved.** Every LLM call goes through `callInternalLlm`
(`@bigbluebam/shared/internal-llm-client`) to the api's `POST /internal/llm/chat`, in the order
**permit, then budget reservation, then call** (7.3), and every untrusted input passes the shared
injection prescan (2.10).

### 2.1 The loop, and who drives it

```
signals (nightly) -> clusters -> gaps (trailing 30 days from detection)
   -> covered? yes -> draft (cited, pinned) -> expert approves -> assign run
               no  -> capture request -> Beacon (published) -> draft
   -> learners take it (session) -> completions (append-only)
   -> source changes -> inline warning -> delta -> recertify affected people
   -> outcomes: team trend (>= k people) for gap lessons; comparison only above the floors
```

**Automation settings (D6)** apply to the built-in engine **and to AI agents** alike:

- `auto_draft` (default **on**), UI "Brevet or AI agents may write lessons without checking with
  you": the engine drafts covered gaps. For gaps found by the setup look-back, nothing happens until
  the admin decides that gap in setup step 6 or later on Skill gaps (per gap, 6.2). With it off, an
  agent's draft request is allowed only for a gap an admin has confirmed; otherwise it becomes a
  proposal for an admin.
- `auto_capture` (default **off**), UI "Brevet or AI agents may ask experts for interviews without
  checking with you": with it off, an agent's capture request becomes a proposal an admin decides in
  Brevet; with it on, engine and agent requests share the limit of one open automatic request per
  expert per 7 days.

Automatic actions are budget-bounded and recorded with `created_by_kind` (`system` for the Brevet
System user `...0000b6`, `agent` for agents). Approval queues an `assign` run unless the expert ticks
"Hold, don't assign yet". With `auto_draft` off, Skill gaps is a work queue; with it on, an
exceptions view.

### 2.2 Friction signals and gap detection

**Signal kinds.** One signal per source **event**, attributed to one person, collected by hardened
definer functions (4.4), each with an exposure denominator.

| Kind | Source event (`source_event_id`) | Attributed to | Exposure |
| --- | --- | --- | --- |
| `ticket_reopened` | a `ticket.reopened` row in `ticket_activity_log` (`apps/helpdesk-api/src/lib/ticket-activity.ts:32`) for a ticket resolved in the previous 14 days; event id = activity row id | the agent whose `ticket.status_changed` to resolved (or `ticket.closed`) preceded it | topic tickets they resolved |
| `task_bounced` | a `task.moved` row in Bam `activity_log` (`apps/api/src/services/task.service.ts:1256`) from the confirmed review phase to an earlier phase | assignee at the time of the move (else current, recorded as approximate) | topic tasks they moved into review |
| `question_asked` | a classified thread-root `banter_messages` row in a `type = 'public'` channel | the author | active weeks |
| `search_missed` | a `beacon_search_misses` row (8.4), only while the org has it on | the searcher | active weeks |

Unique `(organization_id, kind, source_event_id)`; `user_id` is data. Watermarked per org and kind
(`brevet_signal_watermarks`): read `[watermark - 1 day, now)`, `ON CONFLICT DO NOTHING`, advance on
slice completion.

**Question classification without loss.** Prefilter survivors are stored pending (`classified_at
NULL`); a `classify` run on the batch lane classifies oldest first across nights within budget (20
messages per call, closed schema); `false` rows are deleted; only classified rows count; backlog in
the progress line. With "Don't send chat and search text to AI" on, the prefilter match decides.

Not collected: DMs, private channels, bodies beyond public thread roots, time entries, presence.

**Review phase** per project, pre-filled by name, confirmed in setup.

**Clustering:** lexical Jaccard (0.34) on `to_tsvector('english', ...)` lexemes, seeded by
yesterday's clusters. The LLM supplies a label and topic query, validated (label words in lexemes or
stopwords, no member display name, <= 60 characters; query lexemes in at least half the signals);
else the top three lexemes. The topic query freezes when a lesson is first assigned.

**A gap** is a cluster with `>= min_gap_signals` (default 4, CHECK `>= 2`) signals from `>=
min_gap_people` (default 2, CHECK `>= 2`) people in the trailing 30 days from detection.

**The k rule, one function.** `gapAtOrAboveK(gap)` and its SQL twin `brevet_gap_at_or_above_k(gap_id)`
return `people_count >= k`. **Every gap-derived surface calls it** (3.1): the gap map, examples, the
expert choice display, the capture screen, the worked example, findability notes, the team trend,
**lesson titles for gap lessons** (lesson list, lesson detail, lesson content, `GET /search`, the
`search_everything` arm), `gap.*`, `capture.*`, `lesson.*` and `effect.*` events, notifications, and
`GET /runs`.

**Findability notes** (a search-miss cluster that Brevet's own retrieval covers) go to the article's
owner with the article and matched lexemes, never raw queries, only when `>= k` distinct people
searched.

### 2.3 Lesson writing

**Eligible sources.** Beacon entries with status **Active or PendingReview** and visibility
Organization or Project; Brief documents with visibility `organization` or `project` in opted-in
folders. A source is dropped only when it becomes `Archived` or `Retired`, is deleted, tightens to
private, or leaves an opted-in folder; its lessons then go to Needs update. When a cited Beacon entry
enters `PendingReview`, the lesson's expert and the mandate's adopter get a notification ("Beacon
asks someone to re-check '<title>' by <date>, or it will be archived"), because archiving would
take the lesson's source away.

**Audience and source visibility.** Gap, required and ramp lessons draft from **Organization-visible**
sources only; a Project source only when the whole audience is that project's members, and then the
audience is limited to it. Every assignment path preflights each person on every cited source
(`preflightMany`) and skips and counts failures ("2 people can't see the source this lesson teaches
from [Fix]"); reads re-check per reader.

**Paragraphs** (`brevet_source_paragraphs`): markdown blocks with `anchor` = SHA-256 of normalized
text, `heading_path`, `ordinal`, text, `tsvector`.

**Retrieval:** `websearch_to_tsquery`, top 40, filtered by `can_access` for the expert, LLM re-rank
(ids and scores only). **Coverage** = share of example cases with a relevant top-8 paragraph at
confidence >= 0.6. **Refusal** below `min_coverage` (0.5): `needs_knowledge`.

**Writing:** one call per section; `summary`, `key_points`, `worked_example` (reference plus template
plus hypothetical; only the hypothetical below k), `checks` (2-4, rubric, model answer); every
sentence and criterion cites `[{paragraph_id, quote}]`.

**Validation:** quote check, entailment check, rewrite once above 30% dropped then
`drafting_failed`; prescanned inputs.

**Worked example per reader** via `preflightMany` at read time; case text never stored in versions.

**Pins** record paragraph, anchor, SHA-256 of the taught text, source version.

**Authorship:** each sentence and criterion records its author; only the named expert in a session
may save an uncited sentence; others' edits need valid quotes; non-expert edits are highlighted;
criteria always cite a pin.

### 2.4 Expert approval

**Choosing the expert.** Brevet asks `expertise_for_topic` for candidates who can see every cited
source and picks the top one who is **not one of the gap's signal people**; fallbacks (Beacon owner
of the most-cited entry, then an admin) apply the same exclusion. If no one else qualifies, it
picks the top signal person and records "chose a signal person: no one else could" (without naming
who was skipped). **No ranked or filtered expert list is ever returned**: `GET /gaps/:id/expert`
returns only the chosen expert, only to `gap.manage` holders and that expert (a list would let anyone
compare it with the public `expertise_for_topic` tool, `apps/mcp-server/src/tools/expertise-tools.ts:62`,
and see who was excluded). Admin reassignment uses the ordinary people picker.

The review screen shows sentences beside quoted paragraphs; the expert edits, regenerates, rejects,
pauses or approves.

**Approval is a vouching act** (auth-core vouching guards, human, auth method recorded).
**Preconditions** in one transaction under `pg_advisory_xact_lock(hashtext('brevet:lesson:' ||
lesson_id))`: every pin's `text_sha256` matches (else 409 `SOURCE_CHANGED`); no live compile or
regenerate run for the version (else 409 `DRAFT_IN_PROGRESS`); mandate elements covered. The commit
writes the status, upserts an `assign` run (7), and outbox rows. A mirror in `agent_proposals`
(`owning_app = 'brevet'`, `require_human_decider = true`) shows it in the platform queue; deciding it
elsewhere returns 409 `DECIDE_IN_APP`.

**Stalls:** notification at request, reminder at 3 days, admin at 7 days with "Ask someone else".

### 2.5 Expert capture interview

Requested by an admin, by an agent (a proposal when `auto_capture` is off, 2.1), or by the engine
when `auto_capture` is on. The expert gets a notification (gap label only at or above k).

1. At or above k: label and up to five example cases as references with subjects passing
   `can_access` for the expert; customer ticket bodies are never fed to the interviewer. Below k:
   the label only.
2. One question at a time (12 turns max), each a `capture_turn` run on the live lane (picked before
   grades, 7); the SPA polls.
3. Answers in the expert's own words (session).
4. A `capture_extract` run proposes statements quoting the transcript; flagged turns excluded; the
   expert approves, edits or drops each.
5. **Publish:** the SPA, in the expert's session, calls `POST /beacon/api/v1/entries/upsert` with
   `visibility: 'Organization'` (the upsert defaults to `Project` and always inserts `Draft`,
   `entry-upsert.service.ts:160`), then `POST /beacon/api/v1/beacons/:id/publish`
   (`beacon.routes.ts:309`), then tells Brevet the entry id. Brevet tracks the entry (status
   `waiting_publish` until Active) and drafts when it sees it Active. If the expert does not publish,
   the source shows "Beacon removes unpublished drafts after 60 days; publish by <date>" and the
   expert is notified at day 30. If the draft is deleted, the capture's statements remain a
   `brevet.capture` source and the expert sees "Your draft was removed [Recreate it]".

Voice is v1.1.

### 2.6 Outcomes

**Decision (former 15.5):** gap lessons show the team trend; the comparison verdict appears only
above its floors; "Did it help?" is hidden until any lesson has one.

**Team trend.** Counted by the gap's frozen topic query against primary-kind signal lexemes across
the org (not cluster membership). **Rate per 4 weeks**, "before" over the 8 weeks before first
assignment and **stored at first assignment** in `brevet_lessons.trend_baseline` (with the people
count and the **collection conditions**: which signal sources were on, the search-miss setting, the
targeting opt-out count); "lately" over the latest 8 weeks. Shown only when **each window has at
least k distinct people** (through `brevet_gap_at_or_above_k`'s k and the differencing guard, 3.2)
and at least 3 events; otherwise "Too few people on this topic to show a trend". If today's
collection conditions differ from the stored ones: "What Brevet looks at changed since the lesson,
so the trend can't be compared." Readers: `effect.read` holders, and for a gap below k only
`gap.manage` holders. Unit tests: resolving or re-clustering the gap leaves the trend unchanged; a
window with k-1 people shows the "too few" text; a changed source switch shows the "changed" text.

**Comparison test (above the floors).** Staggered rollout **off by default (D4)**; when on for an
audience of at least 16, hash split into wave A (now) and wave B (6 weeks later). Otherwise
treated = completed in the 2-week washout, comparison = not completed by the end of post. Windows
pre `[A-8w, A)`, washout `[A, A+2w)`, post `[A+2w, A+10w)`; pooled rates per 10 exposure units;
`DiD = (r(T,post) - r(T,pre)) - (r(C,post) - r(C,pre))`; person-level bootstrap (2,000, seeded by run
id, 90%). **Floors** (`effectVerdict()`): treated and comparison each >= 8 and >= k; every
group-period exposure >= 20; >= 10 events. Below: no comparison card, and treated-only counts are
never shown. **Verdicts:** Helped; Got worse (to the expert); No meaningful effect (inside
`(-m, +m)`, `m` = 20% of `r(T,pre)`; queues rewrite or retire); No clear effect yet. Cautions shown.

### 2.7 Required training and role ramp

**Catalog** (`apps/brevet-api/src/library/mandates.ts`): key, title, jurisdiction, applicability,
size threshold, **statutory cadence `C`**, **first-due period `F`** (for example 30 days for a new
hire), **first-due minimum `Fmin`** (default 14 days), delivery (`lesson` or `external`), required
elements, `source_url`, `reviewed_on`, and for `lesson` delivery a starter source from
government-published model material. v1: security awareness, data-protection awareness, harassment
prevention for US-CA, US-NY, US-IL, US-CT, US-DE, US-ME (CA, CT `external`). Legal note on every
template and starter text; HUMAN_SETUP lists a licensing check per starter text before promotion
(D3).

**Adoption** asks:

1. **"Which policy does this teach?"** from `brevet_bastion_policies_v1` (active Bastion policies with
   their Beacon entry's `visibility` and `status`). Entries not shared with everyone (anything but
   Organization or Public, Bastion's `SHARED_VISIBILITIES`, `apps/bastion-api/src/services/policies.service.ts:68-73`)
   show "Only some people can open this article" and cannot be chosen ("Ask the owner to share it
   with everyone"). Every sync re-checks; if a chosen article tightens, the mandate enters
   `source_not_shared` ("This policy is no longer shared with everyone") and new assignments wait.
2. If none: **"Publish the starter policy"**: the admin's session creates the Beacon entry
   (`visibility: 'Organization'`) as a Draft titled for example "Our harassment prevention policy
   (from the New York model, edit me)". The mandate is `waiting_policy` and shows **"Waiting for
   your policy to be published in Beacon. Beacon removes unpublished drafts after 60 days; publish by
   <date>. [Open it]"**; the admin is notified at day 30; if the draft is deleted the mandate shows
   "Your draft was removed [Recreate it]". Drafting starts when the entry is Active.

**Audience** via `effectiveProfile()`; `unresolved_count` and a blocking banner for people Brevet
cannot place.

**Coverage** of required elements; "covered elsewhere" names a source and is listed in Bastion
evidence as a manual override.

**Due dates: one function, `mandateDueAt()`**, unit-tested. Inputs: `A` = when this assignment was
created (entry to the audience, or renewal); `L` = the person's last accepted completion of this
mandate (null if none); `B` = the person's Bastion acknowledgement due date for the linked policy,
**only when they hold a current acknowledgement** (current `beacon_version` within `cadence_days`,
mirroring `attestedPeople`, `policies.service.ts:159-169`), else null; `H` = whether the lesson is
held for update (2.8); `G` = `recert_grace_days`.

```
statutoryDue = L ? L + C : A + F
due          = statutoryDue
if (L && B)  due = min(statutoryDue, max(B, A + Fmin))   // a current acknowledgement may pull a renewal earlier, never below A + Fmin
lateRisk     = H && (due + G > statutoryDue)             // computed before the cap; shown: "This will be late unless the update is approved by <statutoryDue>"
if (H)       due = min(due + G, statutoryDue)            // the hold extension never passes the legal date
```

Consequences, each a unit test: a new hire (`L` null) is due at `A + F` whatever Bastion says; a
Beacon version change makes `B` null (no current acknowledgement), so the training due date does not
move (the person sees Bastion's re-acknowledgement row; any refresher's due date comes from its own
delta assignment); a Bastion cadence longer than `C` never lengthens the due date; a Bastion due date
earlier than `A + Fmin` yields `A + Fmin`; a hold near the legal date caps at `statutoryDue` and sets
`lateRisk`. The due sweep recomputes `due_at` hourly; it changes only open assignments, through a
conditional update that records `due_recomputed_at`.

**Spreading** first due dates applies only to mandates with no linked policy and never beyond `A +
F`. **Renewal** reassigns 14 days before `statutoryDue`.

**Role ramp:** ordered published lessons per role; ramp outcome per role, k-floored.

### 2.8 Delta recertification

**Detecting change.** Events only set `dirty_at` (and `first_dirty_at` when null). `source-sync`
selects sources that are dirty or whose source watermark (Beacon `GREATEST(updated_at,
yjs_last_saved_at)`, Brief `updated_at`) exceeds `seen_watermark` minus 2 minutes; **when it selects a
source by watermark and `first_dirty_at` is null, it sets `first_dirty_at = now()`** (co-editing
saves emit no event, `yjs-persistence.service.ts:16-25`). Process after 10 minutes without a save, or
once `now() - first_dirty_at > 60 minutes`. After processing: `seen_watermark` = the watermark read at
slice start; `dirty_at` cleared only `WHERE dirty_at <= <slice start>`; `first_dirty_at` set to the
surviving `dirty_at` (or null). The nightly full-hash backstop ignores the quiet period. Sources whose
Beacon status changed (via `brevet_beacon_entry_state_v1`, since the expiry sweep emits no event) are
re-evaluated by the same pass.

**Re-anchoring.** A changed source is re-split and its paragraphs matched to the previous set: same
anchor = unchanged (even if moved); otherwise the best candidate by trigram similarity >= 0.6 =
`edited`; no candidate = `removed`. Each affected pin's `state` is updated.

**Materiality.** Deterministic first: a change touching only whitespace, punctuation, case or
markdown emphasis is `immaterial`; a change to a number, date, amount, negation (`not`, `never`, `no
longer`) or modal (`must`, `must not`, `should`, `may`, `always`) is `material`. Otherwise a
`materiality` run on the batch lane asks the LLM, with both texts (prescanned) and the lesson
sentences citing the pin, "Would someone who learned the old text now act wrongly?", output
`material | not_material | unsure`; `unsure` goes to the expert. A removed pin is always
`material`.

**At once:** Needs update, inline new text, affected checks suppressed; **if fewer than half of the
checks remain gradable, new attempts are held** and open due dates move by `mandateDueAt()` with `H`
(capped at the legal date). Completions with an excluded anchor store it; for mandate lessons they are
stored `outdated` until the refresher, and the probe counts them as not completed.

**The delta** supersedes any open delta for the same parent; after approval an `assign` run assigns
it to people pinned to old anchors or with them excluded.

**Override:** "does not matter": two-step for agents on non-mandate lessons; on mandate lessons a
human-decider proposal decided at `POST /source-changes/:proposal_id/decide` with the four-eyes rule.

### 2.9 What agents may do, and guardrails

| Action | Autonomous | Needs a human |
| --- | --- | --- |
| Read gaps at or above k, lessons, required status, outcomes | yes | |
| Read gaps below k | `gap.manage`, no examples | |
| Read my own training | subject = caller; human's own key; service accounts `SELF_ONLY` | |
| Read anyone's friction | **never** | |
| Confirm a gap, run detection | yes | |
| Draft or regenerate | yes when `auto_draft` is on or the gap is admin-confirmed; else a proposal | |
| Request a capture | yes when `auto_capture` is on (shared 7-day limit); else a proposal | |
| Dismiss a gap; retire a non-mandate lesson; "does not matter" on non-mandate | two-step | |
| Assign published lessons (targeted by audience only); change non-targeted due dates | yes, 200 per org per day | |
| Excuse from required training; retire a mandate; "does not matter" on mandate; accept a certificate | proposes only | decided in Brevet, session, four-eyes |
| Adopt a mandate | two-step | |
| Approve, answer a capture, take a check, upload a certificate, grade | **never** | the person, session |

**Four-eyes rule (one function, `fourEyesDecider()`, route-tested).** Eligible deciders = active
humans in the org who hold the decision's permission and are neither the **subject** (the excused
person, the certificate's owner, the attempt's author) nor the **effective proposer** (the caller,
or for a service account its `users.created_by`, `apps/api/src/db/schema/users.ts:34`). If at least
one eligible decider exists, only they may decide. If none exists, the org owner may decide alone and
`sole_decider = true` is recorded in the audit row and in the Bastion probe's cited refs; a one-admin
firm is therefore never stuck. Applies to excuses (row 51), mandate retirement (59), mandate source
changes (40b), certificate acceptance (9b) and review decisions (44).

**Guardrails:** agent policies via `registerTool`; `asker_user_id` narrows only, never a subject;
every citation passes `can_access`; no rubric, model answer or friction through MCP.

### 2.10 Untrusted input

All LLM input classes (paragraphs, customer ticket text, chat roots, search queries, transcript
turns, learner answers, materiality texts) are wrapped as data and prescanned (base lexicon plus a
grading extension); hits counted on the run, flagged inputs excluded from labeling, writing and
extraction; a `met` criterion needs a quoted basis that is a substring of the answer and does not
overlap a hit; on every mandate lesson an answer with a hit or a low-confidence grade goes to a
person.

**Rubrics and model answers** go only to the expert and `required.manage` holders, never to anyone
with an open assignment on the lesson. **Rubric views are recorded per `(user_id, lesson_id)` at read
time** (`brevet_rubric_views`); an attempt by someone who viewed the lesson's rubric goes to a person,
whenever the view happened. Never through MCP.

---

## 3. Privacy: friction without surveillance

### 3.1 The rule is keyed on the lesson, and on k

**Targeted lesson:** `kind = 'gap'`, or a delta whose root parent is a gap lesson
(`root_lesson_kind`). Every assignment, attempt, completion, audit, run, outbox row, event and
notification about it is targeted. One SQL predicate (`brevet_is_targeted`) and one TypeScript filter
(`engine/aggregates.ts`).

| Data | Learner | Role lead | Admin | Expert | Agent |
| --- | --- | --- | --- | --- | --- |
| Own friction | session, not impersonated | no | no | no | no |
| Gaps at or above k | yes | yes | yes | yes | yes |
| Gaps below k | no | no | `gap.manage`: label and counts | no | `gap.manage` |
| Gap lesson title, below k | if in its audience | no | `gap.manage` | yes | as caller |
| Gap examples | n/a | >= k people and >= k distinct actors; accessible records only; never labeled | same | same; capture below k: label only | same |
| Chosen expert of a gap | n/a | no | `gap.manage` | self | `gap.manage` |
| Targeted lessons per person | own | one combined k-floored count | same | no | own |
| Required and role training per person | own | led roles | yes | no | per permissions |
| Answers and scores | own | no | no | "Learner A" | never |
| Team trend | per 2.6 | per 2.6 | per 2.6 | per 2.6 | per 2.6 |

**Audience padding** below k friction people; offered and targeted rows only counted together.
**Targeted assignment is by audience only**, with an identical aggregate response; no PATCH or cancel
by id on targeted assignments except by the system; summary uses the same combined count.

### 3.2 Server-side enforcement

- **Self routes.** Every `/me` route acts on `request.user.id` only; with an API key it must be the
  person's own human `bbam_` key, and a service account gets 403 `SELF_ONLY`; `asker_user_id` never
  changes the subject. `GET /me/friction` requires a session and refuses impersonation. `GET
  /me/training/:id` refuses impersonation. `GET /me/training` and `GET /me/certifications` under
  impersonation omit `why` and filter out targeted rows, and the read is audited.
- The route and service scan fails on friction reads outside `services/me.service.ts` and engines, on
  person-level projections of assignments, completions, attempts, audit, outbox or run rows without
  the targeted filter, and on any gap-derived surface (2.2 list) without `gapAtOrAboveK`.
- k-floor in SQL (`k >= 3`, default 5; below 5 the setting shows "Small numbers can point at
  individuals", D-k in 15.1); differencing guard with the sibling set: the same cell under each other
  value of each filter dimension (role, gap, lesson, month) and the unfiltered total; suppressed when
  it or its difference from any sibling is under k.
- No person ranking or leaderboard.
- Targeted audit rows carry the lesson as subject; `subject_user_id` readable only by that person.
- **`GET /runs` and `GET /runs/:id`** apply `brevet_is_targeted`: `grade`, `capture_*` and `assign`
  runs for targeted lessons appear only as k-floored totals with `scope` and `error` stripped.
- **Events:** no person id in any payload (catalog test, empty allowlist), **no `actorId`** on any
  `brevet` publish (published as actor type `system`; outbox `bolt_event` rows have no actor column;
  an outbox-drain unit test asserts `actorId` is undefined), and no count, flag or title derived from
  targeted lessons below k.
- Not in `v_activity_unified`.

### 3.3 Transparency and control

"What Brevet looks at" (every member): signals, on or off, retention, who sees what, the AI
provider's name, and whether Beacon search logging is on. Per-source switches, "Don't send chat and
search text to AI", the learner's own opt-out (session only; not in people routes).

### 3.4 Retention

Signals 180 days (trend baseline stored on the lesson); `beacon_search_misses` 90 days; answers while
current plus 1 year; transcripts 30 days after decision; inbox 14 days; runs and delivered outbox rows
30 days; rubric views while the lesson exists; all pruned through `pruneInBatches`.

---

## 4. Data model and migrations

All tables are prefixed `brevet_`, carry `organization_id uuid NOT NULL REFERENCES organizations(id)
ON DELETE CASCADE`, are covered by the generated RLS loop, declare every FK in Drizzle with matching
`onDelete`, and stub other apps' columns with exact nullability (`pnpm db:check`, #160, #359).

### 4.1 Tables

Default `id uuid PRIMARY KEY DEFAULT gen_random_uuid()` unless a composite key is stated; mutable
tables have `created_at` and `updated_at timestamptz NOT NULL DEFAULT now()`; enumerations are `text`
with a CHECK, pinned to the shared Zod enums in `packages/shared/src/schemas/brevet.ts` by a test.
User references on append-only tables are plain uuids with no FK (a `SET NULL` would be an UPDATE of a
protected column).

**Core (`<tip+3>_brevet_core.sql`)**

1. **`brevet_org_settings`** (PK `organization_id`): `setup_completed_at timestamptz NULL`,
   `default_work_location varchar(6) NULL`, `k_floor int NOT NULL DEFAULT 5 CHECK (k_floor >= 3)`,
   `signals jsonb NOT NULL` (ticket and task on by default; chat and search off; turning search on
   also writes Beacon's org setting, D7), `ai_on_chat_text boolean NOT NULL DEFAULT true`,
   `auto_draft boolean NOT NULL DEFAULT true`, `auto_capture boolean NOT NULL DEFAULT false`,
   `min_gap_signals int NOT NULL DEFAULT 4 CHECK (min_gap_signals >= 2)`, `min_gap_people int NOT
   NULL DEFAULT 2 CHECK (min_gap_people >= 2)`, `min_coverage numeric(3,2) NOT NULL DEFAULT 0.50`,
   `stagger_default boolean NOT NULL DEFAULT false`, `stagger_min_audience int NOT NULL DEFAULT 16`,
   `meaningful_change numeric(3,2) NOT NULL DEFAULT 0.20`, `recert_grace_days int NOT NULL DEFAULT
   14`, `llm_provider_id uuid NULL` (validated, 5.1 rows 70-71), `ai_use text NOT NULL DEFAULT
   'normal' CHECK (ai_use IN ('normal', 'low'))`, `collect_minute_offset int NOT NULL` (0-59, set at
   row creation), `brief_folder_ids uuid[] NOT NULL DEFAULT '{}'`.
2. **`brevet_roles`**: `name varchar(80) NOT NULL`, `description text`, `ramp_lesson_ids uuid[] NOT
   NULL DEFAULT '{}'` (ordered), `archived_at timestamptz NULL`. Unique `(organization_id,
   lower(name))` where `archived_at IS NULL`. UI word: "Role".
3. **`brevet_role_members`** (PK `(role_id, user_id)`): `organization_id`, `role_id` FK
   `brevet_roles` cascade, `user_id` FK `users` cascade, `added_by uuid`, `added_at`. Index
   `(organization_id, user_id)`.
4. **`brevet_role_leads`** (PK `(role_id, user_id)`): same shape as table 3. A lead sees the role's
   required-training status and aggregates (3.1).
5. **`brevet_learner_profiles`** (PK `(organization_id, user_id)`): `work_location varchar(6) NULL`
   (NULL means the org default), `is_supervisor boolean NULL` (NULL means not set; suggested from role
   leads), `started_on date NULL` (NULL means `organization_memberships.joined_at`,
   `apps/api/src/db/schema/organization-memberships.ts:20`), `targeting_opt_out boolean NOT NULL
   DEFAULT false` (writable only by the person through `/me`), `source text NOT NULL DEFAULT 'brevet'
   CHECK (source IN ('brevet', 'bevy'))` (D2), `updated_by uuid`. Read only through
   `effectiveProfile()`.
6. **`brevet_review_phases`** (PK `(organization_id, project_id)`): `phase_id uuid NOT NULL`,
   `confirmed_by uuid`, `confirmed_at`. FKs to `projects` and `phases` cascade.
7. **`brevet_runs`**: `kind` CHECK in (`source_sync`, `signal_collect`, `classify`, `gap_detect`,
   `compile`, `regenerate`, `materiality`, `grade`, `capture_turn`, `capture_extract`, `assign`,
   `effect`, `backfill`); `lane` CHECK in (`live`, `batch`, `none`); `priority int NOT NULL` (capture
   turns 0, grades 1, others 2); `scope jsonb NOT NULL DEFAULT '{}'` (attempt, pin, lesson version,
   section or capture id); `status` CHECK in (`queued`, `running`, `succeeded`, `partial`, `failed`);
   the claim columns managed by the shared row lease (12.1 a9): `claim_token uuid NULL`,
   `heartbeat_at timestamptz NULL`; `slice_token uuid NULL` (the per-slice write fence);
   `resume_count int NOT NULL DEFAULT 0`, `generation int NOT NULL DEFAULT 0`, `charged_calls int NOT
   NULL DEFAULT 0` (7.3), `params jsonb`, `progress jsonb` (counts only), `error text`, `llm_calls int
   NOT NULL DEFAULT 0`, `started_at`, `finished_at`. Partial unique `(organization_id, kind, scope)`
   WHERE `status IN ('queued', 'running')`. Index `(organization_id, lane, status, priority,
   created_at)`. No person ids anywhere in the row (3.2).
8. **`brevet_audit_log`**: `actor_id uuid`, `actor_kind text`, `impersonator_id uuid NULL`,
   `auth_method text NULL`, `action text NOT NULL`, `subject_type text`, `subject_id uuid`,
   `subject_user_id uuid NULL` (readable only by that person for targeted rows, 3.2), `details jsonb`,
   `created_at`. Append-only: a trigger rejects UPDATE and TRUNCATE (DELETE stays for the org
   cascade), Bastion's `0274_bastion_core.sql` pattern.
9. **`brevet_inbox`**: `source text`, `event text`, `idempotency_key text NOT NULL`, `payload
   jsonb`, `received_at`, `processed_at NULL`, `attempts int NOT NULL DEFAULT 0`. Unique
   `(organization_id, idempotency_key)`. Fed by the bolt-api dispatcher row (8.2).
10. **`brevet_signal_watermarks`** (PK `(organization_id, kind)`): `collected_until timestamptz NOT
    NULL`, `updated_at`.
11. **`brevet_llm_usage`** (PK `(organization_id, day, lane)`): `used int NOT NULL DEFAULT 0`, `cap
    int NOT NULL`. Created by `INSERT ... ON CONFLICT DO NOTHING` and charged after the permit (7.3);
    never refunded.
12. **`brevet_outbox`**: `kind` CHECK in (`notification`, `bolt_event`, `proposal_close`),
    `ordering_key text NOT NULL` (per kind and entity, 7.5), `payload jsonb NOT NULL`,
    `idempotency_key text NOT NULL`, `status` CHECK in (`pending`, `delivered`, `dead`), `attempts
    int NOT NULL DEFAULT 0`, `next_attempt_at`, `last_error text`, `created_at timestamptz NOT NULL
    DEFAULT clock_timestamp()` (rows written in one transaction keep their order), `delivered_at`.
    No actor column. Unique `(organization_id, idempotency_key)`.
13. **`brevet_lane_runners`** (PK `(organization_id, lane)`): `generation int NOT NULL DEFAULT 0`,
    and the shared row-lease columns `claim_token uuid NULL`, `heartbeat_at timestamptz NULL`;
    `released_at timestamptz NULL`. The runner lease (7.1).

Also in the core migration: the **Brevet System** service-account user
`00000000-0000-0000-0000-0000000000b6` (`system-brevet@bigbluebam.internal`, sentinel org
`00000000-0000-0000-0000-000000000002`, `password_hash '!'`, `kind 'service'`), after b1-b5 in
`0274_bastion_core.sql`'s sequence, so engine-created proposals have a valid `actor_id`.

**Content (`<tip+4>_brevet_content.sql`)**

14. **`brevet_sources`**: `source_type` CHECK in (`beacon.entry`, `brief.document`,
    `brevet.capture`, `brevet.starter`), `source_id uuid NOT NULL`, `title varchar(512)`,
    `visibility text`, `beacon_status text NULL`, `project_id uuid NULL`, `folder_id uuid NULL`,
    `last_version int NULL`, `last_text_sha256 char(64)`, `dirty_at timestamptz NULL`,
    `first_dirty_at timestamptz NULL`, `seen_watermark timestamptz NULL`, `draft_created_at
    timestamptz NULL` (for the 60-day notice), `status` CHECK in (`active`, `waiting_publish`,
    `review_due` (Beacon PendingReview), `gone`, `ineligible`, `draft_removed`). Unique
    `(organization_id, source_type, source_id)`.
15. **`brevet_source_paragraphs`**: `source_ref uuid NOT NULL` FK `brevet_sources` cascade, `anchor
    char(64) NOT NULL`, `ordinal int NOT NULL`, `heading_path text`, `body text NOT NULL`, `tsv
    tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading_path, '') || ' ' || body))
    STORED`, `first_seen_at`, `last_seen_at`, `removed_at NULL`. Indexes: GIN on `tsv`;
    `(source_ref, anchor)`; trigram GIN on `body` (`pg_trgm` is installed for Helpdesk similarity).
16. **`brevet_lessons`**: `kind` CHECK in (`gap`, `required`, `ramp`, `delta`, `manual`),
    `root_lesson_kind text NOT NULL` (own kind, or the root parent's kind for a delta), `gap_id uuid
    NULL`, `mandate_id uuid NULL`, `parent_lesson_id uuid NULL`, `title varchar(200) NOT NULL`,
    `status` CHECK in (`drafting`, `drafting_failed`, `awaiting_approval`, `published`,
    `needs_update`, `paused`, `retired`), `current_version_id uuid NULL`, `expert_user_id uuid NULL`,
    `expert_choice_note text NULL` (for example "chose a signal person: no one else could"),
    `audience_project_id uuid NULL` (2.3), `stagger boolean NOT NULL DEFAULT false`,
    `hold_assignment boolean NOT NULL DEFAULT false`, `held_for_update boolean NOT NULL DEFAULT false`,
    `trend_baseline jsonb NULL` (before-rate, people count and collection conditions, stored at first
    assignment, 2.6), `approval_requested_at`, `approval_reminded_at`, `approval_escalated_at`,
    `created_by uuid`, `created_by_kind text`, `retired_reason text`. Index `(organization_id,
    status)`.
17. **`brevet_lesson_versions`**: `lesson_id` FK, `version int NOT NULL`, `content jsonb NOT NULL`
    (sections, each with `content_rev int`; sentences with citations and `author_user_id`,
    `author_kind`), `checks jsonb` (questions, rubric criteria with citations and authors, model
    answers), `required_elements jsonb NULL`, `validation jsonb` (dropped and partial sentences),
    `coverage numeric(3,2)`, `prompt_version text`, `provider_id uuid NULL`, `status` CHECK in
    (`draft`, `awaiting_approval`, `approved`, `rejected`, `superseded`), `approved_by uuid`,
    `approved_at`, `approved_auth_method text`, `content_sha256 char(64)` (set at approval). Unique
    `(lesson_id, version)`. Immutable once approved (trigger; only `status -> superseded` allowed). A
    compile slice writes a section only `WHERE content_rev = <rev at slice start>`.
18. **`brevet_pins`**: `lesson_version_id` FK cascade, `paragraph_id` FK `brevet_source_paragraphs`
    SET NULL, `source_ref` FK, `anchor char(64)`, `text_sha256 char(64)`, `source_version_at_pin int
    NULL`, `state` CHECK in (`current`, `moved`, `edited`, `removed`), `materiality` CHECK in
    (`immaterial`, `material`, `not_material_by_expert`, `unsure`) NULL, `changed_at`, `judged_by`,
    `judged_at`, `change jsonb NULL` (old and new excerpts). Index `(source_ref, state)`.
19. **`brevet_captures`**: `gap_id`, `expert_user_id uuid NOT NULL`, `requested_by uuid`,
    `requested_by_kind text`, `status` CHECK in (`requested`, `in_progress`, `submitted`, `approved`,
    `declined`, `expired`), `transcript jsonb` (turns, each with a prescan flag), `statements jsonb`
    (each with a transcript quote and the expert's decision), `beacon_entry_id uuid NULL`,
    `expires_at` (14 days), `purge_after NULL`.
20. **`brevet_feedback`**: `lesson_version_id`, `user_id`, `kind` CHECK in (`wrong`, `unclear`,
    `outdated`, `other`), `sentence_ref text NULL`, `note text` (max 1000), `may_contact boolean NOT
    NULL DEFAULT false`, `status` CHECK in (`open`, `accepted`, `dismissed`), `handled_by uuid`.
    Readable by the lesson's expert and `lesson.write` holders; the reader's name only when
    `may_contact`.
21. **`brevet_rubric_views`** (PK `(organization_id, user_id, lesson_id)`): `first_viewed_at
    timestamptz NOT NULL`. Written at rubric read time (2.10).

**Friction and learning (`<tip+5>_brevet_learning.sql`)**

22. **`brevet_friction_signals`**: `user_id uuid NOT NULL`, `kind` CHECK (2.2), `source_type text`,
    `source_id uuid`, `source_event_id text NOT NULL`, `occurred_at`, `excerpt varchar(300)`,
    `lexemes tsvector`, `prescan_hit boolean NOT NULL DEFAULT false`, `classified_at timestamptz NULL`
    (pending questions), `exposure_ref jsonb NULL`, `gap_id uuid NULL`, `collected_at`. **Unique
    `(organization_id, kind, source_event_id)`.** Indexes `(organization_id, gap_id)`,
    `(organization_id, user_id, occurred_at)`, `(organization_id, kind, classified_at)`.
23. **`brevet_gaps`**: `label varchar(60)`, `plain_summary text`, `topic_query text`,
    `topic_query_frozen_at NULL`, `status` CHECK in (`detected`, `confirmed`, `needs_knowledge`,
    `covered`, `dismissed`, `resolved`), `decision` CHECK in (`undecided`, `write_lessons`,
    `not_training`) DEFAULT `undecided`, `from_backfill boolean NOT NULL DEFAULT false` (cleared when
    the gap gains a signal detected after setup), `primary_kind text`, `kind_counts jsonb`,
    `signal_count int`, `people_count int`, `first_seen_at`, `last_seen_at`, `role_ids uuid[]`,
    `cluster_lexemes text[]`, `confirmed_by`, `dismissed_by`, `dismissed_reason`, `findability jsonb
    NULL`.
24. **`brevet_mandates`**: `template_key text NOT NULL`, `template_version int NOT NULL`, `title`,
    `audience jsonb` (`{role_ids, locations, supervisors_only, new_hires_within_days}`),
    `cadence_days int NOT NULL` (statutory `C`), `first_due_days int NOT NULL` (`F`),
    `first_due_min_days int NOT NULL DEFAULT 14` (`Fmin`), `delivery` CHECK in (`lesson`,
    `external`), `lesson_id uuid NULL`, `bastion_tag text NULL` (`security_awareness` for the probe),
    `bastion_policy_id uuid NULL`, `status` CHECK in (`draft`, `waiting_policy`,
    `source_not_shared`, `active`, `retired`), `confirmed_by`, `confirmed_at`.
25. **`brevet_waves`**: `lesson_id`, `wave` CHECK in (`all`, `a`, `b`), `planned_for timestamptz`,
    `assigned_at timestamptz NULL` (NULL until claimed; wave B is claimed by a conditional UPDATE),
    `audience_size int`, `design` CHECK in (`staggered`, `everyone_now`).
26. **`brevet_assignments`**: `user_id uuid NOT NULL`, `lesson_id`, `lesson_version_id`, `reason`
    CHECK in (`gap`, `gap_offer`, `required`, `ramp`, `recert`, `manual`), `reason_ref uuid NULL`,
    `wave_id uuid NULL`, `due_at timestamptz NULL`, `due_recomputed_at NULL`, `late_risk boolean NOT
    NULL DEFAULT false`, `status` CHECK in (`assigned`, `in_progress`, `completed`, `excused`,
    `cancelled`), `excused_reason text`, `excuse_proposal_id uuid NULL`, `assigned_by uuid`,
    `assigned_by_kind text`, `completed_at`, `created_notified_at`, `due_soon_notified_at`,
    `overdue_notified_at`. Partial unique `(organization_id, user_id, lesson_id)` WHERE `status IN
    ('assigned', 'in_progress')`. Index `(organization_id, status, due_at)`.
27. **`brevet_attempts`**: `assignment_id`, `user_id`, `lesson_version_id`, `attempt_no int`,
    `started_at`, `submitted_at NULL`, `answers jsonb` (learner-only), `excluded_anchors char(64)[]`,
    `grade jsonb` (per criterion: met or not, quoted basis), `outcome` CHECK in (`passed`, `not_yet`,
    `needs_review`) NULL, `review_reason` CHECK in (`waited`, `prescan`, `low_confidence`,
    `rubric_viewed`, `requested`, `second_not_yet`) NULL, `graded_by_kind` CHECK in (`model`,
    `human`) NULL, `reviewer_id uuid NULL`, `decided_by_person boolean NOT NULL DEFAULT false`,
    `answers_purge_after`. Grading writes are guarded (7.2).
28. **`brevet_completions`**: `user_id uuid NOT NULL`, `lesson_id`, `lesson_version_id`,
    `assignment_id` **UNIQUE**, `mandate_id NULL`, `method` CHECK in (`checks_passed`,
    `human_review`, `external_certificate`), `certificate_bin_asset_id NULL`,
    `certificate_bin_version_id NULL`, `certificate_sha256 char(64) NULL`, `uploaded_by uuid NULL`
    (CHECK `uploaded_by = user_id` when a certificate is present), `certificate_decision` CHECK in
    (`pending_review`, `accepted`, `rejected`) NULL, `certificate_decided_by uuid NULL`,
    `sole_decider boolean NOT NULL DEFAULT false`, `auth_method text NOT NULL`, `completed_at`,
    `submitted_before_due boolean`, `valid_until NULL`, `pin_anchors char(64)[]`, `excluded_anchors
    char(64)[]`, `status` CHECK in (`pending_review`, `current`, `outdated`, `expired`,
    `superseded`), `status_changed_at`, `expired_notified_at NULL`. Unique `(organization_id,
    mandate_id, certificate_sha256)` where a certificate is present. Certificate completions start
    `pending_review`; only `accepted` ones become `current`. Append-only for content: a trigger allows
    only `pending_review -> current | superseded`, `current -> outdated | expired | superseded`,
    `outdated -> current`, and setting `expired_notified_at` once. Index `(organization_id,
    mandate_id, user_id, completed_at DESC)` for the Bastion probe.
29. **`brevet_effect_runs`**: `lesson_id`, `wave_id NULL`, `computed_at`, `design text`, `windows
    jsonb`, `treated_n int NULL`, `comparison_n int NULL`, `cells jsonb NULL` (cells for a group
    under k stored as NULL, never computed), `estimate numeric NULL`, `ci_low numeric NULL`,
    `ci_high numeric NULL`, `verdict` CHECK in (`helped`, `worse`, `no_meaningful_effect`,
    `no_clear_effect_yet`, `below_floor`), `team_trend jsonb` (rates, people counts, or the withheld
    reason), `cautions text[]`, `method_version int NOT NULL`.

#### 4.1.1 Enumerated table list

29 Brevet tables, enumerated by the RLS loop over `brevet\_%` and asserted by
`apps/brevet-api/test/db/rls-coverage.test.ts`. One Beacon-owned table, `beacon_search_misses`,
declared in `apps/beacon-api/src/db/schema/beacon-search-misses.ts` in the same commit as its
migration.

### 4.2 Reused platform tables

| Table | Use | How |
| --- | --- | --- |
| `users` (incl. `created_by`), `organizations` (incl. `settings.beacon.log_search_misses`), `organization_memberships`, `projects`, `phases` | identity, defaults, four-eyes | read; stubs |
| `beacon_entries`, `brief_documents`, `bastion_policies`, `bastion_policy_attestations` | sources, status, policy link | definer functions only |
| signal tables | signals | definer functions only |
| `agent_proposals`, `entity_links` | mirrors, provenance | insert; close via api |
| `notifications` | nudges | worker job from the outbox; `source_app` CHECK widened |
| `llm_providers` | provider | validated on save and per call |

### 4.3 RLS posture

Generated policies with `NULLIF(current_setting('app.current_org_id', true), '')::uuid`; routes on
the route pool via `requestRlsBinding`; engine work via `reserveOrgConnection` /
`releaseOrgConnection` per statement or short transaction on the engine pool; explicit org predicates;
shared `assertRlsBound`; `brevet_orgs_with_work()` for cross-org listing.

### 4.4 Definer functions (`<tip+6>_brevet_functions.sql`)

Hardened (definer, `STABLE`, fixed search path, PUBLIC revoked, guarded `bam_app` grant, org guard,
params bound as text), PL/pgSQL.

| Function | Returns |
| --- | --- |
| `brevet_orgs_with_work()`, `brevet_is_targeted(lesson_id)`, `brevet_gap_at_or_above_k(gap_id)` | as named |
| `brevet_source_changes_v1(org, since)` | eligible sources whose watermark (Beacon `GREATEST(updated_at, yjs_last_saved_at)`, Brief `updated_at`) moved since `since`: id, type, visibility, folder, version, watermark; no text |
| `brevet_source_hashes_v1(org, ids)` | `sha256(text)` for the given ids (nightly backstop and quiet-period check) |
| `brevet_source_text_v1(org, source_type, ids)` | text of eligible sources only: Beacon entries with status Active or PendingReview and visibility Organization or Project; Brief documents with visibility `organization` or `project` in opted-in folders |
| `brevet_beacon_entry_state_v1(org, ids)` | per entry: `status`, `visibility`, `created_at`, `expires_at`, and `missing` when deleted |
| `brevet_collect_reopens_v1(org, since, until, cursor)` | `ticket.reopened` events with event id, ticket id, subject, a 500-character description excerpt and the attributed resolver |
| `brevet_collect_bounces_v1(org, since, until, cursor)` | `task.moved` events out of the confirmed review phase with event id, task id, title and the assignee at the time of the move |
| `brevet_collect_questions_v1(org, since, until, cursor)` | public-channel thread roots passing the lexical prefilter, not bot, not system, not deleted |
| `brevet_exposure_v1(org, user_ids, kind, topic_query, since, until)` | per-person exposure counts for the effect test and the trend |
| `brevet_bastion_policies_v1(org)` | active policies with id, title, Beacon entry, its `visibility` and `status`, `cadence_days` |
| `brevet_bastion_ack_due_v1(org, policy_id, user_ids)` | per person: acknowledgement due date when a current acknowledgement exists, else null |

`brevet_collect_search_misses_v1` ships with `beacon_search_misses`.

### 4.5 Migration plan (symbolic numbers)

At the post-convergence edit (2026-11-29) the tip on `suite-brainstorm` is
`0366_bulwark_extraction_claim.sql`: `fix/review-batch-51` (`13d8932a`) has merged
`0365_bulwark_radar_sweep_lease.sql` and `0366_bulwark_extraction_claim.sql`, which is why no number
is ever fixed in this spec. Every file below is named `<tip+n>`; at each milestone start
the builder resolves `tip` from `ls infra/postgres/migrations/*.sql | tail -1` **after checking local
branches and other worktrees** (`git branch -a`, `git worktree list`) for pending numbers. Prose
elsewhere refers to migrations by name, never by number.

| Symbolic | Name | Contents | Milestone |
| --- | --- | --- | --- |
| `<tip+1>` | the Bolt-source migration | `ALTER TYPE bolt_trigger_source ADD VALUE IF NOT EXISTS 'brevet';` | M1 |
| `<tip+2>` | the notifications CHECK migration | guarded drop and re-add of `notifications_source_app_check` (0185 list plus `brevet`) | M1 |
| `<tip+3>`-`<tip+7>` | core, content, learning, functions, RLS | tables 1-29, triggers, Brevet System user, 4.4, RLS loop | M2 |
| observed | permission delta | generator output | M2 |
| observed + 1 | Brevet group defaults | after the delta applies | M2 |
| `<tip+n>` | the search-miss migration | table, RLS, index, collector function; Drizzle in the same commit | M4 |
| `<tip+n>` | the Bastion probe migration | `bastion_probe_training_completed_v1` | M6 |

Headers, `IF NOT EXISTS`, `DROP ... IF EXISTS` before triggers and policies, guarded `DO $$` for the
CHECK swap. `pnpm lint:migrations`, `pnpm db:check` and `check:permission-catalog` per milestone.

#### 4.5.1 The permission procedure

`brevet-api` in `NOT_ROUTE_SCANNED` and the prefixes fixture at M1; `HAND_AUTHORED` at M2; generate,
codegen, delta (observe), check, migrate, author defaults at observed + 1, migrate.

### 4.6 The probe is the gate

Live probe vs generated manifest. Target: owner = admin = 30, member = 17, viewer = 7, guest = 0.

---

## 5. API surface, MCP tools, permissions

Base `/brevet/api/v1/...`; cursor pagination; platform error envelope; 202 for long work; 409
`STALE`; shared Zod bodies. Route tests: no mutating route uses an `is_read` action; every GET uses an
`is_read` action (allowlist empty).

### 5.1 REST endpoints

"S" = session, not impersonated, human. "Self" = subject is the caller; API keys must be the human's
own (`SELF_ONLY`). "NI" = refuses impersonation. "IF" = omits `why` and targeted rows under
impersonation. "4E" = four-eyes (2.9). "K" = gap-derived titles and fields follow `gapAtOrAboveK`.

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
| 9 | `POST /me/certificates` (starts `pending_review`) | `training.take` | self, S | skip: auth: session required, vouching act |
| 9b | `POST /certificates/:completion_id/decide` | `required.manage` | S, 4E | skip: auth: session required, decides compliance evidence |
| 10 | `GET /lessons/:id/content` | `lesson.read` + source visibility, K | | `brevet_get_lesson_content` |
| 11 | `POST /lessons/:id/feedback` | `lesson.feedback` | | `brevet_flag_lesson` |
| 12 | `GET /gaps` | `gap.read` (below k: `gap.manage`) | | `brevet_gaps` |
| 13 | `GET /gaps/:id` | same | | `brevet_get_gap` |
| 14 | `POST /gaps/:id/confirm` | `gap.manage` | | `brevet_confirm_gap` |
| 15 | `POST /gaps/:id/dismiss` | `gap.manage` | | `brevet_dismiss_gap` (two-step) |
| 16 | `POST /gaps/detect` | `gap.manage` | | `brevet_detect_gaps_now` |
| 17 | `GET /gaps/:id/expert` (the chosen expert only) | `gap.manage`, or the expert | | `brevet_get_gap_expert` |
| 18 | `POST /gaps/:id/lesson` (202; agents per 2.1) | `lesson.write` | | `brevet_draft_lesson` |
| 19 | `POST /gaps/:id/capture` (agents per 2.1) | `lesson.write` | | `brevet_request_capture` |
| 19b | `POST /automation-requests/:proposal_id/decide` (agent draft or capture proposals) | `lesson.write` | S | skip: auth: session required, an admin's choice to override an automation setting |
| 20 | `GET /captures` | `capture.read` + invited or `lesson.write` | | `brevet_list_captures` |
| 21 | `GET /captures/:id` | same | | `brevet_get_capture` |
| 22 | `POST /captures/:id/turns` (202) | `capture.answer` + invited | S | skip: auth: session required, the expert's own words |
| 23 | `POST /captures/:id/submit` (202) | same | S | skip: auth: session required, the expert's own words |
| 24 | `POST /captures/:id/statements` | same | S | skip: auth: session required, the expert vouches |
| 25 | `POST /captures/:id/decline` | `capture.answer` + invited | | `brevet_decline_capture` |
| 26 | `GET /captures/:id/markdown` | `capture.read` + invited | | `brevet_capture_markdown` |
| 27 | `POST /captures/:id/beacon-link` | `capture.answer` + invited | | `brevet_link_capture_to_beacon` |
| 28 | `GET /lessons` | `lesson.read`, K | | `brevet_list_lessons` |
| 29 | `POST /lessons` (202) | `lesson.write` | | `brevet_create_lesson` |
| 30 | `GET /lessons/:id` | `lesson.read` + source visibility, K | | `brevet_get_lesson` |
| 31 | `GET /lessons/:id/versions` | `lesson.read`, K | | `brevet_list_lesson_versions` |
| 32 | `GET /lessons/:id/versions/:v` (rubrics per 2.10, view recorded) | `lesson.read` + source visibility, K | | `brevet_get_lesson_version` (never rubrics) |
| 33 | `PATCH /lessons/:id/versions/:v` | `lesson.write`, or named expert with `lesson.approve` | uncited: expert, S | `brevet_edit_lesson_draft` (quoted edits only) |
| 34 | `POST /lessons/:id/versions/:v/regenerate` (202) | same | | `brevet_regenerate_section` |
| 35 | `POST /lessons/:id/versions/:v/approve` | `lesson.approve` + named expert or `required.manage` | S | skip: auth: session required, vouching act |
| 36 | `POST /lessons/:id/versions/:v/reject` | same | | `brevet_reject_lesson_draft` |
| 37 | `PATCH /lessons/:id` | `lesson.write` (pause also the expert) | | `brevet_update_lesson` |
| 38 | `POST /lessons/:id/retire` | `lesson.retire` | | `brevet_retire_lesson` (two-step) |
| 39 | `GET /lessons/:id/pins` | `lesson.read`, K | | `brevet_lesson_pins` |
| 40 | `POST /lessons/:id/pins/:pin_id/judge` | `lesson.approve` + expert | mandate "does not matter": proposal | `brevet_judge_source_change` |
| 40b | `POST /source-changes/:proposal_id/decide` | `required.manage` | S, 4E | skip: auth: session required, decides compliance evidence |
| 41 | `GET /lessons/:id/feedback` | `feedback.read` + expert or `lesson.write` | | `brevet_lesson_feedback` |
| 42 | `PATCH /feedback/:id` | `lesson.write` or expert with `lesson.approve` | | `brevet_handle_feedback` |
| 43 | `GET /reviews` (excludes the caller's own attempts) | `review.read` + expert | | `brevet_list_reviews` |
| 44 | `POST /reviews/:attempt_id/decide` (refuses the attempt's author; routes to another reviewer) | `review.grade` + expert | S, 4E | skip: auth: session required, vouching act |
| 45 | `GET /assignments` | `assignment.read` + lead, or `assignment.write` | | `brevet_list_assignments` |
| 46 | `GET /assignments/summary` | `assignment.read` | | `brevet_status` |
| 47 | `POST /assignments` | `assignment.write` | | `brevet_assign` |
| 48 | `PATCH /assignments/:id` (not targeted) | `assignment.write` | | `brevet_update_assignment` |
| 49 | `POST /assignments/:id/cancel` (not targeted) | `assignment.write` | | `brevet_cancel_assignment` |
| 50 | `POST /assignments/:id/excuse` | `assignment.excuse` | required: proposal | `brevet_excuse_assignment` |
| 51 | `POST /excuses/:proposal_id/decide` | `assignment.excuse` | S, 4E | skip: auth: session required, decides compliance evidence |
| 52 | `GET /required/catalog` | `required.read` | | `brevet_required_catalog` |
| 53 | `GET /required` | `required.read` | | `brevet_list_required` |
| 54 | `POST /required` (policy question; non-shared entries refused) | `required.manage` | | `brevet_adopt_required` (two-step) |
| 55 | `GET /required/:id/starter-source` | `required.read_source` | | `brevet_required_starter_source` |
| 56 | `POST /required/:id/beacon-link` | `required.manage` | | `brevet_link_required_to_beacon` |
| 57 | `PATCH /required/:id` | `required.manage` | | `brevet_update_required` |
| 58 | `POST /required/:id/retire` (proposal) | `required.manage` | | `brevet_retire_required` |
| 59 | `POST /required/retirements/:proposal_id/decide` | `required.manage` | S, 4E | skip: auth: session required, decides compliance evidence |
| 60 | `GET /required/:id/status` | `required.read` (per person for led roles or `assignment.write`) | | `brevet_required_status` |
| 61 | `GET /required/report.csv` | `report.export` | | skip: multipart/binary, CSV download (same data as `brevet_required_status`) |
| 62 | `GET /lessons/:id/outcome` | `effect.read` (below k: `gap.manage`) | | `brevet_effect` |
| 63 | `GET /effects` | `effect.read`, K | | `brevet_list_effects` |
| 64 | `POST /lessons/:id/outcome/recompute` | `effect.run` | | `brevet_recompute_effect` |
| 65-66 | roles, members, leads, ramp | `role.read` / `role.manage` | | `brevet_list_roles`, `brevet_upsert_role`, `brevet_set_role_members`, `brevet_set_role_leads`, `brevet_set_role_ramp` |
| 67-68 | `GET /people`, `PATCH /people/:user_id` (no opt-out field) | `people.read` / `people.manage` | | `brevet_list_people`, `brevet_update_person` |
| 69 | review phases | `settings.read` / `settings.write` | | `brevet_list_review_phases`, `brevet_set_review_phase` |
| 70-71 | `GET`, `PATCH /settings` (provider check as `apps/bastion-api/src/services/settings.service.ts:150-152`; k below 5 returns a warning field) | `settings.read` / `settings.write` | | `brevet_get_settings`, `brevet_update_settings` |
| 72 | setup: `GET /setup`, `POST /setup/complete`, `POST /setup/backfill`, `GET /setup/found`, `POST /setup/found/:gap_id` | `settings.read` / `settings.write` | | `brevet_get_setup_status`, `brevet_complete_setup`, `brevet_backfill`, `brevet_setup_found`, `brevet_decide_found_gap` |
| 73 | `GET /what-we-look-at` | `training.read` | | `brevet_what_we_look_at` |
| 74 | `GET /runs`, `GET /runs/:id` (targeted runs as k-floored totals, 3.2) | `audit.read` | | `brevet_list_runs`, `brevet_get_run` |
| 75 | `GET /audit` | `audit.read` | | `brevet_audit_log` |
| 76 | `GET /search` | `lesson.read`, K | | skip: resolver-done-internally, consumed by search_everything |
| 77 | `POST /v1/internal/events` | internal | | skip: internal service-to-service, Bolt dispatch inbox |
| 78 | `POST /v1/internal/engines/:engine` | internal | | skip: internal service-to-service, worker engine trigger |
| 79 | health | none | | skip: health |

The search-miss switch is not a Brevet route: setup step 4 calls the api's existing `PATCH /org`
(`apps/api/src/routes/org.routes.ts:72`) from the admin's session (D7, revised), and Brevet writes an
audit row recording the change.

In `docs/reference/mcp-endpoint-mapping.md` each skip uses CLAUDE.md's marker form (self-check `0`).
Agents can do everything a human can under the same permissions (Bastion #196); the parity test
(`apps/mcp-server/test/brevet-parity.test.ts`) enforces it. Internal routes 404 at nginx
(`nginx-with-site.conf:171`) and call `internalRequestVerdict`. `BREVET_ENGINE_NAMES` is shared by
the route and the worker.

### 5.2 Response sketches

`GET /me/training` rows carry `kind`, `due_at`, `late_risk`, `source_changed`,
`bastion_acknowledgement`, and `why` (session only). `GET /lessons/:id/outcome` returns `team_trend`
(`before_per_4_weeks`, `lately_per_4_weeks`, `note`, or a `withheld` reason: `too_few_people`,
`too_little_activity`, `conditions_changed`) and `comparison` (null below the floors).

### 5.3 Realtime: none in v1

Async runs polled by the SPA (2 s turns and grades, 5 s drafts).

### 5.4 MCP tools

Built in `apps/mcp-server/src/tools-pending/brevet.ts` alongside each route, registered at M10;
client `apps/mcp-server/src/clients/brevet-client.ts`. Flagship: `brevet_gaps`, `brevet_assign`,
`brevet_status`, `brevet_effect`. Two-step via `confirmTokenStore`. No tool returns friction, rubrics,
model answers, expert rankings, or per-person targeted rows for anyone but the caller.

### 5.5 Permissions (authoring input for HAND_AUTHORED)

30 actions, 15 of them `is_read`, 13 floored, 7 granted to viewers (the table below).
**Grants:** owner and admin 30; member 17; viewer 7; guest 0. Expert-scoped actions
(`lesson.approve`, `review.read`, `review.grade`, `capture.read`, `capture.answer`, `feedback.read`)
are member grants behind service-layer expert checks (route-tested). Four-eyes per 2.9. Enforcement:
`assertPermissionsEnforcement(..., { appLabel: 'Brevet' })` (M0a).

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

The table is authoritative.

---

## 6. Frontend, first run and help

`apps/brevet/` on the shared stack, structured from `apps/bastion/src/`, dev port 3025; shell
identical to every satellite (shared sidebar and footer, Launchpad, org switcher, notifications bell,
Help Center, user menu, theme tokens, Bureau client, system error reporter, permissions provider,
impersonation banner, shared session loader and reconnecting notice, shared test setup, dark controls
and sanitizer).

### 6.1 Pages and empty states

| Page | Route | Who | Content | Empty state (one sentence, one action) |
| --- | --- | --- | --- | --- |
| My training | `/brevet/` | everyone | Due and overdue first (with "This will be late unless the update is approved by <date>" when `late_risk`), then refreshers, then "available to your role"; linked Bastion acknowledgements; "Your answer was checked" results; before setup is complete, members see "Your admin is setting Brevet up." | "Nothing to do right now." |
| Lesson | `/brevet/learn/:assignment_id` | the assignee | Summary, key points, worked example, source markers opening Beacon or Brief at the paragraph; inline "The source changed on <date>. It now says:" notices; "This lesson is being updated; we'll tell you when it's ready" while held; checks; result per criterion with missed criteria linked to their paragraph; immediate retake after "Not yet"; a second "Not yet" goes to a person automatically; "Ask a person to look at this" says first who will see the answer ("the lesson's expert, without your name") | n/a |
| Skill gaps | `/brevet/gaps` | `gap.read` (gaps below k only for `gap.manage`) | With "write lessons automatically" off: a work queue ("Write a lesson", "Ask someone who knows", "Not a training problem"); with it on: an exceptions view (gaps needing someone who knows, undecided backfilled gaps, waiting gaps) plus findability notes; the chosen expert shown to `gap.manage` only, never a ranked list | "Brevet checks for repeated problems every night. Nothing yet. [Look back 90 days]" |
| Lessons | `/brevet/lessons` | `lesson.read` (below-k gap lesson titles per 2.2) | Tabs: Waiting for an expert, Needs update (red), Published (with the team trend line for readers allowed by 2.6), Paused, Retired | "No lessons yet. Brevet writes them when it finds a repeated problem, or [add required training]." |
| Lesson review | `/brevet/lessons/:id/review` | the expert | Each sentence beside its quoted paragraph; dropped and partly supported sentences marked; non-expert edits highlighted; required-content checklist for mandates; Approve (with "Hold, don't assign yet"), Reject, Regenerate section, Pause | n/a |
| Source changes | `/brevet/lessons/:id/changes` | the expert | Old and new paragraph text, Brevet's judgment and why; "This change matters" / "This change does not matter" (a request for a second person on required training) | "No source changes." |
| Ask the expert | `/brevet/capture/:id` | the invited expert | The gap (label only below k) and example cases at or above k; one question at a time; then the statements to approve, edit or drop; then "Publish to Beacon", with the publish-by date while the article is still a draft | n/a |
| Answers to check | `/brevet/reviews` | experts | Anonymized answers ("Learner A") with rubric criteria; never the reviewer's own attempts | "No answers waiting for you." |
| Required training | `/brevet/required` | `required.read` | Adopted items ("12 of 14 done, 2 overdue"); the legal note; the unresolved-audience banner ("3 people have no work location, so Brevet can't tell if this applies to them [Fix]"); states `waiting_policy` (publish-by date), `draft_removed` ("Your draft was removed [Recreate it]"), `source_not_shared`, a cited article due for re-check in Beacon; certificates waiting for a second person; requests waiting for a decision; the catalog ("Add required training"); per-person status for leads and admins; CSV download | "No required training yet. [Choose from the list]" |
| Team | `/brevet/team` | role leads, admins | Per role: required and role training per person; targeted lessons as one combined count ("Fewer than 5 people" when suppressed); ramp outcome averages | "Add people to a role to see your team here. [People and roles]" |
| Did it help? | `/brevet/results` (hidden until any lesson has a comparison verdict) | `effect.read` | Comparison cards with the verdict sentence, the interval in words and the cautions | n/a (hidden) |
| People and roles | `/brevet/people` | `role.manage`, `people.manage` | Roles, members, leads, ramp order; each person's effective work location (place names), supervisor and start date with their origin ("from the company default", "joined 3 March") and timezone hints to confirm | "No roles yet. [Add a role]" |
| Settings | `/brevet/settings` | `settings.read` | Signal switches (search misses also switch Beacon's logging, D7); "Hide numbers smaller than [5] people" (minimum 3, with "Small numbers can point at individuals" below 5); review phase per project (a phase picker by name); "Brevet or AI agents may write lessons without checking with you" (on); "Brevet or AI agents may ask experts for interviews without checking with you" (off); "Give half the team new lessons 6 weeks later so you can compare" (off); "AI use per day: [normal / low]"; "Don't send chat and search text to AI"; the AI provider | n/a |
| Setup | `/brevet/setup` | admins until complete | 6.2 | n/a |
| What Brevet looks at | `/brevet/what-we-look-at` | everyone | 3.3 | n/a |

### 6.2 Setup and first run

1. **Where do your people work?** Company default, timezone hints confirmed one by one, join-date
   start dates, supervisors suggested from leads.
2. **Required training.** Catalog with the legal note; the policy question (shared policies only) or
   "Publish the starter policy".
3. **Review steps.** Confirm the pre-filled review phase per project.
4. **What Brevet looks at.** Sources and the AI setting. **Turning on "Searches that find nothing"
   writes `settings.beacon.log_search_misses = true` through the api's `PATCH /org` in the admin's
   session**, with a Brevet audit row; it explains that Beacon's search page will show "Searches
   that find nothing are noted to improve training" while it is on.
5. **Look back over the last 90 days** (`backfill` on its own queue).
6. **What we found.** Gaps at or above k with labels and counts; gaps below k shown to `gap.manage`
   holders (the admin) with labels and counts per 3.1. Per gap: "Start writing lessons", "Not a
   training problem", or "Decide later" (Skip): undecided gaps stay on Skill gaps with the same
   choices. **The gate is per gap:** engine actions wait only for undecided backfilled gaps; a gap
   that gains a signal detected after setup is cleared of `from_backfill` and follows the normal
   rules; nightly friction is never frozen by an unfinished step 6. Test: a below-k backfilled gap
   that reaches k after setup is drafted.

### 6.3 Plain-language rules

No ids, hashes, enum values or internal words ("module", "pin", "anchor", "DiD", "cohort",
"materiality", "friction signal", "cluster", "k-floor", "stagger", "budget", "provider id", "lease",
"lane"); numbers with units and windows; "Fewer than 5 people"; statistics as sentences; place names.
Component test for UUID patterns and banned words.

### 6.4 State and help

TanStack Query with optimistic updates; Zustand for local UI state. Help in `docs/apps/brevet/`
(help, guide, meta, mcp-tools, help-index), including "What the legal templates are and are not" and
"When Beacon asks to re-check an article".

---

## 7. Background work

All jobs call brevet-api through `postSatelliteInternal('brevet', '/v1/internal/engines/<name>', ...)`
(M0b). **When `BREVET_API_INTERNAL_URL` is unset** (shared rule, decision on 15.1): the worker skips
registering Brevet queues and bolt-api skips Brevet's dispatcher row, each with one log line; the
transport throws only if called anyway.

| Queue | Worker concurrency | Jobs |
| --- | --- | --- |
| `brevet-control` | 1 | `tick` (5 min), `run-reaper` (5 min), `outbox-drain` (1 min), `inbox-drain` (1 min), `tracked-sources-rebuild` (inside `tick`); each slice <= 25 s, no LLM |
| `brevet-sweep` | 1 | `source-sync` (5 min), `collect-tick` (15 min, 02:00-03:59 UTC), `collect-org` (delayed per org, `jobId = brevet-collect-<org>-<yyyymmdd>`), `due-sweep` (hourly :05), `assign` (paged), `effect` (Monday 13:00), `proposal-reconcile` (15 min), `retention` (05:40); synchronous slices <= 25 s, never polls an LLM run |
| `brevet-live` | 3 (`BREVET_LIVE_CONCURRENCY`) | lane runners |
| `brevet-batch` | 3 (`BREVET_BATCH_CONCURRENCY`) | lane runners |
| `brevet-backfill` | 1 | `backfill` |

**Service-wide synchronous slice semaphore.** brevet-api admits at most one synchronous
`brevet-sweep` or `brevet-backfill` slice and one `brevet-control` slice at a time across all
replicas (Redis semaphores `brevet:slice:sync` and `brevet:slice:control`, size 1 each, leased for
the slice budget plus 5 s, failing open to an in-process semaphore per replica when Redis is down); a
refused slice returns `{ complete: false, retry_after_ms }`.

### 7.1 Lane runners and their lease (exact rule)

Each `(org, lane)` has one row in `brevet_lane_runners`. The lease on that row is **not hand-written**:
it is a binding of the shared row-lease helper (12.1 a9, issue #443), the same helper Bulwark, Burn,
Bursar and Bastion move onto in M0a:

```ts
// apps/brevet-api/src/engine/lane-lease.ts (the whole file is this binding)
export const laneRunnerLease = rowLease({
  table: 'brevet_lane_runners',
  keyColumns: ['organization_id', 'lane'],
  tokenColumn: 'claim_token',
  timeColumn: 'heartbeat_at',
  mode: 'heartbeat_at',               // the holder renews heartbeat_at; stale after leaseMs
  leaseMs: 90_000,                    // RUNNER_LEASE
  createIfMissing: true,              // INSERT ... ON CONFLICT DO NOTHING before the claim
  onAcquireSet: sql`generation = generation + 1, released_at = NULL`,
  onReleaseSet: sql`released_at = now()`,
  returning: ['generation'],
});
```

What the helper guarantees (and tests once, for every binding): **acquire** is one statement that sets
a fresh random token and the time column only when the row has no live holder (token null, or time
older than the lease) and returns the token plus `returning` columns, else null; **renew** updates the
time column only while the row carries the caller's token; **release** clears token and time only
while the row carries the caller's token, so a holder can never free its successor; **state** reads
holder and age. For this binding acquire emits:

```sql
INSERT INTO brevet_lane_runners (organization_id, lane) VALUES ($org, $lane) ON CONFLICT DO NOTHING;
UPDATE brevet_lane_runners
   SET claim_token = $fresh_uuid, heartbeat_at = now(), generation = generation + 1, released_at = NULL
 WHERE organization_id = $org AND lane = $lane
   AND (claim_token IS NULL OR heartbeat_at < now() - make_interval(secs => 90))
RETURNING claim_token, generation;
```

**Acquire** (by an enqueuer after its run row commits, by `tick`, or by a runner handing over): a
returned row means the caller won; it `add`s the runner job with data `{ org, lane, token }` and
`jobId = brevet-<lane>-<org>-g<generation>`, new by construction, so a retained completed job
(`SCHEDULED_JOB_RETENTION` keeps 100 completed, `apps/worker/src/lib/job-retention.ts:12-15`) can
never swallow it. No row means a live runner holds the lease and will take the run.

**Run:** before each pick and on every poll the runner calls `laneRunnerLease.renew(key, token)`;
`false` means the lease was lost and the job exits at once. The pick takes the org's queued run in
that lane ordered by `priority, created_at` (capture turns before grades) and claims it through the
run-row binding of the same helper (`brevetRunLease`, table `brevet_runs`, key `id`, `mode:
'heartbeat_at'`, `leaseMs = BREVET_RUN_LEASE_MS`, `onAcquireSet: sql\`status = 'running'\``, acquire
additionally filtered `status = 'queued'`), then starts the async slice and polls it (5 s live, 15 s
batch).

**Handover after every run (fairness):** when a run ends, the runner calls
`laneRunnerLease.release(key, token)` and then **Acquire**; if it wins it `add`s a fresh job with the
new token and generation and exits, so the next run for this org joins the back of the BullMQ queue
behind other orgs' runners.

**Exit when empty:** release, then check `EXISTS (queued run for org and lane)`; if one exists,
**Acquire** (and `add` if it wins). Every enqueuer commits its run before its own Acquire, and the
runner checks for queued runs only after its release commits, so a run queued at any moment is seen
either by the runner's check or by the enqueuer's Acquire (which then finds `claim_token IS NULL`).
`tick` performs Acquire for every `(org, lane)` with queued runs as a backstop. A poll cap (Bastion
#201) also ends in release plus Acquire.

Heartbeats happen every poll (at most 15 s), so the 90 s lease lapses only when a runner dies.

**Tests:** the helper's own suite (from Bulwark's `test/fake-lease-db.ts`, `sweep-lease.db.test.ts`,
`extraction-claim.db.test.ts`) covers acquire, renew, release-only-by-holder and stale takeover for
every mode; Brevet adds: (1) drain an org's lane to empty, queue a grade, assert it starts within one
poll interval, repeated 120 times so retained job ids would collide under a fixed-id scheme; (2)
inject a pause between the runner's release and its check while another process queues a run, assert
exactly one runner proceeds; (3) kill a runner, assert `tick` re-acquires after the lease; (4)
starvation: org A with 6 queued grades and org B with 1, B's grade starts before A's third; (5) a
runner whose lease was taken over cannot release the new holder's lease.

### 7.2 Grading, the wait cap, re-drive (exact rules)

- Submit commits the attempt (`outcome NULL`) and upserts a `grade` run (scope = attempt).
- **Wait cap measured from submission:** the due sweep's control slice runs
  `UPDATE brevet_attempts SET outcome = 'needs_review', review_reason = 'waited' WHERE outcome IS NULL
  AND submitted_at < now() - interval '3 minutes' RETURNING id` and opens a review item (outbox
  notification to the expert). The `grade` run stays queued.
- **Model grade write:** `UPDATE brevet_attempts SET outcome = $o, grade = $g, graded_by_kind =
  'model' WHERE id = $a AND (outcome IS NULL OR (outcome = 'needs_review' AND review_reason = 'waited'
  AND decided_by_person = false)) RETURNING`; a returned row closes the open review item. So
  `needs_review` from waiting is reversible until a person decides; a person's decision sets
  `decided_by_person = true` and wins.
- **Re-drive** (`tick`): an attempt with `outcome IS NULL` or (`needs_review`, `waited`, not decided)
  gets a `grade` run only if it has **no `grade` run in any status**, or only `failed` ones with
  `resume_count < 5`; the partial unique stops concurrent duplicates.
- Test: 50 grades queued for one org, then a capture turn; the turn starts within one runner pick.

### 7.3 LLM lanes and the budget (exact order)

| Lane | Permit keys | Service-wide | Per org | `service` | Used by |
| --- | --- | --- | --- | --- | --- |
| live | `brevet:llm:live`, `...:org:<org>` | 2 | 1 | `brevet-live` | capture turn, grade, capture extract |
| batch | `brevet:llm:bg`, `...:org:<org>` | 2 | 1 | `brevet` | compile, regenerate, classify, labels, materiality, entailment |

The proxy buckets per `X-Internal-Service` (`internal-llm.routes.ts:251`), each value capped at 4.

**Per call, in order:**

1. **Permit.** Take the lane permit (shared core, retrying while the slice budget allows). A slice that
   gives up waiting charges nothing.
2. **Reserve.** One short transaction:
   ```sql
   INSERT INTO brevet_llm_usage (organization_id, day, lane, used, cap)
     VALUES ($org, current_date, $lane, 0, $capFor_ai_use) ON CONFLICT DO NOTHING;
   UPDATE brevet_runs SET charged_calls = $n WHERE id = $run AND charged_calls < $n RETURNING 1;  -- r
   UPDATE brevet_llm_usage SET used = used + 1
    WHERE organization_id = $org AND day = current_date AND lane = $lane AND used < cap
   RETURNING used;                                                                                -- u
   ```
   where `$n` is the call's ordinal within the run. If `r` returned no row, this ordinal was already
   charged (a resumed slice) and the transaction commits without touching usage. If `r` returned a
   row and `u` returned none, the transaction **rolls back**, the permit is released, and the run takes
   the spent path. Otherwise it commits. Never refunded afterwards.
3. **Call**, then write the result in its own guarded transaction.

`$capFor_ai_use`: `normal` live 150, batch 300; `low` half. Spent live: "A person will check your
answer"; spent batch: drafting and classification wait until tomorrow.

**Unit tests:** ten permit refusals then one call charge exactly one unit; a crash after Reserve and a
resume charge nothing more for that ordinal; a reservation at `used = cap` rolls back and leaves
`charged_calls` unchanged.

### 7.4 Assignment runs (exact rule)

Approval, audience changes and delta recert upsert:

```sql
INSERT INTO brevet_runs (organization_id, kind, lane, scope, status, params)
VALUES ($org, 'assign', 'none', jsonb_build_object('lesson_version_id', $v), 'queued', $params)
ON CONFLICT (organization_id, kind, scope) WHERE status IN ('queued', 'running')
DO UPDATE SET params = brevet_runs.params || '{"rerun": true}';
```

So approval never fails with 23505 and a change during a live run is not lost: at completion the run
re-queues itself when `params.rerun` is true. Pages of 200 insert assignments with `ON CONFLICT DO
NOTHING RETURNING id` against the open-assignment partial unique, writing outbox rows only for returned
rows. The hourly due sweep recomputes mandate audiences as a backstop.

### 7.5 Outbox

Rows written in the state change's transaction with markers set by conditional updates. **Ordering
keys are per kind and entity:** `notif:<recipient>:<assignment_id or lesson_id>`,
`event:<entity_id>`, `proposal:<proposal_id>`, so a bolt-api outage never delays a notification (test:
failing Bolt delivery, notification delivered on time). Delivery: notifications as `NotificationJobData`
on the `notifications` queue (jobId = idempotency key); events through `publishBoltEventChecked` with
`_event_id` and **no `actorId`** (actor type `system`); proposal closes through the api route. Backoff
30 s to 6 h, 4xx dead at once.

### 7.6 Progress logging, budgets, stop grace

Start and completion lines with elapsed time; per-slice counts (source sync: dirty, still edited, past
maximum deferral, processed, unchanged, status changes from Beacon; classify backlog; runner picks per
org). `src/server.ts` prints before importing `main.ts`. `BREVET_LLM_TIMEOUT_MS` 60000,
`BREVET_ENGINE_TIMEOUT_MS` 30000, `BREVET_RUN_LEASE_MS` 180000 with the boot refinement;
`stopGraceProblemFor` over `packages/shared/src/stop-grace.ts`; `SLICE_WRITE_CUTOFF`; transaction-scoped
advisory locks only.

---

## 8. Events and integration

### 8.1 Notifications and events

**Notifications** (outbox, `source_app: 'brevet'`, person-concerned only, title-free for targeted
lessons, gap labels only at or above k): assignment created, due soon, overdue, late risk, grade
decided, lesson waiting (reminders, escalation), cited article needs re-checking, draft about to be
removed or removed, capture requested, answer needs a person, certificate waiting, excuse or retirement
waiting.

**Bolt events (source `brevet`)** through the outbox, registered as `brevetEvents` with `org_id`, **no
person ids, no actor**, nothing about targeted lessons below k:

| Event | Payload (besides `org_id`) | Targeted lessons |
| --- | --- | --- |
| `gap.detected`, `gap.needs_knowledge` | `gap_id`, `label`, `signal_count` | only at or above k |
| `lesson.awaiting_approval`, `lesson.published`, `lesson.needs_update` | `lesson_id`, `title`, `kind`, `version` / `changed_sources` | only at or above k |
| `capture.requested` | `capture_id`, `expires_at` | no label |
| `assignment.created`, `.due_soon`, `.overdue` | `assignment_id`, `mandate_id`, `kind`, `due_at` | never |
| `training.completed` | `assignment_id`, `mandate_id`, `kind`, `valid_until` | never |
| `certification.outdated`, `.expired` | ids, `mandate_id` | never |
| `effect.measured` | `lesson_id`, `title`, `verdict` | only at or above k |

One Bolt template: "Post new published lessons to a channel".

### 8.2 Consumed

One dispatcher row (M0b): `{ app: 'brevet', urlEnv: 'BREVET_API_INTERNAL_URL', consumes:
brevetConsumesEvent, admits: brevetAdmits, buildBody }`. **`admits`** forwards a Beacon or Brief event
only when its entity id is in the Redis set `brevet:tracked:<org>` (sources Brevet indexes, pins, or
waits on), and `proposal.decided` only for `owning_app = 'brevet'`. brevet-api adds and removes ids as
sources are tracked and dropped, and `tick` rebuilds each org's set. **Fails closed** (Redis down
means not forwarded; watermarks and the nightly backstop recover). Test: a save in an org with no
Brevet sources is never POSTed. Events: `beacon.updated`, `entry.upserted`, `beacon.published`,
`beacon.expired`, `document.updated`, `document.yjs_saved`, `proposal.decided`.

### 8.3 entity_links

Lessons `derived_from` cited sources; deltas `derived_from` parents.

### 8.4 Required changes outside `apps/brevet*`

| Change | Owner | Milestone |
| --- | --- | --- |
| `BOLT_SOURCES` gains `brevet` with the Bolt-source migration; notifications CHECK migration and the `NotificationJobData` comment | shared, api | M1 |
| `POST /internal/expertise/for-topic` (internal secret, required `asker_user_id`) | api | M3 |
| **Beacon search misses (D7, revised):** table and schema in one commit; insert from `hybridSearch` only when `top_k > 0`, full-text fallback enabled, the caller is a human session, and no result has the `fulltext` source; dedupe per `(user_id, query_norm)` over 10 minutes; `scorer_version`; per-org cap 30 per minute; gated by `organizations.settings.beacon.log_search_misses`, **where a missing value means off** (read with a 5-minute cache); Beacon's search page shows "Searches that find nothing are noted to improve training" while on; no route reads the table; 90-day pruning in `beacon-expiry-sweep` | beacon-api, beacon SPA, worker | M4 |
| Visibility types `brevet.lesson`, `brevet.required_training` (lesson visible when the asker holds `brevet.lesson.read`, passes every cited source, and, for a below-k gap lesson, is in its audience or holds `gap.manage`) | api, shared | M5 |
| Bastion probe `training.completed` v1: population = audience as of `as_of`; missing = no `current` completion in cadence; **excused people stay and count as not completed** (D-ex), reported with reason and `sole_decider`; `outdated` and `pending_review` completions count as not completed; only accepted certificates count; refs as `bam.user`; plus the catalog entry, predicate and suggested assertion on `hr.training`. M6 verifies the interaction against Bastion's exception code | bastion-api | M6 |
| `search_everything` Brevet arm, applying K | mcp-server | M8 |

### 8.5 Search and activity

Published lessons the asker can read (source visibility and K applied); never friction, gaps or
assignments. Not in `v_activity_unified`.

---

## 9. Infrastructure

### 9.1 Compose service

**brevet-api** modeled on `bastion-api` (`docker-compose.yml:1201`) minus storage; packages `shared`,
`permissions`, `auth-core`, `rls-connection`, `service-health`, `logging`, `satellite-engine`; env:
database, Redis, session and internal secrets, `BBB_API_INTERNAL_URL`, `BOLT_API_INTERNAL_URL`,
`PORT=4025`, `HOST`, `LOG_LEVEL`, `CORS_ORIGIN`, rate-limit vars, `BBB_RLS_ENFORCE`,
`BBB_E2E_PERMISSIVE_RATE_LIMIT`, `BREVET_LLM_TIMEOUT_MS`, `BREVET_ENGINE_TIMEOUT_MS`,
`BREVET_RUN_LEASE_MS`, **`TRUST_PROXY_HOPS`** (suite-wide, M0a a8; compose default 1),
`STOP_GRACE_SECONDS=${BREVET_STOP_GRACE_SECONDS:-75}` with `stop_grace_period:
${BREVET_STOP_GRACE_SECONDS:-75}s`; depends on migrate, postgres, redis; healthcheck `/health`.

**Pools (exact arithmetic, per brevet-api replica).** A drizzle **route pool `max: 4`** (requests,
inbox POSTs from bolt-api, runner polls and claim calls from the worker) and a raw **engine client
`max: 8`**. Engine users:

| User | Maximum concurrent per replica | Why bounded |
| --- | --- | --- |
| LLM slices holding a permit | 4 | 2 live + 2 batch permits, service-wide |
| synchronous sweep or backfill slice | 1 | `brevet:slice:sync` semaphore, service-wide |
| control slice | 1 | `brevet:slice:control` semaphore, service-wide |
| heartbeats and claim writes of slices waiting for a permit | 2 headroom | single statements, never held |

4 + 1 + 1 + 2 = **8**. A slice takes an engine connection only for one statement or short transaction,
never across an LLM call or a permit wait. Per replica 4 + 8 = 12 connections (Bastion uses 10); two
replicas 24, inside `max_connections=200` (`docker-compose.yml:21`). Worker concurrency (3 + 3 + 1 +
1 + 1) touches brevet-api only over HTTP. **Test:** `apps/brevet-api/test/db/pool-budget.test.ts`
reads the production client constructors and asserts route 4, engine 8, and that
`ENGINE_POOL_MAX >= permits + 2 semaphores + headroom` (the Bastion `m4-restore` style).

No bucket, no new stable secret. **worker** and **bolt-api** gain `BREVET_API_INTERNAL_URL` in compose
and in their `services.mjs` `env.optional`. **mcp-server** gains `BREVET_API_URL` (`env.ts` default
`http://brevet-api:4025/v1`, compose, `MCP_SERVICE_URL_VARS`). `sibling-url-names` and
`internal-secret-wiring` updated.

### 9.2 nginx

`infra/nginx/nginx-with-site.conf` (compose-mounted): `location /brevet/` (the SPA), the
runtime-resolved `/brevet/api/` proxy (`set $brevet_upstream brevet-api:4025;` with the existing
`127.0.0.11` resolver line), and the asset and `index.html` no-cache regexes (`pnpm check:nginx-spa`);
CSP hashes regenerated (`check-csp-hashes`). The internal deny already covers
`/brevet/api/v1/internal/*` (`nginx-with-site.conf:171`). `infra/nginx/nginx.conf` gets the same
blocks with a literal `brevet-api:4025` upstream (Bastion build decision "M1 nginx.conf upstream");
`nginx.railway.conf` and `railway/brevet-api.json` are regenerated by `gen-railway-configs`. Gates:
`grep -c 'brevet-api.railway.internal:8080' infra/nginx/nginx.railway.conf` >= 1, `grep -c
127.0.0.11 infra/nginx/nginx.railway.conf` = 0, `nginx -t` on all three configs.

### 9.3 Frontend image

`apps/frontend/Dockerfile`: four lines beside Bastion's: `COPY apps/brevet/package.json
./apps/brevet/`, `COPY apps/brevet/ ./apps/brevet/`, `pnpm --filter @bigbluebam/brevet build`, and
`COPY --from=build /app/apps/brevet/dist /usr/share/nginx/html/brevet`. Serving `/brevet/` needs
`docker compose build frontend`.

### 9.4 Deploy catalog and env hints

`scripts/deploy/shared/services.mjs`, modeled on the bastion entry (line 445), with the env block in
the same commit as the hints:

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
               'RAILWAY_DEPLOYMENT_DRAINING_SECONDS', 'BBB_RLS_ENFORCE', 'TRUST_PROXY_HOPS'],
  },
}
```

Also: `brevet-api` in the frontend entry's `needs`; `BREVET_API_INTERNAL_URL` in `env.optional` of the
`worker` and `bolt-api` entries (`buildPropagatedVariables`, `scripts/deploy/shared/railway-orchestrator.mjs:234`,
propagates only listed variables), and `BREVET_LIVE_CONCURRENCY`, `BREVET_BATCH_CONCURRENCY` on the
worker entry; `BREVET_API_URL` in `MCP_SERVICE_URL_VARS` (`services.mjs:8`) and mcp-server's
`env.optional`; `TRUST_PROXY_HOPS` in every entry (M0a a8).

`env-hints.mjs`: `BREVET_API_INTERNAL_URL` (computed, `internal('brevet-api')`, `propagate: true`),
`BREVET_API_URL` (computed, `${internal('brevet-api')}/v1`, `propagate: true`),
`BREVET_LLM_TIMEOUT_MS` (`60000`), `BREVET_ENGINE_TIMEOUT_MS` (`30000`), `BREVET_RUN_LEASE_MS`
(`180000`), the existing `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` hint extended to brevet-api, and the
suite-wide `TRUST_PROXY_HOPS` literal `'2'` from M0a a8. `.env.example` documents each. Gate: the
`syncNew` dry-run adds `BREVET_API_INTERNAL_URL` to the existing worker and bolt-api.

### 9.5 Health and scaling

`/health`, `/health/ready`, `/metrics` only; readiness Postgres and Redis; `registerGlobalRateLimit`
keyed on the client address resolved from `TRUST_PROXY_HOPS`, internal-secret callers allowlisted.
Stateless: fenced claims, lane-runner leases, semaphores, Postgres budget, unique keys, outbox,
transaction-scoped locks.

### 9.6 Registration checklist

| File | Change | Milestone |
| --- | --- | --- |
| `docker-compose.yml` (brevet-api; worker, bolt-api and mcp-server env; frontend `depends_on`), `apps/frontend/Dockerfile`, nginx (three configs), Railway conf, CSP hashes | 9.1-9.3 | M1 |
| `services.mjs` (brevet-api entry; worker and bolt-api `env.optional`; `MCP_SERVICE_URL_VARS`), `env-hints.mjs`, `railway/brevet-api.json`, `.env.example`, `NOT_ROUTE_SCANNED` and the `permission-manifest-prefixes.test.mjs` fixture, `sibling-url-names` FACTS, `internal-secret-wiring` | 9.4, 4.5.1 | M1 |
| The Bolt-source migration plus `BOLT_SOURCES`; the notifications CHECK migration plus the `NotificationJobData` comment | 8.4 | M1 |
| `event-catalog.ts` `brevetEvents`; the dispatcher row with `admits` | 8.1, 8.2 | M1 stub, M3 live |
| `docs/reference/mcp-endpoint-mapping.md` (every 5.1 row in CLAUDE.md's marker form, self-check `0`) | 5.1 | every milestone |
| Beacon: `beacon_search_misses` schema and migration, the setting reader, the search-page notice | 8.4 | M4 |
| One merge unit at M10: `brevet-tools`, `APP_TOOL_MODULES` (`scripts/docs/lib/tool-source.mjs`), `pnpm docs:catalog`, published tool counts, CLAUDE.md per-module line and app rows, `LAUNCHPAD_APP_IDS` (`packages/shared/src/launchpad-apps.ts`) and `LAUNCHPAD_CATALOG` (`apps/api/src/routes/system-settings.routes.ts:88`), `graduation-cap` in `ICONS` (`packages/ui/launchpad.tsx:69`), `APP_ICON`/`APP_COLOR` in `site/src/pages/docs.tsx`, marketing section, site screenshots, `pnpm docs:readme` | | M10 |
| `scripts/seed-gilligan/run-all.mjs` Learning phase after Compliance; `brevet.mjs`, `brevet.expectations.mjs` | 10 | M3 onward |

---

## 10. Seed data (GILLIGAN)

`scripts/seed-gilligan/brevet.mjs` after `bastion.mjs`; the cast acts through their own sessions;
`BREVET_SEED_EXPECTATIONS` in `brevet.expectations.mjs`.

### 10.1 The story

Skipper runs setup: default location Hawaii; Ginger confirmed California and the Howells New York;
review phase confirmed; ticket, task and chat signals on, search misses on (which turns on Beacon's
logging with its notice). He lowers the floor to 3 ("Small numbers can point at individuals" shown),
the look-back finds the radio problem (3 people), and in "What we found" he picks "Start writing
lessons". The engine drafts "Fixing the coconut radio" from the Professor's Organization-visible
"Building a Two-Way Radio from Coconuts"; the Professor, not a signal person, is the chosen expert and
approves from his bell; the assign run gives it to Gilligan and the Skipper and offers it to the other
radio operators; Mrs. Howell sees one combined count. The antenna edit shows inline after the quiet
period and the refresher reaches only the people who learned the old paragraph.

"Hammock collapsed - third time this week" has no source; `auto_capture` is off, so Skipper clicks
"Ask someone who knows". Gilligan and the Skipper are the gap's signal people, so Brevet chooses the
Professor, who publishes "Hammock Knots That Hold" as an Active, Organization-visible article; the
lesson follows.

Required training: "Security awareness (yearly)" linked to Bastion's shared security policy, due dates
by `mandateDueAt()`; "Harassment prevention (New York)" from the starter policy Skipper published and
activated; "Harassment prevention (California)" for Ginger, external, her certificate accepted by Mr.
Howell (not the uploader). Ramp "Coconut safety under the palms" for Supply runners. Gap lessons show
the team trend where k people are involved; "Did it help?" is hidden.

### 10.2 What the seed creates

Setup complete with step 6 decided; roles, leads and profile overrides; k at 3; search-miss logging on;
gaps radio (published), hammock (captured by the Professor, published), signal fire (below k, visible to
Skipper only); lessons radio, refresher, hammock, security awareness, NY harassment, coconut safety;
security awareness 5 of 7; both Howells; Ginger's accepted certificate; team trends on gap lessons; no
comparison verdict.

### 10.3 One source for the numbers

Set once in `BREVET_SEED_EXPECTATIONS`; everything else reads from there.

---

## 11. Test plan

### 11.1 Unit

`effectVerdict()`; team trend (frozen query, stored baseline, equal windows, people floor, conditions
changed); aggregates and the sibling set; `brevet_is_targeted` and `gapAtOrAboveK` match their SQL
twins; paragraphs, re-anchoring, materiality; quote check; grading acceptance; label validation;
`effectiveProfile()`; **`mandateDueAt()`** (the five cases in 2.7); **`fourEyesDecider()`** (eligible
deciders, effective proposer via `users.created_by`, owner fallback with `sole_decider`); **budget
order** (7.3 tests); expert choice never exposes a list.

### 11.2 Integration (DB-backed)

RLS and definer checks; privacy scan (impersonation, capture and compile paths below k, `GET /runs`,
lesson titles below k on rows 10, 28, 30, 76 and the search arm); self routes; vouching routes;
non-expert 403s; four-eyes on rows 9b, 40b, 44, 51, 59 including a one-admin org; reviewers never see
or decide their own attempts; certificate `pending_review` until accepted, probe ignores pending;
targeted assignment response identical; provider validation; **Beacon lifecycle: run the real
`beacon-expiry-sweep` against a Brevet-cited entry and starter Draft** (Active to PendingReview keeps
the lesson eligible and notifies; Archived drops it; a 60-day Draft deletion moves the mandate to
`draft_removed`); upsert then publish then drafted; non-shared Bastion policy refused at adoption and a
tightened one moves the mandate to `source_not_shared`; Project-source audience limits; source sync
(save during processing, 70-minute edit processed at 60, a watermark-only change sets `first_dirty_at`);
signal event keys; lane-runner tests (7.1); grading tests (7.2); assign-run upsert under a concurrent
approval (no 23505, `rerun` honored); outbox ordering (failing Bolt does not delay a notification);
dispatcher `admits` (untracked org never POSTed); no `actorId` on any delivered event; held lesson and
`late_risk`; mandate completion with an excluded anchor is `outdated`; Bastion probe with excused,
`sole_decider`, pending certificates; pool-budget test (9.1).

### 11.3 LLM corpus gates

Recorded plus hostile per input class; grading agreement >= 85%; no material edit judged immaterial;
labels never name a person.

### 11.4 Playwright stories (GILLIGAN)

1. Skipper completes setup (step 4 turns on search logging and Beacon shows its notice; step 6
   decided; NY starter policy published and activated).
2. Gilligan takes the radio lesson, "Not yet", retakes, passes; a waited grade later closes itself.
3. The Professor approves from the bell; assignment follows.
4. The antenna edit shows inline; the refresher reaches only the right people.
5. The Professor completes the hammock capture and publishes it Active.
6. Mrs. Howell sees one combined count for targeted lessons.
7. Ginger uploads her certificate; Mr. Howell accepts it; Ginger cannot accept her own.
8. A gap lesson card shows the team trend; "Did it help?" is not in the navigation.
9. Bastion's `hr.training` shows the Brevet check.
10. A service account drives a gap to a draft (auto-draft on), its capture request becomes a proposal
    (auto-capture off), it cannot approve or read friction, and its excuse is decided by Mr. Howell.
11. The Launchpad lists Brevet; `/docs/reference` lists its tools.

### 11.5 Convention gates

Full `pnpm test:scripts` mapped to milestones, plus `check:internal-secret-guard`,
`check:dockerfile-chown`, `check:no-coerce-boolean` (M1); `check:permission-catalog` (M2);
`check:mcp-tool-schemas`, `docs:readme:check`, `docs:manual:check` (M10); and the M0 guards (12.1).

---

## 12. Milestones

### 12.1 M0: platform consolidation in three revertible merges, one rebuild window (D1)

**When:** after the Bastion close-out has passed and released its gates; M0 is Brevet's first build
step. #424 is merged (`bb39b3ae`); `scripts/lib/worker-internal-routes.test.mjs` is the base the
transport extends. Rule: enumerate every copy, one parameterized core, migrate every copy in the same
merge, a `scripts/lib` single-source guard. M0 has no migrations.

**M0a - package extractions, no behavior change** (`@bigbluebam/satellite-engine`, server-only).

| # | Fact | Copies | Core | Guard |
| --- | --- | --- | --- | --- |
| a1 | Leased LLM permits | bastion-api `lib/llm-permits.ts`, `admitLlmCall` (`internal-llm.routes.ts:76`) | key prefix and lane options | admit-pattern guard |
| a2 | Budgets and run-lease refinement, slice lock, `pruneInBatches`, `stopGraceProblemFor` over `packages/shared/src/stop-grace.ts` | bastion-api `engine/budgets.ts`, `lib/slice-lock.ts`, `engine/sweeps.ts`, `boot/stop-grace.ts` | satellite-engine | guard |
| a3 | Outbox | bastion-api `engine/outbox.ts` | parameterized kinds, per-entity ordering keys, backoff, 4xx dead, no actor | guard |
| a4 | Injection prescan | bursar-api and bastion-api copies | base lexicon plus extensions | guard |
| a5 | Bin asset gate | bursar-api `bin-asset-access.ts` and `.db.ts`, bastion-api copy | scan policy argument, neutral outcome, records the version | guard |
| a6 | Vouching guards, auth method | bastion-api `lib/guards.ts`, `proposals.routes.ts:347` | `createVouchingGuards({ appLabel })`, `authMethodOf` | auth-core RULES |
| a7 | Boot invariants | burn, bursar, bastion `boot/assert-*.ts` | `assertPermissionsEnforcement(resolved, onUnknown, { appLabel })`; `readRlsBackstopStatus(execute)`, `assertRlsBound({ execute, logger, appLabel })` | file-name and local-definition guard |
| a8 | **Trust proxy (#431)** | `apps/bastion-api/src/lib/trust-proxy.ts` and `lib/fastify-options.ts`; most satellites set none; apps/api uses `trustProxy: true` | `buildFastifyOptions` / `resolveTrustProxy` move to `@bigbluebam/service-health` as the **Fastify constructor-options helper** (trust proxy is a constructor option); one suite-wide **`TRUST_PROXY_HOPS`** (compose default 1), **`BASTION_TRUST_PROXY_HOPS` a deprecated alias**, `registerGlobalRateLimit` only asserts `fastify.initialConfig.trustProxy` was resolved; every `services.mjs` entry lists `TRUST_PROXY_HOPS` in `env.optional` with one env-hints literal `'2'` for Railway (`env-hints.mjs:355` today has it only for Bastion); **apps/api stays on its current setting until the Railway hint is confirmed live**, then moves in a follow-up | guard on local trust-proxy resolution; `check:env-hints`; unit test: two-hop chain `X-Forwarded-For: spoofed, client` resolves to `client`; `syncNew` dry-run shows the variable on every service |
| a9 | **Row lease (#443):** claim a row with a random token and a time bound in one statement, renew or heartbeat while the token matches, release only while the token matches, take over when stale | Bulwark `apps/bulwark-api/src/lib/sweep-lease.ts` (radar sweep lease, `expires_at` mode) and `lib/extraction-claim.ts` (extraction claim, heartbeat mode), each with its own executor interface, `rows()` and `seconds()` helpers; Burn ingest-event claims (`apps/burn-api/src/services/engines/attribution.engine.ts`, `claimed_by`/`claimed_at`) and the cold-claim reclaim in `services/engines/sweeps.engine.ts`; Bursar run claims in `apps/bursar-api/src/services/engines/derivation.store.ts`, `leveling.store.ts` and `reaper.store.ts` (`claimed_by`/`heartbeat_at`); Bastion run claims in `apps/bastion-api/src/engine/evaluator.ts` and the compile, questionnaire-autofill and packet claims in `src/services/compile-ai.service.ts`, `questionnaire-autofill.service.ts`, `packet.service.ts`. The exact set is the guard's scan output at M0a (`grep -rnE "claimed_by = \|claim_token\|lease_token" apps/*-api/src`), and every hit is either migrated or allowlisted with a reason | `rowLease({ table, keyColumns, tokenColumn, timeColumn, mode: 'expires_at' \| 'heartbeat_at', leaseMs, createIfMissing?, claimableWhere?, onAcquireSet?, onReleaseSet?, returning? })` in `@bigbluebam/satellite-engine`, returning `acquire`, `renew`, `release` and `state` (each one statement on a minimal `execute(sql)` executor, with a postgres.js adapter for raw-SQL callers) plus `acquireSql()` / `releaseSql()` fragment builders for callers whose claim is fused with a status change in one statement; the shared `rows()` normalizer. Every copy above becomes a thin binding in the same merge (Bulwark's two files keep their exported names as bindings); column names stay as they are in each app (`tokenColumn` and `timeColumn` are parameters), so a9 needs no migration. Brevet's lane-runner and run-row leases (7.1) are bindings from the start | the helper's suite is Bulwark's `test/fake-lease-db.ts`, `sweep-lease.db.test.ts` and `extraction-claim.db.test.ts`, generalized to both modes; `scripts/lib/row-lease-single-source.test.mjs` fails on an UPDATE that sets a `*_token`, `claimed_by` or `claim_token` column together with a lease-time column outside `packages/satellite-engine` and the registered bindings, modeled on `rls-reserved-connection.test.mjs` |

LLM error classes stay in `@bigbluebam/shared/internal-llm-client`; Bursar's `LlmMalformedError` moves
there.

**M0b - worker and bolt-api wiring.**

| # | Fact | Copies | Core | Guard |
| --- | --- | --- | --- | --- |
| b1 | Satellite internal transport, `/v1`, URL resolution | worker `{bastion,bulwark,burn,bursar}-shared.ts`, `braid-proposal-reconcile.job.ts:41,59`, `lib/burn-precheck.ts:103,204`, **`apps/bill-api/src/lib/burn-precheck.client.ts`**, `apps/{bulwark,burn,bursar}-api/src/lib/braid-resolve.client.ts`, the bolt-api hooks; **default URLs** in `apps/worker/src/env.ts:51,54`, `apps/bulwark-api/src/env.ts:33`, `apps/burn-api/src/env.ts:33`, `apps/bursar-api/src/env.ts:29`, `apps/bolt-api/src/env.ts` (Bulwark, Burn, Bursar, Bastion), `apps/bolt-api/src/services/braid-dispatch-hook.ts:47-48`, `apps/worker/src/worker.ts:2814` (`enqueueBastionMirror`), `apps/worker/src/jobs/bursar-shared.ts:11` | `resolveSatelliteBase(app, { optional? })` and `postSatelliteInternal(app, path: \`/v1/internal/${string}\`, ...)`: no default host. **Skip-when-unset is the shared rule:** queue registration and dispatcher rows skip with one log line; the transport throws only if called anyway. **Burn's spend gates** (worker recurring gate and bill-api client) use `{ optional: true }`, which returns a typed `not_configured` so their `BURN_GATE_NOT_CONFIGURED` logging and counters are kept unchanged. Same merge: every satellite URL the worker and bolt-api relied on by default is set in compose (Bursar's is missing today) and listed in `services.mjs` | `worker-internal-routes.test.mjs` extended; guard over the worker, bolt-api and every `apps/*-api` failing on a hand-built fetch or a `.default('http://<satellite>-api:` for `BASTION|BULWARK|BURN|BURSAR|BRAID|BREVET_API_INTERNAL_URL` (allowlisting `BBB`, `BENCH`, `BOOK`) |
| b2 | Worker queue registration | `registerBurnSweep` (worker.ts:2555), `registerBursarSweep` (2675), `registerBastionSweep` (2733), **Bulwark's seven hand-written Workers (246-262) and Braid's (2315-2370)** | `registerSatelliteQueue(app, queue, handlers, { concurrency, limiter })` and `addSatelliteSchedule(queue, { id, pattern, tz?, name, opts })`; all five apps migrate in this merge | full-argument scheduler and Worker snapshot byte-identical; a guard failing when a `bastion|bulwark|burn|bursar|braid|brevet` queue is registered outside the helper; jobId and retention scan in the helper's test |
| b3 | bolt-api satellite dispatch | five hooks | row `{ app, urlEnv, consumes, admits?, buildBody }`, shared POST, 5 s, secret; predicates in `@bigbluebam/shared`; Bulwark's gate and body as row hooks; a row with an unset `urlEnv` is skipped once at boot | hook tests against the dispatcher; `bolt-bastion-enqueues.test.mjs` |

**M0c - api contract steps:** c1 generalized `POST /internal/proposals/:id/close` (Bastion path kept as
alias); c2 optional `organization_id` on internal LLM calls with org-or-system provider scope enforced
when present (the request schema is non-strict, so a reverted api simply drops the field).

**Rehearsal per sub-step** from the clean worktree: api, worker, bolt-api, bastion-api, bursar-api,
burn-api, bulwark-api, braid-api and bond-api, each satellite booted with `BBB_RLS_ENFORCE=1`. After
M0a: everything boots; a Bastion AI compile through the shared permits; a bond-api session and API-key
smoke; rate limit keyed on the client address behind nginx (1 hop) and in a 2-hop Railway-style
chain; through the a9 row-lease bindings, one Bulwark radar sweep and one extraction claim, one Burn
ingest claim and cold reclaim, one Bursar leveling run and one Bastion evaluation run each acquire,
renew and release, and a second claimant is refused while the first holds the lease. After M0b: every satellite engine answers 2xx with nothing thrown; Burn's gate with its URL
unset logs `BURN_GATE_NOT_CONFIGURED` and passes; scheduler and Worker snapshot identical; one event
per satellite through the dispatcher. After M0c: a Bastion proposal closes via the new route; another
org's provider is refused. Then rebuild every image serially and run every satellite's smoke.
**Rollback:** each sub-step is one merge commit and reverts as one commit on `stable`; no migrations.
One promotion. **Done when** guards are green, rehearsal artifacts exist, and Bastion, Bursar, Burn,
Bulwark and Braid gates are no less green than at the start of M0.

### 12.2 Brevet milestones

| # | Milestone | Done when |
| --- | --- | --- |
| M1 | Scaffold on the shared cores; SPA shell; compose, nginx, catalog; `NOT_ROUTE_SCANNED`; Bolt-source and notifications CHECK migrations; dispatcher row | `/brevet/` serves; health 200; internal 404 through nginx; every engine name non-404 from the worker; Railway gates |
| M2 | Data model and permission chain | `db:check` 0; RLS coverage; probe 30/30/17/7/0; pool-budget test |
| M3 | Sources (watermarks, quiet period, Beacon lifecycle states), roles, profiles, setup 1-4 (incl. the search-miss switch call), review phases, tracked-source sets, expertise route, outbox and notifications | source-sync and lifecycle tests |
| M4 | Signals, classify backlog, backfill, setup 5-6 per-gap gate, gaps and K, findability notes, Beacon search misses | GILLIGAN gaps; privacy scan |
| M5 | Lessons: drafting, source visibility, validation, refusal, expert choice, review, approval, assign runs, proposal mirror, agent proposals for automation, visibility types | drafting and injection gates; story 3 |
| M6 | Learning: player, lane runners, grading rules, retakes, reviews with four-eyes, completions, required training (policy question, starter sources, lifecycle states, `mandateDueAt()`), certificates with acceptance, excuse proposals, Bastion probe (verified against Bastion's exception code) | stories 1, 2, 6, 7, 9; grading gate |
| M7 | Freshness and ramp: inline notices, hold with legal cap, pause, materiality, combined deltas, recert, ramp, due sweep | story 4 |
| M8 | Capture with publish and draft lifecycle, team trend with people floor and conditions, optional staggered waves, comparison engine, search arm | stories 5, 8 |
| M9 | MCP completion, parity, help, screenshots, marketing | story 10 |
| M10 | Launchpad merge unit, row last | story 11; `check:app-completeness` |

---

## 13. Reuse ledger

| Capability | Reuses | New in Brevet |
| --- | --- | --- |
| Auth (session, API key, org context, impersonation) | `createSatelliteAuth` (`packages/auth-core/src/satellite-plugin.ts`), a ~30-line binding like `apps/bastion-api/src/plugins/auth.ts` | none |
| Vouching guards | `createVouchingGuards({ appLabel })` and `authMethodOf` in `@bigbluebam/auth-core` (M0a a6) | none |
| Permissions | `@bigbluebam/permissions` (`httpPermissionsPlugin`), manifest, codegen and delta scripts, `assertPermissionsEnforcement` (M0a a7) | 30 `brevet.*` rows |
| Tenant isolation | `@bigbluebam/rls-connection` (`requestRlsBinding`, `reserveOrgConnection`, `releaseOrgConnection`, `assertRlsBound`, M0a a7); RLS loop with the NULLIF cast | none |
| Health, metrics, rate limit, trust proxy, logging | `@bigbluebam/service-health` (`healthCheckPlugin`, `registerGlobalRateLimit`, the Fastify options helper with `TRUST_PROXY_HOPS`, M0a a8), `@bigbluebam/logging` | none |
| Engine plumbing | `@bigbluebam/satellite-engine` (M0a): leased LLM permits with lanes (a1), budgets, run-lease refinement, slice lock, `pruneInBatches`, stop-grace wrapper (a2), outbox (a3), injection prescan (a4), Bin asset gate (a5), **row lease (a9, #443)** | lane configuration |
| Internal transport and URL resolution | `postSatelliteInternal`, `resolveSatelliteBase` (M0b b1) | none |
| Worker queues | `registerSatelliteQueue`, `addSatelliteSchedule` (M0b b2) | Brevet's queues and engines |
| Event intake | table-driven bolt-api dispatcher (M0b b3) | one row with `admits` |
| LLM access | `callInternalLlm` (`@bigbluebam/shared/internal-llm-client`), api `POST /internal/llm/chat`, org-scoped provider check (M0c c2) | prompts and output schemas |
| Visibility | `can_access`, `preflightMany` (`@bigbluebam/shared/visibility-client`) | two entity types |
| Expert finding | `expertise_for_topic` / `apps/api/src/services/expertise.service.ts` | one internal route |
| Topic trends, similar cases | `helpdesk_ticket_count_by_phrase`, `bam_task_count_by_phrase`, `helpdesk_find_similar_tickets` | none |
| Sources and their lifecycle | Beacon entries and versions, Brief documents and versions, Beacon's expiry sweep states read through a definer function | paragraph index |
| Publishing captured and starter knowledge | Beacon `POST /v1/entries/upsert` and `POST /v1/beacons/:id/publish` under the person's session | the interview, starter texts |
| HITL | `agent_proposals` (`owning_app`, `require_human_decider`, `DECIDE_IN_APP`), generalized close route (M0c c1) | none |
| Two-step confirms | `confirmTokenStore` (`apps/mcp-server/src/lib/confirm-token-store.ts`) | `BREVET_CONFIRM_ACTIONS` |
| Agent policy and audit | `registerTool` policy check, `agent_audit` | none |
| Notifications | `notifications` table, worker notification job, `NotificationsBell` | categories, wording |
| Events | `publishBoltEventChecked`, Bolt catalog and drift guard, `BOLT_SOURCES` | 12 event kinds |
| Nudges (opt-in channel post) | Bolt templates | one template |
| Certificates | Bin assets and AV scan through the shared Bin gate | none |
| Audit evidence | Bastion probes and `hr.training`; Bastion's `SHARED_VISIBILITIES` rule for the policy question | one probe |
| Policy acknowledgement | Bastion attestation (linked, never rebuilt) | none |
| Four-eyes | `users.created_by` for the effective proposer | `fourEyesDecider()` |
| Org settings write (Beacon search logging) | api `PATCH /org` (`apps/api/src/routes/org.routes.ts:72`) under the admin's session | none |
| Setup | Bastion's setup page pattern (`apps/bastion/src/pages/setup.tsx`) | Brevet's six steps |
| SPA shell | `@bigbluebam/ui`, `@bigbluebam/bureau-client`, shared session loader and test setup | pages |
| Search | `search_everything` arm pattern | one arm |
| Docs and completeness | help index builder, docs-capture recipes, `check:app-completeness` | content |
| **Considered and not reused** | Blank (checks are private, rubric-graded and per learner; Blank's public submit path is rate-capped); Qdrant (embeddings are stubs today); voice-agent (no interview flow); `v_activity_unified` (privacy, 3.2) | |

Counts: 29 tables, 30 permissions, 12 event kinds, one Bolt template.

---

## 14. Non-goals and v1.1

**Non-goals:** SCORM or xAPI packages, a course marketplace, video authoring, live classroom
scheduling, external certification bodies, performance reviews, any per-person productivity or
friction score, ranking people, policy acknowledgement (Bastion owns it), HR records (Bevy's job),
sending email or chat directly.

**v1.1:** voice capture interviews (voice-agent or a Banter call transcript); a priority-raised ticket
signal; Bam starter tasks and Book buddy sessions (`book_find_meeting_time_for_users`) in role ramps;
reading roles, locations and start dates from Bevy (D2); semantic retrieval once platform embeddings
are real; live co-review over WebSocket; making `organization_id` required on internal LLM calls (the
contract step after M0c c2); moving apps/api onto `TRUST_PROXY_HOPS` once the Railway hint is
confirmed live.

---

## 15. Decisions taken, open questions and risks

### 15.1 Decisions taken by the orchestrator

- **D1 M0 timing.** After the Bastion close-out has passed and released its gates; Brevet's first
  build step; M0a, M0b, M0c in one rebuild window. Reason: suite-wide reach, revertible pieces.
- **D2 Learner profile.** Minimal profile now; Bevy will own the record. Path: read Bevy first with
  Brevet's columns as fallback; backfill Brevet overrides into Bevy for an admin to confirm and set
  `source = 'bevy'`; later release drops `work_location`, `is_supervisor`, `started_on` under
  `drop-column-separate-release`, keeping `targeting_opt_out`.
- **D3 Legal templates.** `reviewed_on`, source URL and "This is not legal advice. Review it with your
  lawyer or adviser."; HUMAN_SETUP lists a licensing check per starter text before promotion; the
  loop does not wait.
- **D4 Staggered rollout off by default.** Small firms rarely reach a meaningful cohort; delaying half
  the team is a poor first impression; admins can turn it on.
- **D5 Leads never see who has a targeted lesson.**
- **D6 Automation.** `auto_capture` off, `auto_draft` on but gated per gap by setup step 6; both
  settings bind AI agents too (round 3).
- **D7 Beacon search-miss logging (revised in round 3).** Originally on by default; **reversed:
  default off, a missing setting means off.** Turning on the `search_missed` signal in setup step 4
  writes `settings.beacon.log_search_misses = true` through the org `PATCH` route in the admin's
  session with an audit row, and Beacon's search page shows a one-line notice while on. Reason: on by
  default created per-person tracking data in orgs that never chose Brevet.
- **D-trust (#431).** One suite-wide `TRUST_PROXY_HOPS` (compose default 1, Railway hint `2` on every
  catalog entry), `BASTION_TRUST_PROXY_HOPS` a deprecated alias, the constructor-options helper in
  service-health, apps/api held on its current setting until the Railway hint is confirmed live; no
  `BREVET_TRUST_PROXY_HOPS`.
- **D-url (satellite URLs unset).** Skip-when-unset is the shared rule; the transport throws only if
  called anyway; Burn's precheck clients use the explicit optional mode. No Helm chart exists
  (`infra/` holds livekit, nginx, postgres, railway, site; `docker-compose.multi.yml` overlays only
  board-api); HUMAN_SETUP lists the variables.
- **D-ex (excused people).** Excused counts as not completed in Bastion's probe so accepted risk flows
  through Bastion's exception process; M6 verifies against Bastion's exception code.
- **D-k (privacy floor).** k may be lowered to 3 with the inline warning "Small numbers can point at
  individuals"; default 5.
- **D-mig (migrations).** Symbolic `<tip+n>` numbering resolved at milestone start; 0365 and 0366 were
  taken by `fix/review-batch-51` (since merged into `suite-brainstorm`).

### 15.2 Open questions

None blocking. One item to watch: the team trend's people floor (at least k distinct people in each
window) will hide the trend for many lessons at the smallest firms; that is the intended privacy
trade-off, but product should watch how often lessons show only "Too few people on this topic".

### 15.3 Risks

Round-3 fixes were not re-reviewed (see the status line): the lane-runner lease (7.1), budget order
(7.3), pool arithmetic (9.1), `mandateDueAt()` (2.7) and the four-eyes rule (2.9) each carry exact
rules and tests and must be re-checked at M0 and in their milestone reviews. Also: M0's suite-wide
scope; lesson quality on thin corpora; LLM cost and grading latency on the real provider; attribution
approximations; the paragraph index as a second copy of source text; Beacon's expiry defaults moving
cited articles to re-check every ~90 days, which produces regular notifications to experts.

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

### Round 3 (31 findings: 26 accepted, 5 adapted, 0 rejected; final round)

Verification notes: every claim checked and holds. `beacon-expiry-sweep.job.ts` moves Active to
`PendingReview` at `expires_at`, archives after grace and deletes Drafts at 60 days (notice at 30);
`resolveDefaultExpiryDays` falls back to 90; `SCHEDULED_JOB_RETENTION` keeps 100 completed and 500
failed (`job-retention.ts:12-15`); Bastion's handover generation is a timestamp
(`bastion-evaluate-run.job.ts:140-144`); Burn's gates are optional by design in the worker
(`burn-precheck.ts:175-187`) and bill-api (`burn-precheck.client.ts:403,523`); Braid URL defaults exist
in the worker, bulwark-api, burn-api, bursar-api env files and the braid dispatch hook; local branch
`fix/review-batch-51` (`13d8932a`) holds 0365 and 0366; Bastion's `SHARED_VISIBILITIES` is
Organization and Public (`policies.service.ts:68-73`); `publishBoltEventChecked` sends `actorId`
outside the payload (`bolt-events.ts:172-182`); the Railway hop hint `'2'` exists only for Bastion
(`env-hints.mjs:355`). Orchestrator decisions recorded in 15.1 (D7 revised, D-trust, D-url, D-ex, D-k,
D-mig); 15.2 items 1-4 closed.

**Design**
- [design] blocker - Beacon's expiry sweep deletes starter Drafts and moves Active sources to PendingReview: **accepted**; PendingReview stays eligible, drop only at Archived/Retired/deleted, publish-by date and day-30 notice, `draft_removed` state with "Recreate it", re-check notice to experts, statuses read by `brevet_beacon_entry_state_v1`, integration test running the real sweep (1.4, 2.3, 2.5, 2.7, 4.4, 11.2).
- [design] major - `min(statutory, Bastion)` drags due dates to now; hold grace can pass the legal date: **accepted**; one `mandateDueAt()` with the exact rule (Bastion only shortens renewals, never below `A + Fmin`, ignored without a current acknowledgement, hold capped at the legal date with `late_risk`) and five unit tests (2.7).
- [design] major - A Bastion policy with a non-shared Beacon entry can become the required source: **accepted**; visibility and status returned, non-shared entries blocked, `source_not_shared` state on tightening (2.7, 4.4).
- [design] major - Excluding signal people from the expert list reveals them: **accepted**; only the chosen expert is returned, to `gap.manage` and the expert; exclusion applied to fallbacks; "no one else could" note without names (2.4, 5.1 row 17).
- [design] major - Team trend has no people floor; collection changes look like improvement: **accepted**; k distinct people per window, collection conditions stored with the baseline and compared (2.6).
- [design] major - Step 6 strands below-k gaps and can freeze nightly friction: **accepted**; per-gap gate, below-k gaps shown to the admin, `from_backfill` cleared on new signals, "Decide later", test (6.2).
- [design] major - Agents bypass the automation settings: **adapted**; capture requests by agents become proposals when `auto_capture` is off and share the 7-day limit when on; with `auto_draft` off an agent may still draft a gap an admin has confirmed (an explicit admin decision already exists), otherwise a proposal; settings reworded to name agents (2.1, 2.9, 5.1 row 19b).

**Stability**
- [stability] blocker - Deterministic lane-runner jobIds dedupe against retained completed jobs: **accepted**; `brevet_lane_runners` lease with generation, exact Acquire/Run/handover/exit rules, tick backstop, four tests (7.1).
- [stability] major - Reserving before the permit charges waiting slices: **accepted**; order permit then reserve, row creation by `INSERT ... ON CONFLICT DO NOTHING`, per-run `charged_calls` so a resumed slice never double-charges, rollback when capped, tests (7.3).
- [stability] major - Engine pool smaller than slice owners: **adapted**; lane worker concurrency 3 with handover after every run, service-wide semaphores for synchronous and control slices, engine pool 8 with the arithmetic table and a pool-budget test, rather than keeping 8 runners per lane (7, 9.1).
- [stability] major - Live-lane burst near a deadline sends grades to people and blocks interviews: **adapted**; capture turns picked first (`priority`), wait cap from submission, waited `needs_review` reversible by a later model grade until a person decides; batching several attempts per call not adopted (it couples learners' answers in one prompt) (7.2).
- [stability] major - Grade re-drive and wait cap can double-grade or loop: **accepted**; re-drive keyed on the attempt and run history, guarded writes, `resume_count < 5` (7.2).
- [stability] major - Refused `assign` upsert loses changes or fails approval: **accepted**; `ON CONFLICT ... DO UPDATE` with `rerun`, paged inserts `ON CONFLICT DO NOTHING RETURNING`, due-sweep backstop (7.4).
- [stability] minor - Outbox ordering keys unspecified: **accepted**; per kind and entity, test (7.5).
- [stability] minor - Maximum deferral misses co-editing saves; `first_dirty_at` never reset: **accepted** (2.8).

**Infrastructure**
- [infrastructure] major - Trust proxy defaults to 1 hop but Railway has 2: **accepted** per decision D-trust; one `TRUST_PROXY_HOPS`, Railway hint `2` on every entry, two-hop unit test, apps/api held (12.1 a8).
- [infrastructure] major - Engine pool arithmetic leaves out real users: **adapted** (merged with the stability pool finding); inbox POSTs and runner polls on the route pool, semaphores bound sweep and backfill service-wide, engine pool 8 (9.1).
- [infrastructure] major - Dispatcher row forwards the whole suite's save stream: **accepted**; `admits` on a Redis tracked-source set per org, rebuilt by tick, fail closed, test (8.2).
- [infrastructure] minor - "Throws when unset" conflicts with skip-when-unset; close 15.2 item 3: **accepted** per decision D-url (7, 12.1 b1, 15.1).

**Best practices**
- [best-practices] major - Throwing transport breaks Burn's optional spend gate; bill-api client missing: **accepted**; `resolveSatelliteBase(app, { optional: true })` returning `not_configured` for both gates, bill-api client listed, guard scope stated (12.1 b1).
- [best-practices] major - Default satellite URLs remain in seven places: **accepted**; every one listed and deleted, guard on `.default('http://<satellite>-api:` (12.1 b1).
- [best-practices] major - Per-app trust names, no Railway hint, wrong layer: **adapted** per decision D-trust; constructor-options helper in service-health, `BASTION_TRUST_PROXY_HOPS` alias, apps/api moves only after the hint is live (12.1 a8, 14).
- [best-practices] major - 0365 and 0366 are taken by `fix/review-batch-51`: **accepted**; symbolic `<tip+n>` numbering, migrations named in prose, local branches and worktrees checked at milestone start (4.5).
- [best-practices] minor - Bulwark's and Braid's hand-written Workers left unguarded: **accepted**; migrated in b2 under the snapshot gate, guard on satellite-prefixed queues outside the helper (12.1 b2).

**Security**
- [security] major - Events identify the person through `actorId`: **accepted**; no actor on any `brevet` event, no actor column on outbox rows, drain unit test (3.2, 7.5).
- [security] major - Lesson events, lists and search reveal below-k gap-lesson titles: **accepted**; K applied to lesson rows 10, 28, 30, 31, 32, 39, 63, 76, the search arm and `lesson.*`/`effect.*` events (2.2, 3.1, 5.1, 8.1).
- [security] major - A person can grade or approve their own mandate attempt; rubric views missed: **accepted**; reviewers excluded from their own attempts with routing and `sole_decider`, rubric views recorded per user and lesson in `brevet_rubric_views` (2.10, 5.1 rows 43-44).
- [security] major - Four-eyes counts the wrong population and agents bypass it; row 40 has no decide route: **accepted**; `fourEyesDecider()` over eligible deciders with the effective proposer via `users.created_by`, owner fallback, decide route 40b (2.9, 5.1).
- [security] major - External certificates complete with nobody checking: **accepted**; `pending_review`, second-person acceptance with four-eyes, probe counts only accepted (4.1, 5.1 row 9b, 8.4).
- [security] major - Search-miss logging on by default: **accepted**; D7 revised (default off, enabled from setup step 4 through the org route with an audit row, Beacon notice) (6.2, 8.4, 15.1).
- [security] minor - `GET /runs` leaks below-k attempt counts: **accepted**; targeted filter, k-floored totals, `scope` and `error` stripped (3.2, 5.1 row 74).

### Post-convergence (2026-11-29, no review round)

- [best-practices] #442 - The converged spec was not self-contained: **accepted**; every section that pointed at an earlier revision now carries its full text, restored from `498d0c63`, `12da8bb2` and `2ba1c060` and updated for all later changes: 4.1 (all 29 table definitions), 4.4 (source and signal function rows), 3.2 (self-route rules), 2.8 (re-anchoring and materiality), 5.5 (permission summary), 6.1 (the full pages table), 9.2-9.4 (nginx, frontend image, catalog entry and env hints), 9.6 (registration checklist), 13 (the full reuse ledger) and 14 (non-goals and v1.1). A whole-file grep for the history-pointer phrases named in #442 returns nothing. The suggested `scripts/lib` check against such pointers in `APP_DESIGN_*.md` is left to the build's convention gates.
- [best-practices] #443 - The row lease/claim primitive is hand-written in Bulwark, Burn, Bursar and Bastion, and 7.1 would have added a fifth copy: **accepted**; new M0a item a9: one `rowLease` helper in `@bigbluebam/satellite-engine` (acquire, renew, release, state, SQL fragment builders, `expires_at` and `heartbeat_at` modes), every verified copy migrated in the same merge, Bulwark's lease tests promoted to the helper's suite, and a single-source guard (12.1 a9, rehearsal step). 7.1's lane-runner lease and the run-row claim are bindings of it (`claim_token` replaces `claimed_by` on `brevet_lane_runners` and `brevet_runs`, 4.1 tables 7 and 13). Also recorded: `fix/review-batch-51` has merged 0365 and 0366, so the tip is now 0366 (4.5, D-mig).
