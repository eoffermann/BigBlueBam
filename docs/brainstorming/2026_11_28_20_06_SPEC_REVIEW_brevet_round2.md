# Brevet spec review, round 2

The same five foci re-read the round-1 rewrite (section 16 changelog) against the repo, checking that round-1 fixes hold and looking for new problems. Findings verbatim.

## Stability

- [stability] major - Grade, materiality, classification and capture-turn work has no run row or claim, so the 2-minute re-drive starts a second LLM call for work that is still queued. This is the Bulwark #426 pattern.
  - Where: 4.1 table 7 (`brevet_runs.kind` has no `grade`, `materiality` or `classify`), 7 "Recovery", 7.3.
  - Why it matters: Section 7 says every LLM engine "claims the run (fenced `slice_token`)", but grading has no run to claim; the fence is only `outcome IS NULL` on the final write. The live lane admits 1 call per org, so 30 learners finishing a session wait in line, and every attempt still waiting after 2 minutes is re-driven by `tick`. Its job id is `<id>-r<resume_count>-g<generation>`, but attempts have neither column, so if the generation changes each tick, every re-drive gets a fresh job id and a duplicate grade. Materiality and classification have the same gap.
  - Fix: (a) Add `grade`, `materiality`, `classify` and `regenerate` to `brevet_runs.kind`, scope set to the attempt, pin or section id, so the partial unique `(organization_id, kind, scope)` refuses a second run; or (b) claim columns (`grading_claimed_by`, `grading_heartbeat_at`) on `brevet_attempts`, with `tick` re-driving only claims whose heartbeat is older than the lease. Either way a deterministic job id (`brevet-grade-<attempt_id>-r<n>`) that changes only when the reaper releases the claim (copy `bastion-compile.job.ts`, whose 409 `live` ends the duplicate). Add a wait cap: a grade that cannot get a live permit within ~3 minutes goes to `needs_review`.

- [stability] major - The daily budget is checked after the call has already been paid for, and a rolled-back write refunds it.
  - Where: 4.1 table 11 (`brevet_llm_usage`), 7 "Idempotent writers".
  - Fix: Reserve before calling: `UPDATE ... SET used = used + 1 WHERE used < cap RETURNING` as its own committed statement before taking the permit and calling, with no refund on failure or a discarded result. Write the result in a separate guarded transaction. If the reserve fails, take the "spent" path in 7.3.

- [stability] major - Notifications, Bolt events and proposal closes are sent outside the transaction with no outbox, so a failed send is lost for good once its marker is set.
  - Where: 7 "Idempotent writers", 8.1, 2.4, 8.4 / 12.1 item 10.
  - Why it matters: the marker makes a failed send permanent. Bastion solved this in `apps/bastion-api/src/engine/outbox.ts` (same-transaction outbox row, ordering keys, 30 s to 6 h backoff then `dead`, 4xx dead at once (#203), delivery outside any transaction).
  - Fix: Add the outbox to the M0 consolidation: promote `engine/outbox.ts` into `@bigbluebam/satellite-engine` with parameterized kinds (`notification`, `bolt_event`, `proposal_close`). Add a `brevet_outbox` table (table 27; update 4.1.1 and the RLS coverage count) written in the same transaction as each marker, and an `outbox-drain` job on `brevet-sweep`.

- [stability] major - The source-sync watermark and dirty flag can lose edits, and a document that never stops being edited is never processed.
  - Where: 2.8, 4.1 table 12.
  - Fix: Set `last_synced_at` to the source watermark read at slice start, never `now()`. Clear with `UPDATE ... SET dirty_at = NULL WHERE dirty_at <= <slice start>`. Add a maximum deferral (process anyway once `now() - first_dirty_at > 60 min`, `first_dirty_at` set only when null). Integration test: save during processing and assert the second change is detected next tick.

- [stability] major - One 5-connection pool serves both the RLS-bound request path and the in-process async slices, which can stall heartbeats and get live runs reaped (Bastion #201).
  - Where: 9.1, 4.3, 7, 7.2.
  - Why it matters: `requestRlsBinding` reserves one connection per request under `BBB_RLS_ENFORCE=1` (`packages/rls-connection/src/request-binding.ts`); SPA polling plus up to 6 slices, sweeps and the inbox share 5 connections; heartbeats queue, the 180 s lease lapses, the reaper releases a live run. Bastion split pools (`DRIZZLE_POOL_MAX = 4` / `ENGINE_POOL_MAX = 6`, `apps/bastion-api/src/db/index.ts`).
  - Fix: Route pool ~4 and engine pool sized to live + batch + sweep + inbox concurrency plus one (~8), within the `docker-compose.yml:21` budget. Engine slices reserve per write through `reserveOrgConnection` on the engine pool; heartbeats on the engine pool. A Bastion-style `SLICE_WRITE_CUTOFF` discards a late write.

- [stability] major - Async-start polling jobs hold worker concurrency slots for their whole run, so batch work for all orgs queues behind one org's backfill or compile, and where classification runs is unspecified.
  - Where: 7 queue table, 2.2.
  - Fix: Raise polling-queue concurrency (batch 8, live 8; the leased permits are the real throttle) or split `backfill` into its own queue. Make classification a separate `classify` job on `brevet-batch`, chained from `collect-org`. Give every polling job Bastion's poll cap and re-enqueue handover (#201). State that nothing on `brevet-sweep` polls an LLM run.

- [stability] minor - Chat questions above the nightly classification cap, or past an exhausted batch budget, are dropped for good once the watermark advances.
  - Fix: Store prefilter survivors as pending rows (`classified_at NULL`), classify oldest first across nights within budget, advance the collection watermark separately, count only classified rows, show the backlog in the progress line.

- [stability] minor - Auto-assignment on approval and the recert fan-out after a delta have no specified home; inline, a large audience runs in the approval request.
  - Fix: Approval commits only the status change plus an `assign` run (new `brevet_runs.kind`, scope = lesson version). A synchronous sweep slice assigns in pages, protected by the partial unique on `(organization_id, user_id, lesson_id)` and the outbox; `tick` re-drives it.

## Design

- [design] blocker - Starter sources and published captures land in Beacon as `Draft`, which Brevet does not treat as an eligible source, so the round-1 fixes for required training and capture produce no lesson.
  - Where: 2.3, 2.5 step 5, 2.7 Adoption, 6.2 step 2, 10.1, 11.4 stories 1 and 5
  - Why it matters: `upsertEntrySchema` has no `status`; `apps/beacon-api/src/services/entry-upsert.service.ts:160` always inserts `status: 'Draft'` and defaults `visibility` to `'Project'` even with no `project_id`. Section 2.3 accepts only Active entries with Organization or Project visibility, so the setup starter article and every published capture are dropped from the index; the NY lesson refuses to `needs_knowledge` and seed story 10.1 and Playwright stories 1 and 5 cannot pass.
  - Fix: the SPA sends `visibility: 'Organization'` explicitly, then calls `POST /beacon/api/v1/beacons/:id/publish` (`apps/beacon-api/src/routes/beacon.routes.ts:309`) in the same session. Keep the "edit me" starter Draft on purpose and give the mandate a visible state "Waiting for your policy to be published in Beacon [Open it]"; start drafting when the entry becomes Active. Add `beacon.published` to the 8.2 consumed list. Integration test: upsert, publish, eligible, drafts.

- [design] major - The Bastion alignment cannot work as written: Bastion's attestation clock runs per person and per Beacon version, adoption happens before any citation exists, and spreading first due dates works against "fall due together".
  - Where: 2.7, 4.1 table 21 `bastion_policy_id`, 4.4 `brevet_bastion_policy_for_entry_v1`, 10.1
  - Why it matters: `attestedPeople` (`apps/bastion-api/src/services/policies.service.ts:159-169`) counts an attestation current only for the current `beacon_version` and within `cadence_days` of that person's own `attested_at`, and resets everyone on any new version. Alignment is keyed to a citation that does not exist at adoption. Renewal spreading is the opposite of alignment. A Bastion `cadence_days` copied onto a statutory mandate could lengthen the legal clock.
  - Fix: at adoption ask "Which policy does this teach?" from a definer listing of active `bastion_policies` and make that entry the lesson's required source. Per-person due date = `min(statutory cadence, their Bastion attestation due date)`, recomputed on attest. No spreading for Bastion-linked mandates. A policy cadence never lengthens a template's legal cadence. On a Beacon version change show the Bastion re-acknowledgement row at once and say the two clocks differ until the refresher.

- [design] major - The team trend, now the decided answer for nearly every customer, is biased toward making lessons look effective and degrades over time.
  - Where: 2.6 "Team trend", 3.4, 4.1 table 26, 2.2
  - Why it matters: it counts "the gap's" signals, but after a lesson ships new signals may form a new cluster, driving "since" to zero; windows are unequal (8 weeks before vs open-ended since); signals are deleted after 180 days so the baseline vanishes after ~4 months.
  - Fix: count by the stored `topic_query` matched against signal lexemes for the primary kind; store the "before" count at first assignment; compare equal windows (8 weeks before vs the latest 8 weeks) or a rate per 4 weeks; unit-test that resolving the gap does not change the trend.

- [design] major - Lesson cards show the team trend to every viewer, contradicting the rule that gaps below k are visible only to `gap.manage`, and skipping `effect.read`.
  - Where: 2.6, 5.1 row 28, 3.1, 5.5, 10.1
  - Fix: return `team_trend` only under `effect.read`; for lessons whose gap had fewer than k people, only to `gap.manage`. Route test against the seeded radio lesson.

- [design] major - Automatic assignment ignores source visibility: a lesson can cite a Project-visible source and be auto-assigned to role members outside that project.
  - Where: 2.3 Retrieval, 2.1, 3.1, 8.4, 5.1 row 10
  - Why it matters: Beacon `Project` visibility admits only owner, creator or project members (`apps/api/src/services/visibility.service.ts:557`); either the player leaks the paragraph or the learner gets an assignment they cannot complete (an overdue mandate they cannot clear).
  - Fix: gap, required and ramp lessons draft only from Organization-visible sources (Project sources only when the whole audience is that project's members). At assignment drop any assignee who fails `preflightMany` on any cited source and list them for the admin ("2 people can't see the source this lesson teaches from [Fix]").

- [design] major - Suppressing every check that cites a changed paragraph can leave a lesson with no gradable check, and required-training completions earned in that window count as current evidence.
  - Where: 2.8, 4.1 tables 24-25 (`excluded_anchors`), 8.4
  - Fix: if fewer than half (or none) of the checks remain gradable, hold new attempts ("This lesson is being updated; we'll tell you when it's ready") and extend open due dates by `recert_grace_days`. For mandate lessons store any completion with an excluded anchor as `outdated` until the refresher is done, and the probe treats it as not completed. Test both in 11.2.

- [design] major - The last setup step plus `auto_draft` on by default sends capture requests and targeted lessons about friction up to 90 days old before the admin has seen any of it.
  - Where: 6.2 step 5, 2.1, 2.2, 10.1
  - Fix: add setup step 6 "What we found" listing backfilled gaps at or above k (counts and labels only; below-k shown as a number), where the admin picks "Start writing lessons" or "Not a training problem" per gap; engine actions for backfilled gaps wait for it. Define the gap window as a trailing 30 days from detection.

- [design] minor - Smaller gaps: (1) split `auto_draft` into `auto_draft` and `auto_capture` (15.11 promises "ask me first"); (2) Skill gaps needs a work-queue mode and empty state when `auto_draft` is off; (3) `expertise_for_topic` (`apps/api/src/services/expertise.service.ts:6`) often names the person whose friction formed the gap, so skip the gap's signal people when choosing the expert (fall back to the admin); (4) notify a learner when a `needs_review` or async grade is decided ("Your answer was checked", title-free for targeted lessons); (5) 2.6 should say "gap lessons only" for the trend.

## Security

No blockers. Round-1 fixes verified as holding: lesson-keyed targeting, `SELF_ONLY`, session-only vouching, the `DECIDE_IN_APP` mirror (`apps/api/src/routes/proposals.routes.ts:317-349`), the internal-route 404s (`infra/nginx/nginx-with-site.conf:171`), removal of `training.digest`.

- [security] major - Gaps with fewer than k people still leak through the capture interview, auto-drafting and `capture.requested`.
  - Where: 2.1, 2.3 (worked example), 2.5 step 1, 3.1, 4.1 table 1 (`min_gap_people`), 8.1.
  - Why it matters: the engine requests a capture for any `needs_knowledge` gap and shows the expert up to five example cases with no k condition; `capture.requested` carries `gap_label` with no k gate; an auto-drafted lesson from a 2-4 person gap renders its worked example from one of those people's tickets, whose Helpdesk resolver identifies them. `min_gap_people` has no CHECK.
  - Fix: one rule "the gap is at or above k" called from every gap-derived surface. Below k: capture screen shows the label only; the writer uses only the hypothetical worked example; `capture.requested` drops `gap_label` (or is emitted only at or above k) with title-free notification wording; `CHECK (min_gap_people >= 2)`. Extend `test/privacy-routes.test.ts` to the capture and compile paths.

- [security] major - SuperUser impersonation of `GET /me/training` exposes friction that `GET /me/friction` refuses.
  - Where: 3.2, 5.1 rows 1 and 4, 5.2.
  - Why it matters: impersonation (`packages/auth-core/src/satellite-plugin.ts:332-345`) rides the SuperUser's session cookie, so the list includes `why.summary`, `why.refs` and every targeted lesson.
  - Fix: under `request.isImpersonating`, rows 1 and 4 refuse (NI like row 2) or omit `why` and filter out targeted rows. Route test for impersonated `GET /me/training`.

- [security] major - Per-person required-training events reach any member through Bolt.
  - Where: 8.1 (`assignment.created`, `assignment.due_soon`, `assignment.overdue`, `training.completed`, `certification.outdated`, `certification.expired`, all with `user_id`).
  - Why it matters: `bolt.automation.create` is a member default (`infra/postgres/migrations/0145_permissions_seed_actions.sql:760`; 0156/0157 do not deny it) and rules are org-level. Burn's catalog shapes payloads around this (`apps/bolt-api/src/services/event-catalog.ts:3339-3343`).
  - Fix: follow Burn: per-person events carry `assignment_id` and `mandate_id`, no `user_id` or title; an action needing the person resolves it through a permissioned Brevet read. Catalog test: no `brevet` payload contains `user_id` unless on an explicit allowlist with a reason.

- [security] major - Project-scoped Beacon and Brief knowledge is taught to org-wide audiences.
  - Where: 2.3, 2.1, 5.1 rows 10, 28, 30, 76, 8.4.
  - Fix: auto-drafts cite only Organization-visibility sources; a lesson citing any Project source gets an audience limited to people passing `preflightMany` on every cited source; rows 10, 28, 30, 76 apply the 8.4 rule; `POST /assignments` and auto-assign skip and count people who fail it; add to the 11.2 privacy tests. (Same issue as the design reviewer's source-visibility finding.)

- [security] major - Compliance-changing decisions have no four-eyes rule.
  - Where: 2.8, 2.9, 5.1 rows 50, 51, 58, 59, 40, 5.5.
  - Why it matters: an admin can file an excuse for themselves and decide it in their own session; mandate retirement and "does not matter" can be proposed and decided by one person.
  - Fix: the decide service refuses when the decider is the subject or the proposer whenever the org has more than two humans; otherwise fall back to the org owner and record `sole_decider` in the audit and the probe's cited refs. Same for rows 51, 59, 40. Route tests.

- [security] minor - `POST /assignments` is an oracle for who holds a targeted lesson (409 vs no-op on the partial unique; row 47 lists who was created; row 46 has no stated k-floor). Fix: targeted lessons accept only role/audience assignment and return an identical aggregate response; refuse PATCH/cancel by id on targeted assignments except by the system; row 46 uses the same combined k-floored count as row 45; specify the sibling set for the differencing guard.

- [security] minor - Draft edits by non-experts are labelled `expert_statement`. Fix: only the named expert in a session may save an uncited sentence; others' edits must carry valid quotes or are dropped; record author per sentence and criterion and highlight non-expert edits; rubric criteria must cite a pin.

- [security] minor - Rubric access, the grading carve-out and certificate ownership weaken compliance evidence. Fix: withhold rubrics from anyone with an open assignment on that lesson (attempts after viewing go to `needs_review`); apply prescan-hit-to-person to every mandate lesson, not only `bastion_tag` ones; `POST /me/certificates` requires uploader = caller and a unique `(organization_id, mandate_id, certificate_sha256)`; the row-71 provider check keeps Bastion's `organization_id IS NULL` on the `system` arm (`apps/bastion-api/src/services/settings.service.ts:150-152`); exclude `targeting_opt_out` from the `GET /people` and `PATCH /people/:user_id` schemas.

## Best practices

No blockers.

- [best-practices] major - M0 item 1's "no default host, throws on an unset URL" breaks every Bursar call on a compose stack.
  - Where: 12.1 item 1; 9.1
  - Why it matters: `docker-compose.yml` never sets `BURSAR_API_INTERNAL_URL` on the worker (lines 296-308) or bolt-api (662-671); Bursar works only via code defaults (`apps/bolt-api/src/env.ts:32`, `apps/worker/src/jobs/bursar-shared.ts:11`). Bolt-api and the worker also default Bulwark, Burn and Braid. A throw is not a 404, so the rehearsal may miss it.
  - Fix: add `BURSAR_API_INTERNAL_URL` to worker and bolt-api in compose and check `env-hints.mjs:301` propagates it on Railway; delete the `.default(...)` URLs in bolt-api's and the worker's `env.ts` in the same commit; rehearsal passes only when every satellite engine answers 2xx with nothing thrown.

- [best-practices] major - M0 item 1 does not list every copy of the transport, and its proposed guard would fail on files outside M0.
  - Where: 12.1 item 1
  - Why it matters: hand-built `/v1/internal` fetches also exist in `apps/worker/src/jobs/braid-proposal-reconcile.job.ts:41,59`, `apps/worker/src/lib/burn-precheck.ts:103,204`, and `apps/{bulwark,burn,bursar}-api/src/lib/braid-resolve.client.ts`. A guard on any `*_API_INTERNAL_URL` also matches `BOOK_`, `BENCH_` and `BBB_API_INTERNAL_URL` (non-satellite bases).
  - Fix: list and migrate the extra copies or name them deferred; scope the guard to `BASTION|BULWARK|BURN|BURSAR|BRAID|BREVET_API_INTERNAL_URL` with an explicit allowlist for BBB, BENCH and BOOK.

- [best-practices] major - The M0 item 9 dispatcher row (app id, URL env, predicate) cannot express what the existing hooks do.
  - Where: 12.1 item 9; 8.2
  - Why it matters: `bulwark-dispatch-hook.ts` has an async per-org Redis gate (`bulwark:bindings:<org>`, fail-open) and its own body (`scope_fields` from `SCOPE_PATHS`, `trigger_at`, `source_idempotency_key`); Burn and Bursar have their own bodies; only `bastionConsumesEvent` lives in `@bigbluebam/shared` (`packages/shared/src/schemas/bastion.ts:921`).
  - Fix: row = `{ app, urlEnv, consumes(source, type, payload), admits?(redis, event): Promise<boolean>, buildBody(event) }` with a shared POST, 5 s timeout and secret check; move all five predicates into `@bigbluebam/shared`; Bulwark's gate and body mapper as explicit row hooks; keep `bolt-bastion-enqueues.test.mjs` passing.

- [best-practices] major - The M0 item 8 signature neither unifies the three existing helpers nor fits Brevet's queue design.
  - Where: 12.1 item 8; 7
  - Why it matters: `registerBurnSweep` (worker.ts:2555) takes a nullable schedule and concurrency, `registerBursarSweep` (2675) a limiter, `registerBastionSweep` (2733) alone sets `tz: 'UTC'`; each has its own job options; each builds one Worker per queue. Brevet needs ten schedulers on one queue with one Worker switching on `job.name`. The snapshot gate compares only ids and patterns.
  - Fix: two calls, `registerSatelliteQueue(app, queue, handlers: Record<jobName, fn>, { concurrency, limiter })` and `addSatelliteSchedule(queue, { id, pattern, tz?, name, opts })`, `tz` optional; extend the snapshot to the full `upsertJobScheduler` arguments and each Worker's concurrency and limiter; move the jobId / `SCHEDULED_JOB_RETENTION` scan (worker.ts comment at 2711, `src/lib/bastion-jobs.test.ts`) into the shared helper's test.

- [best-practices] major - M0 is too large to revert as one unit, and item 12 is Brevet product scope rather than consolidation.
  - Where: 12.1, item 12; 15.10
  - Fix: one rebuild window, three ordered revertible merges: M0a package extractions with no behaviour change (items 3-7), M0b worker and bolt wiring (1, 8, 9), M0c api contract steps (10, 11), each with its own rehearsal check, then one promotion. Move item 12 to M1. Drop the "after fix/review-batch-50 is merged" precondition (already merged at `bb39b3ae`).

- [best-practices] major - Several GET routes and their MCP read tools are gated by write actions, so read-scoped API keys are always refused.
  - Where: 5.1 rows 17, 20, 21, 26, 41, 43, 55; 5.5
  - Why it matters: `packages/permissions/src/resolver.ts:204` denies a `read` key any non-`is_read` action (tools `brevet_suggest_experts`, `brevet_list_captures`, `brevet_get_capture`, `brevet_capture_markdown`, `brevet_lesson_feedback`, `brevet_list_reviews`, `brevet_required_starter_source`). Bastion uses dedicated read actions (`bastion.evidence.read_detail`, `read_restricted`).
  - Fix: add `is_read` actions (`brevet.capture.read`, `brevet.review.read`, `brevet.feedback.read`, `brevet.required.read_source`), keep the service-layer expert check behind them, recount 5.5 and 4.6, and add the inverse route test (a GET route must use an `is_read` action or be on a short allowlist with a reason).

- [best-practices] minor - M0 item 3 would create a second home for the LLM error classes, which already live in `@bigbluebam/shared/internal-llm-client` (#283); Bastion's and Bursar's `llm-errors.ts` only re-export (Bursar adds `LlmMalformedError`). Fix: take them out of item 3; add a malformed-output class to shared if needed.

- [best-practices] minor - M0 item 7 uses the wrong name (`assertPermissionsEnforcement`, with per-app `*_PERMISSIONS_MODE` / `*_ON_UNKNOWN`) and all three `assert-rls-bound.ts` import the app's Drizzle `db`, which rls-connection cannot. Fix: `assertPermissionsEnforcement(resolved, onUnknown, { appLabel })` in permissions; `readRlsBackstopStatus(execute)` / `assertRlsBound({ execute, logger, appLabel })` in rls-connection with the query injected (like `sqlApiKeyStore`); guard on `src/boot/assert-(permissions-enforce|rls-bound).ts` and local definitions of the exported names.

- [best-practices] minor - 11.5 omits root `check:*` gates `pnpm test:scripts` does not run: `check:internal-secret-guard` (M1), `check:dockerfile-chown` (M1), `check:no-coerce-boolean` (M1), `check:permission-catalog` (M2), `check:mcp-tool-schemas` (M10), `docs:readme:check` and `docs:manual:check` (M10). Fix: add each at the milestone that first trips it.

## Infrastructure

No blockers. Verified holding: proxy buckets per `X-Internal-Service` (`internal-llm.routes.ts:251`) so `brevet` and `brevet-live` each get cap 4 and 120/min; ports 4025/3025 unused; tip still 0364 with no remote branch using 0365-0379; 0185 is the latest `notifications_source_app_check`; `MCP_SERVICE_URL_VARS` derives mcp-server `needs`; stop grace 60 + 5 + 5 = 70 s within 75 s; `yjs_last_saved_at` exists (`beacon-entries.ts:80`); the nginx internal deny regex covers `/brevet/api/v1/internal/*` (`nginx-with-site.conf:171`); Railway watch patterns derive from Dockerfile COPY lines.

- [infrastructure] major - The write pool of 5 is smaller than Brevet's own steady demand, repeating the pool-sizing mistake Bastion fixed (#201). (Same root as the stability pool finding.) Fix: copy Bastion's `apps/bastion-api/src/db/index.ts:6-23` shape (drizzle pool for routes, a separate engine client, needed because drizzle's postgres-js serializers break raw tagged-template SQL binding Dates and objects), engine pool sized above the worker's total Brevet concurrency plus sweeps with the arithmetic written in the spec; worker `brevet-*` concurrency env-driven and sized against replicas; restate the total against `max_connections=200`.

- [infrastructure] major - The M0 `registerSatelliteSweep` core cannot express the consolidated `brevet-sweep` queue, and that queue can stall the jobs that recover it. One Worker and one scheduler per call with job name `run` means 10 Workers (effective concurrency 10) and `job.name` dispatch never matches; a concurrency-1 queue puts `run-reaper`, `tick` and the every-minute `inbox-drain` behind `collect-org` slices. Fix: `registerSatelliteSweep(app, queue, fn, { schedules: [{ id, pattern, name }], concurrency })` (one Worker, many `upsertJobScheduler`), byte-identical snapshot for existing callers; never poll an LLM run on `brevet-sweep` (classification enqueues onto `brevet-batch`); `run-reaper` and `tick` on their own queue or every `brevet-sweep` job capped at a 25 s slice. (Overlaps the best-practices M0 item 8 finding.)

- [infrastructure] major - Worker jobs that poll for hours hold scarce worker slots, so one org can starve every other org. `bastion-compile.job.ts` polls every 15 s for up to 960 polls (4 h); a backfill plus a compile fill `brevet-batch`; four grades from one org hold all `brevet-live` slots while three wait for that org's single permit. Fix: worker concurrency well above permit counts (polling is cheap), or one active job per org per lane (deterministic per-org jobId, tick re-drives the rest); `backfill` on its own queue; a starvation test (org A has 6 queued grades, org B's grade starts within one poll).

- [infrastructure] major - The Beacon search-miss definition will log Beacon's own count queries and keystrokes as misses. The SPA sends a debounced count-only `POST /search` with `top_k: 0` (`apps/beacon/src/hooks/use-search.ts:89-108`); every real search is sent twice; `tag_expansion` is seeded from stub semantic hits (`search.service.ts:190-208`); MCP callers can disable `include_fulltext_fallback` (`beacon-tools.ts:358`). 4.5 puts 0367 at M2 but 8.4 at M4. Fix: log only when `top_k > 0`, fulltext enabled, caller is a human session, and no result has the `fulltext` source (drop `tag_expansion`); dedupe per `(user_id, query_norm)` over 10 minutes; prune with `pruneInBatches`; one milestone for 0367.

- [infrastructure] major - On Railway, `BREVET_API_INTERNAL_URL` will never reach the existing worker or bolt-api: `buildPropagatedVariables` (`scripts/deploy/shared/railway-orchestrator.mjs:234`) propagates only variables listed in the target's own `env.required`/`env.optional`. Fix: add `BREVET_API_INTERNAL_URL` to `env.optional` on the `worker` and `bolt-api` entries in `services.mjs` at M1 and to the 9.6 checklist; until the dispatcher row lands, the worker skips registering Brevet sweeps (one log line) when the URL is unset.

- [infrastructure] major - The M0 rehearsal does not build the services M0 actually changes (items 4, 5, 7 rewrite bursar-api and burn-api; item 6 changes auth-core in every satellite). A wrong boot-invariant move makes burn-api, bill-api's spend gate, refuse to boot, first seen in the suite-wide rebuild. No rollback story. Fix: add bursar-api, burn-api and bulwark-api to the rehearsal build, boot each with `BBB_RLS_ENFORCE=1`; add one auth-core-only satellite (e.g. bond-api) with a session and API-key smoke; state the rollback (0365/0366 additive and stay; code rolls back as one revert commit on `stable`).

- [infrastructure] major - The global rate limit keys on nginx's address, so every learner shares one 100/min bucket per replica. `registerGlobalRateLimit` keys on `request.ip`; satellites without `trustProxy` see nginx's IP. Bastion fixed it with `BASTION_TRUST_PROXY_HOPS` (`apps/bastion-api/src/lib/trust-proxy.ts`). Fix: promote `resolveTrustProxy` into `@bigbluebam/service-health` with a single-source guard; wire `BREVET_TRUST_PROXY_HOPS` (default 1) through compose, catalog and env hints, or key on the session user id; exempt valid internal-secret callers through `allowList`. **Orchestrator note:** this is a pre-existing platform defect (23 of 25 satellites set no `trustProxy`; apps/api uses spoofable `trustProxy: true`), filed as #431 and to be fixed suite-wide, not only for Brevet.

- [infrastructure] minor - (1) The stop-grace core already lives in `@bigbluebam/shared` (`packages/shared/src/stop-grace.ts`, used by `apps/api/src/server.ts`); promote only Bastion's wrapper as `stopGraceProblemFor({ llmTimeoutMs, engineTimeoutMs, envName })`, and include the HTTP-close budget (`stopGraceNeededMs(ENGINE_TIMEOUT_MS, llmCallDrainMs(...))`). (2) Comparing the source watermark against `last_synced_at` (a sync-time clock) misses a save whose JS `now` predates a sync that read before it committed; store a per-source observed `seen_watermark` and compare against it with a small overlap.

## Round 2 tally

1 blocker (design) and 29 majors across the five foci (several overlap: pool sizing, sweep-queue shape, Project-source visibility). Not converged; a round-3 fold-in and review follow.

## Stability round-1 verification

Round-1 fixes verified as holding: transaction-scoped advisory locks only (no #425 repeat); the slice lock matches Bastion's with the Postgres `slice_token` as the fence; `scripts/lib/worker-internal-routes.test.mjs` exists for the shared transport to extend; two lanes of 2 under separate `service` values fit the proxy's cap of 4 per service; signals keyed on the event id with overlapping watermarks.
