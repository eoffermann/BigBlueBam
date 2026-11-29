# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

BigBlueBam is a web-based, multi-user Kanban project planning tool with sprint-based task management. It supports multiple concurrent projects with fully configurable phases, task states, custom fields, and carry-forward mechanics. Target audience is small-to-medium teams (2-50 users).

The authoritative design specification is `docs/reference/BigBlueBam_Design_Document.md` (with the `_v1_Addendum.md` sibling for post-v1 additions). Consult it for detailed data models, API contracts, MCP tool schemas, animation specs, and UI layouts.

## Tech Stack

**Frontend (SPA):** React 19, Motion (v11+, formerly Framer Motion), TanStack Query v5, Zustand, dnd-kit, TailwindCSS v4, Radix UI, Tiptap (rich text), React Hook Form + Zod

**API:** Node.js 22 LTS, Fastify v5, Drizzle ORM, Zod (shared validation schemas with client), Socket.IO or native WebSocket + Redis PubSub, BullMQ

**Data:** PostgreSQL 16 (RLS, JSONB custom fields, partitioned activity log), Redis 7 (sessions, cache, pubsub, queues), MinIO/S3 (attachments), Qdrant (vector search for Beacon, Brief, and Bond semantic retrieval)

**MCP Server:** `@modelcontextprotocol/sdk`, Streamable HTTP + SSE + stdio transports, runs as sidecar container on internal :3001, exposed at `/mcp/` via nginx on port 80

## Architecture

Monorepo managed with **Turborepo** and **pnpm workspaces**.

```
apps/
  api/              Fastify REST API + WebSocket server (internal :4000, proxied at /b3/api/). 40 route files, 38 Drizzle schema modules, ~119 source files.
  frontend/         React SPA served by nginx at /b3/ (port 80). ~87 source files, 8+ pages, command palette, keyboard shortcuts.
  banter-api/       Banter Fastify REST API + WebSocket (internal :4002, proxied at /banter/api/). 17 route files, 19 schema modules, ~60 source files.
  banter/           Banter React SPA served by nginx at /banter/. ~46 source files, 7 pages.
  mcp-server/       MCP protocol server (internal :3001, proxied at /mcp/). 952 tools across 55 modules (128 Bam core + 80 Banter + 69 Bond + 67 Bastion + 48 Brief + 47 Bill + 40 Board + 38 Blip + 38 Beacon + 37 Bureau + 36 Blueprint + 32 Bench + 30 Bearing + 28 Blast + 26 Bolt + 25 Book + 20 Blank + 20 Bursar + 19 Bin + 18 Burn + 16 Basis + 16 Bulwark + 14 Bay + 13 Braid + 11 Helpdesk + 36 cross-cutting platform: agent identity/audit/heartbeat, agent policies, outbound webhooks, proposals, visibility preflight, unified activity, cross-app search, fuzzy resolvers, composite views, entity links, attachments, bolt observability, dedupe, phrase counts, expertise, pattern subscriptions, ingest fingerprint; these counts are generated, run `pnpm docs:catalog`). Also hosts an internal POST /tools/call route for server-to-server invocations (Wave 0.2). confirm_action tokens are Redis-backed (mcp:confirm_token:<token> with PX TTL) with a graceful in-process fallback; the TTL is dynamic (5 min for human approvers, 60 s for agent-to-agent chains) and the register-tool wrapper enforces the §15 agent_policies kill switch + allowlist check on every service-account invocation.
  worker/           BullMQ background job processor (no exposed port). ~54 queue workers + 28 scheduled (repeatable) jobs in apps/worker/src/worker.ts (representative, not exhaustive: email, notification, export, sprint-close; banter-transcription/scheduled-post/feed-fanin; bond-stale-deals/bulk-score; beacon-expiry-sweep/vector-sync; bearing-digest/recompute/snapshot/watcher-notify; blast-send; bolt-execute/schedule-tick/execution-cleanup; helpdesk-task-create/sla-monitor/email-notify; bench-mv-refresh/report-deliver; bill-pdf-generate/email-send/overdue-reminder/recurring-generate; brief-embed/snapshot/export/cleanup; blank-confirmation-email/file-process; board-thumbnail; bin-av-scan/bin-transcode; blip-ingest/field-index/partition-provision/retention-sweep/timelapse/watch-eval/export-jsonl; the bureau suite presence-reap/chat-expiry/summon-fanout/knock-timeout/booking-activate/booking-release/analytics-rollup; agent-webhook-dispatch/dlq; livekit-ip-drift). NOTE: Bay does no background processing (no bay-* worker).
  helpdesk-api/     Helpdesk Fastify API (internal :4001, proxied at /helpdesk/api/). 6 route files, 12 schema modules.
  helpdesk/         Helpdesk React SPA served by nginx at /helpdesk/.
  beacon-api/       Beacon Fastify API + WebSocket (internal :4004, proxied at /beacon/api/, realtime at /beacon/ws). 9 route files, 12 schema modules. Knowledge base, search, graph, policies, and T4 real-time co-editing of article bodies (Yjs over /beacon/ws; persisted to beacon_entries.yjs_state, materialized back to body_markdown).
  beacon/           Beacon React SPA served by nginx at /beacon/. Knowledge home, graph explorer, editor.
  brief-api/        Brief Fastify REST API + WebSocket (internal :4005, proxied at /brief/api/). 9 route files, 10 schema modules.
  brief/            Brief React SPA served by nginx at /brief/.
  bolt-api/         Bolt Fastify REST API (internal :4006, proxied at /bolt/api/). 6 route files, 9 schema modules. Workflow automation engine, rules, executions.
  bolt/             Bolt React SPA served by nginx at /bolt/. Visual rule builder, execution log, templates.
  bearing-api/      Bearing Fastify API (internal :4007, proxied at /bearing/api/). 4 route files, 9 schema modules. Goals, key results, progress, reporting.
  bearing/          Bearing React SPA served by nginx at /bearing/. Goal dashboard, timeline, detail views.
  board-api/        Board Fastify REST API + WebSocket (internal :4008, proxied at /board/api/). 9 route files, 10 schema modules. Whiteboard rooms, shapes, assets, conferencing.
  board/            Board React SPA served by nginx at /board/. Infinite canvas, real-time collaboration, audio conferencing.
  bond-api/         Bond Fastify REST API (internal :4009, proxied at /bond/api/). 9 route files, 14 schema modules. Contacts, companies, deals, pipeline, activities, notes.
  bond/             Bond React SPA served by nginx at /bond/. Pipeline board, contact/company detail, deal tracking.
  blast-api/        Blast Fastify REST API (internal :4010, proxied at /blast/api/). 7 route files, 9 schema modules. Email campaigns, templates, segments, tracking, analytics.
  blast/            Blast React SPA served by nginx at /blast/. Campaign manager, template editor, segment builder, analytics dashboard.
  bench-api/        Bench Fastify REST API (internal :4011, proxied at /bench/api/). 4 route files, 7 schema modules. Dashboards, widgets, query execution, scheduled reports, materialized views.
  bench/            Bench React SPA served by nginx at /bench/. Dashboard list, canvas editor, widget wizard, ad-hoc explorer, reports, settings.
  book-api/         Book Fastify REST API (internal :4012, proxied at /book/api/). 8 route files, 10 schema modules. Scheduling, public booking pages, event management.
  book/             Book React SPA served by nginx at /book/.
  blank-api/        Blank Fastify REST API (internal :4013, proxied at /blank/api/). 4 route files, 5 schema modules. Forms, submissions, conditional logic routing.
  blank/            Blank React SPA served by nginx at /blank/.
  bill-api/         Bill Fastify REST API (internal :4014, proxied at /bill/api/). 8 route files, 11 schema modules. Invoicing, expenses, PDF generation, recurring billing.
  bill/             Bill React SPA served by nginx at /bill/.
  blueprint-api/    Blueprint Fastify REST API + WebSocket (internal :4015, proxied at /blueprint/api/). 4 route files, 8 schema modules, 19 endpoints. Structured-diagram product: typed graph nodes + edges, ELK auto-layout, versions, anchored comments, collaborators, Mermaid import/export, cross-product entity references.
  blueprint/        Blueprint React SPA served by nginx at /blueprint/. Diagram list + editor with React Flow canvas, shape palette, inspector, toolbar.
  bureau-api/       Bureau Fastify REST API + WebSocket (internal :4015, proxied at /bureau/api/, realtime at /bureau/ws). 15 route files, 2 schema modules. Virtual floors, rooms, presence aggregation, knocks, summons (teleport), LiveKit token minting, and the WS hub. NOTE: deliberately shares port number 4015 with blueprint-api as a distinct container (nginx routes by upstream hostname, not port).
  bureau/           Bureau React SPA served by nginx at /bureau/.
  bin-api/          Bin Fastify REST API + WebSocket (internal :4016, proxied at /bin/api/, realtime at /bin/ws). 4 route files, 4 schema modules. DAM / object-storage backbone + structured-data editor; writes bytes straight to MinIO/S3 via @bigbluebam/storage. Does NOT emit Bolt events.
  bin/              Bin React SPA served by nginx at /bin/.
  bay-api/          Bay Fastify REST API + WebSocket (internal :4017, proxied at /bay/api/, realtime at /bay/ws). 6 route files, 6 schema modules. Media review & approval (annotations, decisions) with public token-gated guest links. A guest opens `/bay/r#<token>` (the 48-hex token sits in the URL fragment, so it never reaches a server log or a Referer header); the SPA sends it in the `X-Bay-Review-Token` header to `GET /bay/api/v1/public/review` and `POST /bay/api/v1/public/review/comments`, and media streams from `GET /bay/api/v1/public/review/media?ticket=` with a short-lived ticket. The token is the sole credential (no session auth) and is stored only as a SHA-256 (`bay_review_links.token_hash`), so a link is shown once at mint time and cannot be re-displayed. needs bin-api + minio.
  bay/              Bay React SPA served by nginx at /bay/.
  blip-api/         Blip Fastify REST API + WebSocket + ingest (internal :4018, proxied at /blip/api/, realtime at /blip/ws, ingest at /blip/ingest/). 12 route files, 12 schema modules. App telemetry / log-ingest & observability: bearer-token ingest, live streaming log viewer, saved views + field indexing, watches/alerts (throttled Bolt events), transform pipelines, retention policies, timelapse, and scheduled reports. Screen-capture/export bytes live in Bin.
  blip/             Blip React SPA served by nginx at /blip/.
  basis-api/        Basis Fastify REST API (internal :4019, proxied at /basis/api/, realtime at /basis/ws). Governed metric layer: define a business metric once (owner, immutable version lineage, certification state), read it everywhere, and an AI core that decomposes why a certified metric moved (deterministic drivers + per-viewer access-scoped correlation). Runs governed queries server-to-server via a new bench-api internal query route; does NOT render charts (Bench) or own source data. Added on the suite-brainstorm branch.
  basis/            Basis React SPA served by nginx at /basis/.
  braid-api/        Braid Fastify REST API + WebSocket (internal :4020, proxied at /braid/api/, realtime at /braid/ws). Identity-resolution / golden-record customer-data platform: an AI engine clusters person-and-company rows across Bond, Bill, and Book into one confidence-scored golden profile per real-world person or company, with an evidence trail and human-in-the-loop merge review. Flagship braid_resolve(entity) returns a stable golden id for any app record. Reads source data via the shared DB; never owns or edits source rows. Added on the suite-brainstorm branch.
  braid/            Braid React SPA served by nginx at /braid/. Profile catalog, golden-profile detail with cross-app timeline, merge review queue, survivorship rules, settings.
  bulwark-api/      Bulwark Fastify REST API + WebSocket (internal :4021, proxied at /bulwark/api/, realtime at /bulwark/ws). AI contract-obligation monitor: extracts a typed, clause-cited obligation ledger from executed contracts (Bin assets, via the internal llm-provider), binds each obligation to a Bolt event pattern plus a manual-trigger affordance, and fires timezone-anchored notice deadlines against reality as it is logged. Drafts notices/compliance chases into the shared agent_proposals HITL queue; never sends unattended. Reads source data (Bin/Bond/Bill) via the shared DB; never owns or edits source rows. Added on the suite-brainstorm branch.
  bulwark/          Bulwark React SPA served by nginx at /bulwark/. Obligation ledger per job, deadline radar, drafted-notice review queue, vendor compliance matrix, settings.
  burn-api/         Burn Fastify REST API + WebSocket (internal :4022, proxied at /burn/api/, realtime at /burn/ws). AI contract-scope & margin monitor and the flagship bill-api spend gate: reads the signed SOW (a Bin asset) into a clause-cited deliverable ledger with priced envelopes, continuously attributes every logged unit of work to a Braid-resolved client in dollars (with an explicit `unscoped` bucket that is the product), and runs a deterministic, circuit-broken `burn_precheck` in front of bill-api's money-out paths before a never-in-scope charge posts. Delegates cost/bill rate resolution to bill-api's POST /internal/rates/resolve; never issues an invoice. Per-action permission enforcement is a hardcoded fail-closed boot invariant, not an env setting. Reads source data (Bin/Bond/Bill/Braid) via the shared DB; never owns or edits source rows. Added on the suite-brainstorm branch.
  burn/             Burn React SPA served by nginx at /burn/. Portfolio Board, three-bucket unscoped queue, deliverable burn-down, gate console, variance & change-order inbox, cost rates, rules, settings.
  bursar-api/       Bursar Fastify REST API + WebSocket (internal :4023, proxied at /bursar/api/, realtime at /bursar/ws). AI procurement leveling & spend-baseline monitor: derives a cited scope tree ("the ruler") from an RFP, normalizes competing vendor offers into a leveled coverage matrix that surfaces what each bid is silent about (the absence engine, with cumulative anti-blanket caps), freezes the awarded offer into an immutable clause-cited baseline, then watches observed spend (from Bill expenses, via the internal event inbox) for price drift, out-of-scope charges, unbaselined vendors, and renewal cliffs. Advisory only: the scope-gap gate never blocks a payment. Reads source data (Bin/Bond/Bill/Braid) via the shared DB; never owns or edits source rows. Per-action permission enforcement is a hardcoded fail-closed boot invariant, not an env setting. Added on the suite-brainstorm branch.
  bursar/           Bursar React SPA served by nginx at /bursar/. Vendor Portfolio (no-award-on-file is a first-class column), request Scope Tree editor with rival-promotion queue, the Leveling Matrix, the §4.7 Exclusion Diff, vendor detail with frozen baseline, Mismatch Inbox, Renewal Radar, HITL Review Queue, settings.
  bastion-api/      Bastion Fastify REST API (internal :4024, proxied at /bastion/api/; /bastion/api/v1/internal/* is denied at nginx). 16 route files, 37 schema modules. Continuous compliance readiness for SOC 2 and ISO 27001: a shared control library crosswalked to both frameworks, compiled (deterministically or AI-tailored) into assertions that 20 probe modules evaluate nightly against what actually happened in the suite, with every result written to a hash-chained evidence ledger sealed daily (Ed25519) and stored in its own bucket. Ranks the controls nothing can prove yet, drafts fixes as Bam tasks through the shared approval queue, tracks exceptions, policies and attestation, autofills security questionnaires from cited evidence, and shares a token-gated auditor room and a verifiable audit packet. Vouching acts (confirm, attest, decide, approve, room create/revoke) require a cookie session and refuse impersonation, so no API key can perform them. Reads source data via definer functions on the shared DB; never owns or edits source rows. Added on the suite-brainstorm branch.
  bastion/          Bastion React SPA served by nginx at /bastion/. Readiness, setup wizard, Controls and control detail, Evidence map, Evidence locker, What to fix first, Review queue, Policies and Policies to read, Questionnaires, Sharing, Settings, and the public auditor room at /bastion/room.
  voice-agent/      AI voice agent (Python/FastAPI, internal :4003). LiveKit Agents SDK, STT/TTS pipeline (placeholder).
  integration-tests/  Cross-app integration harness (Wave 3). Vitest runner + mock service clients exercising cross-app event flows.
  e2e/              Playwright end-to-end suite.
packages/
  shared/           Shared Zod schemas, types, constants, and the canonical publishBoltEvent helper (@bigbluebam/shared).
  ui/               Shared React component library (@bigbluebam/ui).
  logging/          Structured pino logger factory shared across every Node service (@bigbluebam/logging, added Wave 1.A).
  service-health/   Shared health plugin used by every Fastify service. Registers exactly `/health` (liveness), `/health/ready` (readiness), and `/metrics`. There is NO `/healthz` and NO `/readyz` anywhere in the platform, and every deploy catalog entry sets `healthcheck: '/health'` - a service configured against `/readyz` never reports healthy, blocks anything with `depends_on: condition: service_healthy`, and on Railway reproduces the recorded healthcheck-loop failure (@bigbluebam/service-health, added Wave 1.A).
  db-stubs/         Shared Drizzle stubs and helpers for tests and isolated DB bootstraps (@bigbluebam/db-stubs, added Wave 1.A).
  livekit-tokens/   LiveKit access-token minting shared by board-api and voice-agent callers (@bigbluebam/livekit-tokens, added Wave 1.A).
  storage/          Pluggable storage-driver substrate (S3/MinIO) shared by api, bin-api, bay-api, worker; consolidates the previously-triplicated MinIO clients. Exposes put/getStream/getRange/stat/delete/list/copyTo + presignGet/presignPut. The per-org provider "binding" is designed but not yet implemented (single bootstrap driver, binding_id null). (@bigbluebam/storage).
  auth-core/        The one rule for authentication and authorization basics in every Fastify service (@bigbluebam/auth-core). (1) Key verification: verifyApiKeyToken finds a key by its high-entropy lookup id (api_keys.key_lookup = apiKeyLookup(token), hex SHA-256 of the full token; migration 0345, #353), one row and one Argon2id verify; a legacy key with no lookup id is found by its 8-char prefix with at most MAX_VERIFY_CANDIDATES = 3 verifies per request for any prefix (including the shared bbam_svc bucket, #40) and is given its lookup id on first successful use; expiry and rotation grace via isApiKeyUsable. DB-driver agnostic: each service passes its own drizzle `sql` tag, `db.execute` and argon2 to sqlApiKeyStore. (2) Org context: resolveOrgContext + sqlOrgContextStore (org-context.ts, #350) is the one org-membership resolution every service uses (X-Org-Id via requestedOrgIdFromHeader, the 0311 identity functions, OrgMembershipError); plus the P2-8 key org pin (resolveKeyOrgPin/applyKeyOrgPin). (3) Scope gates: requireScope/scopeDecision/scopeForMethod/orgAdminSurfaceDecision (sessions need an org-admin role for 'admin'; keys need the scope AND, for human holders, a current org-admin role), ORG_ADMIN_ROLES, keyRoleCapApplies, scopeAtLeast. (4) Project restriction (key-project.ts, #352): a key minted with api_keys.project_ids is confined to those Bam projects; apps/api appends requireKeyProjectChecked as every route's last preHandler (fail closed unless a project guard admitted the key, or the route declares `config.keyProjectExempt` for identity-only routes such as GET /auth/me, #367), and every satellite service refuses such a key outright with refuseProjectRestrictedKey. (5) The satellite auth plugin (satellite-plugin.ts, #369): createSatelliteAuth is the whole session-cookie, API-key, org-context and SuperUser-impersonation plugin for every satellite *-api; each service's plugins/auth.ts is a ~30-line binding that passes its sql, db.execute and argon2 (plus options such as sessionActiveOrg / superuserMayViewAnyOrg for Banter and Bolt), and imports the request.user typing from the separate `@bigbluebam/auth-core/fastify-request` entry (fastify-request.ts) so apps/api keeps its own shape. Never define any of these anywhere else (a private requireScope, key-hash check, api_keys prefix or lookup-id read, scope ordering, org-admin role set, org pin, resolveOrgContext, X-Org-Id parser, OrgMembershipError, or 0311 identity-function call): scripts/lib/auth-core-single-source.test.mjs fails on a copy.
  permissions/      Fastify permissions plugin + resolver + Redis-cached PermissionContext (requireCan/canResolve). Identifiers are app.resource.verb; the catalog is generated from docs/permissions-action-manifest.json (@bigbluebam/permissions).
  structured-data/  Codecs (CSV/JSONL/YAML/...), shape detection, schema inference, and Yjs CRDT for Bin's structured-data editor; shared by bin-api, worker, and the /bin SPA (@bigbluebam/structured-data).
  docs-capture/     Recipe-driven (YAML) populated-screenshot capture engine for docs/marketing; defaults to the gilligan cast/workspace. Driven by the root docs:generate pipeline (@bigbluebam/docs-capture).
  bureau-client/    Suite-wide React LiveKit "docked box" client: ActiveCallManager, chat panel, knock/ring/summon handlers, cross-app navigation, presence widgets (@bigbluebam/bureau-client).
  smtp-resolver/    Pure shared SMTP-config precedence resolver used by api + worker to agree on whether SMTP is configured (@bigbluebam/smtp-resolver).
  rls-connection/   The one place a request reserves an org-bound postgres.js connection under BBB_RLS_ENFORCE=1: reserveOrgConnection (org GUC + begin/savepoint for db.transaction + pool options for drizzle), releaseOrgConnection, and requestRlsBinding, the Fastify per-request binding used by api, basis-api, braid-api and bulwark-api. It is also the one place work outside a request binds an org (#453): withOrgBinding is the non-request twin of requestRlsBinding (same replica-first order, read reserve deadline and per-pool circuit breaker; bulwark-api's withOrgScope and the worker's withOrgScope in apps/worker/src/utils/org-scope.ts both bind it; a worker job that reads an RLS-protected table must run inside the worker's withOrgScope and read through orgDb(), which throws when no org is bound, and scripts/lib/worker-rls-org-binding.test.mjs fails on a job that does not, #447), and withOrgTransaction (postgres.js), withOrgDrizzleTransaction and bindOrgInTransaction are the transaction-local form used by burn-api, bursar-api, bastion-api (routes and engines) and apps/api's runInOrgScope. scripts/lib/rls-reserved-connection.test.mjs fails if service source calls .reserve() itself (#365), sets app.current_org_id with its own set_config, or hand-builds a `{ db, reserved }` store and runs work in it (#453) (@bigbluebam/rls-connection).
  egress-guard/     The one SSRF guard for every server-side fetch of a URL or host a user, org admin or external system controls: protocol + hostname denylist, v4/v6 range tables, DNS resolution, connect-time pinning (safeDispatcher), per-hop redirect revalidation (safeFetch), and the EGRESS_ALLOW_PRIVATE_HOSTS operator allowlist. Use checkUrlSync/checkUrl for save-time 400s and safeFetch at the call site. Never write a private-IP table anywhere else; scripts/lib/egress-range-tables.test.mjs fails on a copy (@bigbluebam/egress-guard).
infra/
  postgres/         migrations/ (numbered, idempotent SQL migrations). Find the current tip with `ls infra/postgres/migrations/*.sql | tail -1`.
  nginx/            nginx.conf, certs.
  livekit/          LiveKit SFU configuration (livekit.yaml).
scripts/            Utility scripts: deploy adapters, seed-all.mjs master orchestrator, per-app seeders, check-bolt-catalog.mjs drift guard, db-check.mjs, lint-migrations.mjs, and screenshot generators.
```

The entire stack runs via `docker compose up`. All services are accessed through a single nginx container on port 80:

- `http://DOMAIN/` redirects to `/helpdesk/`
- `http://DOMAIN/b3/` serves the Bam SPA
- `http://DOMAIN/b3/api/` proxies to the Fastify REST API
- `http://DOMAIN/b3/ws` proxies WebSocket connections
- `http://DOMAIN/banter/` serves the Banter SPA
- `http://DOMAIN/banter/api/` proxies to the Banter REST API
- `http://DOMAIN/banter/ws` proxies Banter WebSocket connections
- `http://DOMAIN/beacon/` serves the Beacon knowledge base SPA
- `http://DOMAIN/beacon/api/` proxies to the Beacon API
- `http://DOMAIN/beacon/ws` proxies Beacon WebSocket connections (Yjs T4 co-editing)
- `http://DOMAIN/brief/` serves the Brief collaborative document editor SPA
- `http://DOMAIN/brief/api/` proxies to the Brief API
- `http://DOMAIN/brief/ws` proxies Brief WebSocket connections (Yjs collaboration)
- `http://DOMAIN/bolt/` serves the Bolt workflow automation SPA
- `http://DOMAIN/bolt/api/` proxies to the Bolt API
- `http://DOMAIN/bearing/` serves the Bearing Goals and OKRs SPA
- `http://DOMAIN/bearing/api/` proxies to the Bearing API
- `http://DOMAIN/board/` serves the Board visual collaboration SPA
- `http://DOMAIN/board/api/` proxies to the Board API
- `http://DOMAIN/board/ws` proxies Board WebSocket connections
- `http://DOMAIN/bond/` serves the Bond CRM SPA
- `http://DOMAIN/bond/api/` proxies to the Bond API
- `http://DOMAIN/bond/ws` proxies Bond WebSocket connections (live pipeline updates)
- `http://DOMAIN/blast/` serves the Blast Email Campaigns SPA
- `http://DOMAIN/blast/api/` proxies to the Blast API
- `http://DOMAIN/t/` proxies Blast tracking endpoints (open pixel, click redirect)
- `http://DOMAIN/unsub/` proxies Blast unsubscribe endpoint
- `http://DOMAIN/bench/` serves the Bench Analytics SPA
- `http://DOMAIN/bench/api/` proxies to the Bench API
- `http://DOMAIN/basis/` serves the Basis governed-metric SPA
- `http://DOMAIN/basis/api/` proxies to the Basis API
- `http://DOMAIN/basis/ws` proxies Basis WebSocket connections
- `http://DOMAIN/braid/` serves the Braid identity-resolution SPA
- `http://DOMAIN/braid/api/` proxies to the Braid API
- `http://DOMAIN/braid/ws` proxies Braid WebSocket connections
- `http://DOMAIN/bulwark/` serves the Bulwark contract-obligation-monitor SPA
- `http://DOMAIN/bulwark/api/` proxies to the Bulwark API
- `http://DOMAIN/bulwark/ws` proxies Bulwark WebSocket connections
- `http://DOMAIN/burn/` serves the Burn contract-scope-and-margin-monitor SPA
- `http://DOMAIN/burn/api/` proxies to the Burn API
- `http://DOMAIN/burn/ws` proxies Burn WebSocket connections
- `http://DOMAIN/bursar/` serves the Bursar procurement-leveling SPA
- `http://DOMAIN/bursar/api/` proxies to the Bursar API
- `http://DOMAIN/bursar/ws` proxies Bursar WebSocket connections (scope/leveling progress, matrix updates)
- `http://DOMAIN/bastion/` serves the Bastion compliance-readiness SPA (including the public auditor room at `/bastion/room`)
- `http://DOMAIN/bastion/api/` proxies to the Bastion API (incl. the token-gated auditor room under `/bastion/api/v1/public/room`; `/bastion/api/v1/internal/*` returns 404)
- `http://DOMAIN/book/` serves the Book scheduling SPA
- `http://DOMAIN/book/api/` proxies to the Book API
- `http://DOMAIN/blank/` serves the Blank forms SPA
- `http://DOMAIN/blank/api/` proxies to the Blank API
- `http://DOMAIN/bill/` serves the Bill invoicing SPA
- `http://DOMAIN/bill/api/` proxies to the Bill API
- `http://DOMAIN/blueprint/` serves the Blueprint SPA
- `http://DOMAIN/blueprint/api/` proxies to the Blueprint API
- `http://DOMAIN/blueprint/ws` proxies Blueprint WebSocket (Hocuspocus follow-up)
- `http://DOMAIN/bureau/` serves the Bureau virtual-office SPA
- `http://DOMAIN/bureau/api/` proxies to the Bureau API
- `http://DOMAIN/bureau/ws` proxies Bureau WebSocket connections (presence, knocks, summons)
- `http://DOMAIN/bin/` serves the Bin DAM / structured-data SPA
- `http://DOMAIN/bin/api/` proxies to the Bin API
- `http://DOMAIN/bin/ws` proxies Bin WebSocket connections (live structured-data edits + presence)
- `http://DOMAIN/bay/` serves the Bay media-review SPA
- `http://DOMAIN/bay/api/` proxies to the Bay API (incl. public token-gated guest review at /bay/api/v1/public/review, token in the `X-Bay-Review-Token` header, guest page `/bay/r#<token>`)
- `http://DOMAIN/bay/ws` proxies Bay WebSocket connections (live annotations/decisions)
- `http://DOMAIN/blip/` serves the Blip telemetry and log-ingest SPA
- `http://DOMAIN/blip/api/` proxies to the Blip API
- `http://DOMAIN/blip/ws` proxies Blip WebSocket connections (live log streaming)
- `http://DOMAIN/blip/ingest/` proxies Blip's bearer-token ingest endpoint (no session auth)
- `http://DOMAIN/helpdesk/` serves the Helpdesk portal SPA
- `http://DOMAIN/helpdesk/api/` proxies to the Helpdesk API
- `http://DOMAIN/helpdesk/ws` proxies Helpdesk WebSocket connections
- `http://DOMAIN/files/` serves uploaded files from MinIO
- `http://DOMAIN/mcp/` proxies to the MCP server

**The marketing `site` is also a Docker Compose service, run the same way locally and on Railway.** It is the top-level `site/` Vite app (React, not part of `apps/`), built by `infra/site/Dockerfile` (`npm run build`, then `serve -s dist` on `:3000`) and defined as the `site` service in `docker-compose.yml`. Two non-obvious things that have tripped this up before: (1) it is NOT fronted by the app nginx above (there is no `site` / `:3000` route in `infra/nginx/nginx.conf`); it serves itself on its own port/domain, which is why it is absent from the route list. Do not assume it lives outside the stack just because nginx does not mention it. (2) Anything under `site/public/` (including the committed `site/public/downloads/BigBlueBam-Manual.{pdf,docx}` book artifacts) is copied into `dist` and baked into the image at build time, so after changing site source or those artifacts you must `docker compose build site && docker compose up -d --force-recreate site` to see it locally; on Railway it ships on push to `stable`.

Application containers (api, every `*-api` service in `docker-compose.yml`, mcp-server, worker, frontend, site, voice-agent) are stateless and scale horizontally. Data services (postgres, redis, minio, qdrant) can be swapped for managed cloud equivalents by changing environment variables only. The remaining compose services are one-shot or infrastructure containers (migrate, seed, livekit-config, livekit, certbot, mailhog). `scripts/lib/claude-md-coverage.test.mjs` fails if a compose service fits none of these three groups.

## CRITICAL: Response style

Open with the substance. Do not preface an answer with validation of me or
with commentary about the kind of answer you're about to give.

Banned openers and framings (representative, not exhaustive; avoid anything
in this family):
- "You're right to push back / to ask / to be skeptical"
- "Good question," "Great point," "Fair point"
- "I'm going to give you the honest answer rather than the reassuring one"
- "Let me be honest / direct / straight with you"
- "Honestly," "To be real with you," "The truth is,"
- Any sentence whose only job is to announce that the next sentence will be candid

Rationale: honesty is the floor, not a feature. Announcing it implies the rest
of the output is something else, which is exactly what someone managing me would
say. Telling me you're about to be honest is a tell, not a reassurance.
Flattering me before answering reads as positioning rather than substance.

When you disagree with me, state the disagreement and the reason. Don't ask
permission, don't frame it as brave, don't cushion it with a compliment first.
When I'm wrong, lead with what's wrong. When I'm right, just proceed; no
congratulation needed.

Cut transitional throat-clearing. If a sentence carries no information and only
manages my reaction, delete it.

## IMPORTANT: Preserving Test Data

**NEVER run `docker compose down -v` unless the user explicitly asks to wipe the database.** The `-v` flag destroys all persistent volumes (PostgreSQL data, Redis data, MinIO uploads). Instead:

- Rebuild and restart individual services: `docker compose build api && docker compose up -d --force-recreate api`
- Restart nginx after rebuilds: `docker compose restart frontend`
- Stop without wiping: `docker compose down` (no `-v`)
- Only target what changed: `docker compose build frontend && docker compose up -d --force-recreate frontend`

The test database contains seeded projects, users, tickets, and conversations that are time-consuming to recreate.

## IMPORTANT: "Pre-existing" is not a dismissal

When running `typecheck`, `test`, `lint`, `db:check`, or any other verification and you encounter errors/warnings/failures that already existed before your current task, **do not wave them away** with "all remaining errors are pre-existing" or "not a regression from this work." The fact that an error existed already is not a reason to leave it alone. It is a reason it has been festering, and every pass that ignores it lets it rot further.

When you find pre-existing issues during a task:

1. **Always record them.** Add each one as a task via `TaskCreate` with enough detail (file, line, exact error message, rough hypothesis) that you or a future agent can pick it up without reconstruction. If you're running under a human's supervision, surface them in your response. Do not bury them.
2. **Fix them if the fix is small and obviously safe** (unused imports, missing type narrowing, straightforward `null` vs `undefined` mismatches). Touch nothing beyond the minimum needed and mention what you fixed.
3. **If a fix is non-trivial** (would expand scope, change behavior, or requires design decisions), leave it in the task list and flag it loudly in your final response. Non-trivial fixes still get recorded; they just don't get silently bundled into the current PR.
4. **Never report a "clean" build when errors remain.** If `tsc --noEmit` exits non-zero, the build is not clean. Say "N errors remain, M are pre-existing and now tracked in tasks X/Y/Z, K are from this work and fixed in commit abc123" rather than "typecheck is clean modulo pre-existing noise."

This rule applies to all verification commands, not just typecheck. Pre-existing test failures, pre-existing lint warnings, pre-existing `db:check` drift, pre-existing CI job failures: record and investigate all of them.

The cost of tracking an existing error is a one-line TaskCreate call. The cost of dismissing it is that it will still be there six months from now, and every future change has to navigate around it.

## IMPORTANT: End every task with "How to see it in action"

When you finish a task or a series of tasks, your final response must have two distinct blocks:

1. **Summary** — what you changed and why, in plain language. The same kind of recap you would put in a PR description: which commits, which files, which mechanism. Keep it tight; the diff and the commit message already tell the story.
2. **How to see it in action** — a separate, clearly-labeled block (heading or hard rule) that tells the user EXACTLY where to look or what to do to verify the change is live and behaving. Be concrete and operator-grade:
   - The specific URL path to visit (e.g., `https://bigbluebam.com/b3/settings` → click the **Tasks** tab → click **Manage Priorities**), not a vague gesture at "the settings page".
   - The exact `curl` / `psql` / `docker compose exec` invocation, including realistic flags, when the verification is a backend probe.
   - The keyboard shortcut, dialog title, button label, or visible UI string the user should expect to see — quote it so they can grep for it on the page.
   - For data migrations or backfills, the exact SQL the user can run to confirm row counts / shape (e.g., `SELECT count(*) FROM priorities GROUP BY org_id`).
   - For background jobs / cron-driven work, the next time it will fire and which log to tail.
   - When relevant, the *negative* check too — what should NOT happen, or what would prove it didn't land (e.g., "the System Console should no longer show entries with `error_code: null`").

This block is for the *user*, not for you. Assume they have not been watching the tool calls — give them the minimum sequence of clicks or commands that proves the change works on their machine. If a verification step requires credentials, secrets, or an account state you can't observe, say so and tell them what to substitute. Never reply only with the summary; the verification block is mandatory.

If the work is purely internal (refactor, comment cleanup, no observable behavior change), say that explicitly in the verification block — "Nothing user-visible to test; confirm CI is green and the file diff matches your expectations." That still satisfies the rule.

## Database Schema and Migrations

**Single source of truth:** `infra/postgres/migrations/NNNN_*.sql`, append-only, idempotent numbered migration files. `0000_init.sql` is the canonical baseline; subsequent files layer schema evolution on top. There is no `init.sql`: the postgres container boots with an empty DB and the `migrate` service creates everything. This file deliberately does not record the migration count or the current tip, because both go stale every time an app ships. **Before picking a new migration number, read the tip from the tree** (`ls infra/postgres/migrations/*.sql | tail -1`) and use the next number. `scripts/lib/claude-md-coverage.test.mjs` fails if a count or tip reappears here and disagrees with the tree.

The `migrate` service (reuses the api image, runs `node dist/migrate.js`) is a `service_completed_successfully` dependency of every DB-using service in `docker-compose.yml`: `api`, every `*-api` service, `worker`, and `seed` (look for `depends_on: migrate` on the service you are debugging). `scripts/lib/claude-md-coverage.test.mjs` checks that this sentence still matches the compose file. It runs automatically on every `docker compose up`, tracks applied migrations in the `schema_migrations` table with SHA-256 checksums, and is a no-op once the DB is current.

**When you change the schema:**

1. Update the Drizzle schema file in `apps/*/src/db/schema/`.
2. Add a **new** numbered file in `infra/postgres/migrations/` that applies the change idempotently (use `ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `DROP TRIGGER IF EXISTS ... ; CREATE TRIGGER ...`, or guarded `DO $$ ... EXCEPTION WHEN duplicate_object THEN NULL; END $$;` blocks). **Never edit an existing migration**: the runner records a SHA-256 checksum per file and aborts on mismatch.
3. Run `docker compose run --rm migrate` to apply it. The `migrate` service bind-mounts `./infra/postgres/migrations` into `/app/migrations` at runtime, so the new file is picked up instantly. **No rebuild is required** on developer hosts. Then rebuild and restart whichever app container now depends on the new schema (`docker compose build <app> && docker compose up -d --force-recreate <app>`). Production deployments (Railway, future Helm) still bake the migrations into the image via `apps/api/Dockerfile`, so `docker compose build api` is only needed when shipping.

Every migration must be idempotent so the same migration file is safe to run against both empty DBs and DBs that may already have the object (e.g., from the historical init.sql bootstrap).

### Drift guard

`pnpm db:check` runs `scripts/db-check.mjs`, which **auto-discovers every** `apps/<name>/src/db/schema/` directory (no longer just api/helpdesk-api/banter-api — the hard-coded three-root list was replaced precisely so new products like bin-api, bay-api, and bureau-api are not silently missed; set `DEBUG_DB_CHECK=1` to print the discovered `SCHEMA_ROOTS`, and see `scripts/db-check.coverage.test.mjs` for the regression test that asserts every on-disk schema dir is covered), parses their Drizzle `pgTable(...)` declarations, then diffs the union against the live database pointed to by `DATABASE_URL`. It prints any table/column declared in Drizzle but missing in the DB, or present in the DB but not declared in any Drizzle schema, and exits 1 on drift (type mismatches are warnings only). It also compares single-column foreign keys (issue #160): a Drizzle `.references()` the database does not enforce, or an explicit `onDelete` that differs from it, is drift; a database FK Drizzle leaves out is a warning unless it is listed, with a reviewed reason, in `UNDECLARED_FK_ALLOWLIST` in `scripts/db-check.mjs` (issue #360). The normal fix for an undeclared FK is a `.references()` (use `(): AnyPgColumn => table.id` for self and circular references); the allowlist is only for FKs no Drizzle schema can declare (e.g. a cross-product id the app stores but has no table for), and an entry whose FK is gone from the database, or that Drizzle now declares, is a hard error so the list cannot rot. **Column nullability is compared too and is a hard error (issue #359):** every Drizzle declaration of a column must agree with the database's `NOT NULL`, and that includes the other-app reference stubs (`bbb-refs.ts`, `peer-app-stubs`, and the like), not just the owning app's schema. Adding a column to a stub with the wrong `.notNull()` (or without it) turns CI red even though the owning schema is correct. Nothing can reference `banter_messages` (partitioned, primary key `(id, created_at)`) by a foreign key, so the references into it are enforced by migration 0335's triggers and carry no `.references()`. Start the stack first: `docker compose up -d postgres migrate`.

CI runs it on every PR and every push to `main` via `.github/workflows/db-drift.yml`, against a fresh `postgres:16-alpine` service container with `init.sql` + all migrations applied. **When it fails: do not edit an existing migration.** Update the Drizzle schema file and add a new numbered migration in `infra/postgres/migrations/` with the same change in idempotent form, then rerun.

### Migration conventions

Every file in `infra/postgres/migrations/` MUST:

1. **Filename**: match `^[0-9]{4}_[a-z][a-z0-9_]*\.sql$` (4-digit sequence + snake_case).
2. **Header**: the first ~20 lines must contain a comment block with the filename marker, a `-- Why:` line (1-3 sentences on motivation), and a `-- Client impact:` line (`none` / `additive only` / `expand-contract step N/M` / etc).
3. **Idempotency**: use `CREATE TABLE IF NOT EXISTS`, `CREATE [UNIQUE] INDEX IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP TABLE/INDEX/COLUMN IF EXISTS`. `CREATE TRIGGER` must be preceded by `DROP TRIGGER IF EXISTS ... ;` or wrapped in a `DO $$ ... EXCEPTION WHEN duplicate_object THEN NULL; END $$;` block.
4. **Destructive ALTERs** (`DROP COLUMN`, `SET NOT NULL`, etc.) must be wrapped in a guarded `DO $$` block that tolerates re-runs.
5. **Org GUC casts use NULLIF**: write `NULLIF(current_setting('app.current_org_id', true), '')::uuid`, never the bare `::uuid` cast that older migrations show (rule `org-guc-nullif`, #381).
6. **Expand and contract ship in separate releases**: never drop a column in the migration that adds its replacement; the drop goes in a later migration released after no running code reads it (rule `drop-column-separate-release`, #375; rationale in `docs/reference/database.md`, "Removing or replacing a column").

Enforced by `pnpm lint:migrations` (`scripts/lint-migrations.mjs`), run in CI by `.github/workflows/db-drift.yml` (job `migration-lint`). Rare exceptions may be silenced per-line with an inline `-- noqa: <rule-name>` comment **while the migration has not yet been applied in any environment**. After the migration has run anywhere, see the immutability rule below.

**⚠ Migration files are IMMUTABLE once applied.** The migrate runner (`apps/api/src/migrate.ts`) hashes the SQL *body* and stores the hash in `schema_migrations.checksum`. On every subsequent boot it re-hashes the file and aborts if the hash drifts — protecting every environment from silent body changes on a file that already ran. The header comment block (leading `--` lines) is stripped before hashing, so `-- Why:` / `-- Client impact:` edits are free, but **every other byte of the file counts**, including inline `-- noqa:` tags or any other inline comment on a body line.

This means: if `pnpm lint:migrations` flags a violation on a migration that has ALREADY been applied anywhere (even your own dev DB), **do not add an inline `-- noqa:` tag and do not edit the body in any way**. Instead, register the suppression in `scripts/lint-migrations.mjs::OFF_FILE_SUPPRESSIONS` (shape: `{ filename: { lineNumber: [ruleName, ...] } }`). The linter consults that map alongside inline tags, so the suppression still applies without mutating the file.

Incident of record: 2026-04-18 saw production migrations stall at 0124 for ~24h after an inline `-- noqa:` tag was added to silence two pre-existing lint false-positives. The tags were semantically harmless (they are SQL comments Postgres ignores) but the body hash diverged, and every Railway `migrate` redeploy failed with CHECKSUM MISMATCH — which in turn blocked migrations 0125-0140 from ever applying, which in turn left `users.kind` missing in prod and broke the new bootstrap endpoint. Recovery required setting `MIGRATE_ALLOW_HEADER_RESTAMP=1` on the migrate service to re-stamp the stored checksum to the edited body. The `OFF_FILE_SUPPRESSIONS` mechanism exists so that fix never has to happen again.

**Checksum behavior detail.** The leading `--` comment header is stripped before hashing; any other body change (including inline `-- ...` comments on SQL-bearing lines) still trips the immutability guard. For the one-time rollout where headers were added to already-applied migrations, rerun the migrate container with `MIGRATE_ALLOW_HEADER_RESTAMP=1` to re-stamp stored checksums. **Do not use this flag as a routine escape hatch** — it re-stamps every file whose hash has drifted, which can paper over accidental body edits you did not intend to land.

### Applying a new migration to a long-running stack (gotchas)

The "just run `docker compose up -d`" flow has one trap that still bites, plus one trap that used to bite but has been mitigated. Read this before adding a migration to an existing stack:

1. **The `migrate` sidecar is cached via `service_completed_successfully`.** Once it has run to completion on the first boot, subsequent `docker compose up -d <service>` invocations see the cached completion and **do not re-run it**. Simply rebuilding `bolt-api` (or any other dependent service) will not trigger the migration, even if the new migration file is present. You must explicitly run `docker compose run --rm migrate` yourself after adding a new migration file.

2. **(Fixed, historical context only.)** Docker Desktop's WSL2 file sync used to silently drop newly-added migration files from the build context on Windows hosts, so a `docker compose build api` would produce an image that had every migration *except* the new one, and the `migrate` sidecar happily reported "N applied, N already up-to-date" without ever seeing the new file. This produced hours of confusing "column does not exist" / "stats shows 13 / list shows nothing" debugging across the Bolt `template_strict`, `bolt_graph_column`, and `bond_deal_rotting_alerted` incidents. **The fix is in `docker-compose.yml`**: the `migrate` service now bind-mounts `./infra/postgres/migrations:/app/migrations:ro` at runtime, so the host directory is read live every time the container starts. New migration files are visible to the runner instantly, without a rebuild and without going through any COPY / BuildKit / WSL2 sync layers. The `apps/api/Dockerfile` still `COPY`s the migrations into the production image as a fallback for Helm/k8s deployments where no compose bind mount exists.

**Standard sequence after adding a migration** (no rebuild of the api image needed unless you are shipping to prod):

```sh
docker compose run --rm migrate                            # applies the new migration
docker compose build <app-that-uses-the-new-column>         # rebuild the affected app
docker compose up -d --force-recreate <app-that-uses-it>    # restart it
```

**Verify the migration actually applied:**

```sh
# 1. Confirm the runner sees the new file (bind mount makes this instant)
docker compose run --rm migrate sh -c "ls /app/migrations | tail -5"

# 2. Confirm the column/table actually exists in the live DB
docker compose exec -T postgres psql -U bigbluebam -d bigbluebam -c "\d <table>"

# 3. Confirm schema_migrations has the new row
docker compose exec -T postgres psql -U bigbluebam -d bigbluebam -c \
  "SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 5;"
```

**Manual psql fallback (should no longer be necessary, retained for emergencies).** If something does go wrong and the migrate runner refuses to apply a file that's clearly present, you can still bypass it:

```sh
# Apply the migration SQL directly against the running postgres container
cat infra/postgres/migrations/NNNN_new_migration.sql \
  | docker compose exec -T postgres psql -U bigbluebam -d bigbluebam

# Record it in schema_migrations so the next clean boot's migrate service
# knows to skip it. The id column is the filename (with .sql extension);
# the runner re-verifies checksums against on-disk files, so use a real
# SHA-256 of the SQL body (post-header) or, if you just need to get
# unblocked, 'manual' and accept you'll have to fix it on the next boot.
docker compose exec -T postgres psql -U bigbluebam -d bigbluebam -c \
  "INSERT INTO schema_migrations (id, checksum) VALUES ('NNNN_new_migration.sql', 'manual') ON CONFLICT (id) DO NOTHING;"
```

**When debugging "it works for stats but not for list" symptoms**, always check for schema drift FIRST:

```sh
docker compose logs --tail=50 <affected-api> 2>&1 | grep -iE "column.*does not exist|42703|PostgresError"
```

If you see `PostgresError: column "X" does not exist` (SQLSTATE `42703`), you have drift. Not a query bug, not a filter bug, not an org-scoping bug. Fix the drift first, then see if the symptom remains.

## Branch model

BigBlueBam uses a two-branch model for deployments:

- **`stable`**: the production branch. Every commit here has been validated on `main` first and, where possible, exercised against a real deployment. This is the **default** branch for `./scripts/deploy.sh` and the branch you should normally merge feature work into (via `main` to `stable` promotion). Treat it as protected: no direct pushes of unvalidated work.
- **`main`**: the bleeding-edge integration branch. New features land here first. Most development PRs target `main`. A separate promotion step (a merge commit from `main` to `stable`) happens when work is judged production-ready.

When `./scripts/deploy.sh` runs, it prompts the operator to choose between `stable` and `main` (default `stable`). The choice is persisted in `.deploy-state.json` and re-used on subsequent runs. Both the Docker Compose and Railway adapters honor it. See `scripts/deploy/shared/branch-select.mjs` for the prompt and `scripts/deploy/main.mjs` for how it's threaded through to the platform adapters.

Day-to-day development: work on feature branches off `main`, merge to `main` via PR, then promote `main` to `stable` when the change is production-ready (typically fast-forward or a `--ff-only` merge to avoid extra merge noise on `stable`).

## Surface Map (REST / MCP / CLI / UI) — keep it current

`docs/reference/mcp-endpoint-mapping.md` is the authoritative map of our whole surface: every REST endpoint, its corresponding MCP tool (or `—` if none), MCP tools that have no backing endpoint, the `apps/api/src/cli.ts` commands, and representative UI call sites — grouped by app and by the cross-app platform surface, with a summary table of coverage.

**Whenever you add, remove, rename, or consolidate a REST endpoint; add, change, or remove an MCP tool; change a CLI command; or wire/unwire a UI call site, update the matching table in that document in the same change.** It is not yet CI-enforced, so keeping it honest is on us — a stale surface map is worse than none.

**It must be COMPLETE, not just accurate.** Every REST row's MCP-tool column is either a backtick-wrapped tool name **or** `— _(skip: <short reason>)_` explaining why there is no tool (auth/credentials, multipart/binary, public-inbound, SuperUser/permission admin, internal service-to-service route, realtime/ws/Yjs, resolver-done-internally, deprecated, deferred, …). Never leave a bare `—` in the MCP column. A section that is entirely or nearly tool-less gets a `> **⚠ No MCP tools in this section — intentional.**` callout under its heading saying why. Keep the coverage summary counts in sync. Self-check (must print `0`): `grep -cE '^\| \`[^|]+\` \| — \|' docs/reference/mcp-endpoint-mapping.md`.

## Marketing `/docs/reference` MCP tool catalog is AUTO-GENERATED - do not hand-edit

On the marketing site, `/docs` is the Manual (`site/src/pages/manual.tsx`, from `manual.generated.json`). The MCP tool catalog lives one level down at `/docs/reference`: `DocsPage` in `site/src/pages/docs.tsx`, routed in `site/src/app.tsx` by a `/docs/reference` branch that must stay ahead of the broader `/docs` branch, and linked from the Manual header. `scripts/lib/site-catalog-routed.test.mjs` (in `pnpm test:scripts`) fails if a page that renders the catalog is not reachable from a route. From 2026-06-18 until #397 the page was imported by nothing, so treat "I edited docs.tsx" as unverified until you have loaded `/docs/reference`. That page renders its per-app MCP tool catalog from a committed, generated file: `site/src/content/docs-catalog.generated.json`. **Do not hand-code app/tool lists in `docs.tsx`.** The catalog is derived directly from the mcp-server tool source, so it can never drift from the real tools again.

- Source of truth: the app roster + order + name/description come from `LAUNCHPAD_CATALOG` in `apps/api/src/routes/system-settings.routes.ts` (read at generation time); each app's tools come from `apps/mcp-server/src/tools/<module>.ts`, mapped by `APP_TOOL_MODULES` in `scripts/docs/lib/tool-source.mjs`.
- Regenerate with `pnpm docs:catalog` (or the full `pnpm docs:generate`, which now runs it as Stage 3b). Output is deterministic - re-running produces no diff.
- **Adding a new app no longer requires touching `docs.tsx`.** Add it to `LAUNCHPAD_CATALOG` and give it a module entry in `APP_TOOL_MODULES`, run `pnpm docs:catalog`, and commit the regenerated JSON. The only optional `docs.tsx` touch is adding an icon/color for the new id in `APP_ICON`/`APP_COLOR` (otherwise it falls back to a neutral Server icon). The site Docker build context is only `site/`, so it imports the committed JSON - generation happens in the monorepo, exactly like `manual.generated.json`.

## CRITICAL: Screenshots / screencaps use the GILLIGAN project ONLY

**Every screenshot, screencap, and demo image that ships in any documentation — in-app help, the per-app guides, the marketing site, and the printed manual — MUST be captured against the GILLIGAN sample project (`gilligan-travel-ltd`).** This is the themed "stranded on a tropical island" dataset: the cast is Skipper (Jonas Grumby), the Professor, Gilligan, Mary Ann, Ginger, and the Howells; the data is things like "Howell Luau RSVP", "Castaway Rescue Request", "Daily Coconut Count", "Rescue Sighting Report". It is curated, on-brand, and interesting.

**NEVER ship screenshots of the generic placeholder data** — `e2e-admin@bigbluebam.test` / the "E2E Test Organization" / the "screenshots-demo" workspace, or any other empty/auto-generated/lorem-ipsum-grade content. That ugly generic data must never appear in shipped docs, ever.

How this is enforced:
- `packages/docs-capture/src/environment.ts` defaults the capture identities to the gilligan cast (`skipper@gilligantravel.example` as admin, `professor@…` as member) and the workspace to `gilligan-travel-ltd`.
- `packages/docs-capture/src/runner.ts` does a fresh UI login with those gilligan creds by default; it does NOT reuse the E2E suite's `apps/e2e/.auth/*.json` storageState (which is the generic e2e org). Reuse is opt-in only via `SHOTS_REUSE_E2E_AUTH=1`.
- Before recapturing, ensure the gilligan data is seeded (`scripts/seed-gilligan/*.mjs`) and the cast can log in (the capture password is the repo demo password; reset with `cli reset-password --email skipper@gilligantravel.example --password <demo pw>` if needed).

**This is a hard rule. The only way to change the sample data is an explicit, deliberate instruction to do so — at which point we build new, custom, themed, interesting sample data and update these defaults. Do not silently fall back to generic data because a recipe fails or a login is inconvenient; fix the gilligan path instead.**

## Common Commands

```bash
# First-time setup
cp .env.example .env   # Edit secrets before starting
pnpm install           # Install all dependencies

# Start full stack (production mode)
docker compose up -d

# Start full stack (dev mode with hot reload)
docker compose -f docker-compose.yml -f docker-compose.dev.yml up

# Run database migrations (schema lives in infra/postgres/migrations/*.sql, applied by the migrate service)
docker compose run --rm migrate

# Create initial admin user
docker compose exec api node dist/cli.js create-admin \
  --email admin@example.com --password your-password-here \
  --name "Admin" --org "My Organization"

# Create a locked service account with a bbam_svc_-prefixed API key
# (used for internal service-to-service calls, e.g. MCP /tools/call)
docker compose exec api node dist/cli.js create-service-account \
  --name "mcp-internal" --org-slug my-org

# Seed the current stack with demo data (runs Phase A platform,
# Phase B per-app seeders, Phase C banter + helpdesk, Phase D acme scenario)
docker compose --profile seed run --rm seed

# View logs
docker compose logs -f api mcp-server worker

# Build a specific app
pnpm --filter @bigbluebam/shared build
pnpm --filter @bigbluebam/api build

# Run tests
pnpm test                                    # All packages
pnpm --filter @bigbluebam/shared test        # Shared schemas only
pnpm --filter @bigbluebam/api test           # API unit tests
pnpm --filter @bigbluebam/frontend test      # Frontend component tests
pnpm --filter @bigbluebam/banter-api test    # Banter API unit tests
pnpm --filter @bigbluebam/banter test        # Banter frontend component tests
pnpm --filter @bigbluebam/integration-tests test   # Cross-app integration harness (Wave 3)
```

### CI Pipeline

- **Every push:** lint (Biome), typecheck (`tsc --noEmit`), unit tests (Vitest)
- **PR:** ephemeral Docker Compose stack for integration tests
- **Merge to main:** build images, push to GHCR, deploy to staging
- **Tag (`v*`):** promote to production with zero-downtime rolling update

## Key Design Decisions

- **Zod schemas are shared** between client and API (`@bigbluebam/shared`). Single source of truth for validation.
- **Optimistic updates** via TanStack Query for all mutations. Rollback on failure with animated revert.
- **Cursor-based pagination** on all list endpoints. Filter pattern: `?filter[field]=value`. Sort: `?sort=-field`.
- **Conflict resolution** is last-write-wins with `updated_at` stale check (HTTP 409). Board position conflicts resolved server-side with authoritative broadcast.
- **Task positions** use float values for cheap reordering without renumbering siblings.
- **Custom fields** stored as JSONB on tasks, with definitions in `custom_field_definitions` table per project.
- **Carry-forward** is a first-class concept: tasks track `carry_forward_count` and `original_sprint_id`. Cards display a badge when carried forward.
- **Activity log** is append-only, partitioned monthly by `created_at`.
- **MCP destructive actions** (delete task, complete sprint, remove member) require a two-step confirmation flow via `confirm_action` tool with time-limited action tokens. Tokens live in a Redis-backed store (`apps/mcp-server/src/lib/confirm-token-store.ts`, key prefix `mcp:confirm_token:`) with a graceful in-process fallback; TTL is dynamic (5 min for human approvers, 60 s for agent-to-agent chains) so the staging and confirm legs can land on different MCP instances and tokens survive rolling deploys.
- **API keys** are prefixed `bbam_` (user keys) or `bbam_svc_` (service-account keys, Wave 0.2), stored as Argon2id hashes, and scoped to read/read_write/admin with optional project restriction. Key rotation (migration 0117) supports a 7-day grace window where both the predecessor and the current secret authenticate, enabling zero-downtime secret rollover.
- **Service accounts** are minted via `docker compose exec api node dist/cli.js create-service-account` and carry a `bbam_svc_` token prefix. They are locked users (no login) and are used for internal service-to-service calls such as the MCP server's internal `POST /tools/call` route (apps/mcp-server/src/routes/tools-call.ts).
- **Blueprint diagrams** are stored as a typed relational graph (`blueprint_nodes` / `blueprint_edges`) rather than an opaque collab blob. This makes every structural mutation an auditable API call AND an MCP tool, so an agent can build, query, or rewrite a diagram with the same authority as a human. Yjs is reserved for a follow-up live-multiplayer layer; until that ships, mutations all go through REST and broadcast on Redis PubSub.
- **Bolt event naming** is bare-name-plus-explicit-source (Wave 0.4). Every publisher calls `publishBoltEvent(eventType, source, payload, orgId, actorId?, actorType?)` from `@bigbluebam/shared` with the event name as `deal.rotting` (not `bond.deal.rotting`) and `'bond'` as the separate second argument. **The signature is positional, not an options object** (`packages/shared/src/bolt-events.ts`); this matters beyond style, because `scripts/check-bolt-catalog.mjs` validates the `(source, event_type)` pair by extracting the first two string literals from each call site, so an object-form call would both pass `undefined` for `source`/`orgId` at runtime and silently evade the CI drift guard. Migration 0120 back-fills historical rows to match, and the guard rejects source-prefixed event names.
- **Row-level security** uses PostgreSQL policies gated by the `app.current_org_id` GUC (migration 0116, Wave 1.A). The GUC is set per-request by `apps/api/src/plugins/rls.ts`; the role's RLS bypass flag is toggled at boot by `apps/api/src/boot/rls-boot.ts` based on the `BBB_RLS_ENFORCE` env var. Set `BBB_RLS_ENFORCE=1` to bind policies on every query (prod posture); leave it unset to keep the role NOBYPASSRLS-off for legacy development while policies are still being authored.
- **OAuth SSO** (migrations 0118 / 0119, Wave 1.A) is wired in `apps/api/src/routes/oauth.routes.ts` with provider records in `oauth_providers` and per-user linkage rows in `oauth_user_links`.
- **First-run SuperUser bootstrap**. `POST /auth/bootstrap` atomically creates the first org, user, membership, and session when no non-sentinel SuperUser exists (rate-limited 5/5min per IP, audited). `isBootstrapRequired()` in `apps/api/src/services/bootstrap-status.service.ts` is the gate; `/public/config` surfaces `bootstrap_required`, and `/root-redirect` overrides any configured redirect to `/b3/bootstrap` until the first account is minted. The frontend auto-redirects unauthenticated visitors to the bootstrap page via `usePublicConfig`. The deploy script accepts `--skip-admin` / `BBB_SKIP_ADMIN_SETUP=1` / an interactive defer option and prints a handoff URL instead of prompting for credentials inline.
- **Task templates** allow creating reusable task blueprints with title patterns, default fields, and auto-generated subtasks.
- **Saved views** persist filter/sort/swimlane configurations per user or shared across the project.
- **Time entries** are separate rows (not just a counter on tasks), enabling per-user per-day time tracking reports.
- **Comment reactions** use toggle semantics with a unique constraint on `(comment_id, user_id, emoji)`.
- **iCal feed** exports tasks with due dates as an .ics calendar feed, authenticated via API key in query string.
- **Import system** supports CSV, Trello, Jira, and GitHub Issues, with automatic phase/label creation for unmatched values.
- **WebSocket realtime** uses Redis PubSub for cross-instance broadcasting; rooms are scoped to org, project, and user levels.
- **Keyboard shortcuts** and a **command palette** (Cmd+K) are built into the frontend for power-user navigation.
- **User and member management** is consolidated at `/b3/people` (org admins/owners) and `/b3/superuser/people` (platform SuperUsers), not under Settings. Tabbed user-detail pages cover profile, projects, access (API keys/sessions/passwords), and activity.
- **Bond stale-deal detection** runs as a daily 2 AM UTC worker job that finds deals where `days_in_stage > rotting_days` and emits `deal.rotting` events to Bolt ingest (source `bond`). `bond_deals.rotting_alerted_at` is the per-stage-entry idempotency marker (reset naturally when `stage_entered_at` changes).
- **LiveKit network addressing is auto-detected, never hardcoded.** `scripts/livekit/render-config.mjs` renders `infra/livekit/livekit.yaml` (gitignored, like `.lan-ip` and `advertised.json`): the deploy script detects the host LAN IP (host mode), the `livekit-config` one-shot compose service re-detects the public IP via STUN on every `docker compose up` (container mode), and an hourly `livekit-ip-drift` worker job writes a `LIVEKIT_WAN_IP_DRIFT` Log row if the public IP rotates under a running stack. Connectivity is per-client via full ICE (`use_ice_lite: false` — this livekit build rejects `nat_1to1_ips`, so do not re-add it). After a network change: `node scripts/livekit/render-config.mjs && docker compose up -d --force-recreate livekit-config livekit` (plain `restart` skips the re-render). Full reference: `docs/livekit-networking-notes.md`.
- **Agent visibility preflight** (AGENTIC_TODO §11, Wave 2). Agents posting cross-app results into shared surfaces MUST call the MCP `can_access(asker_user_id, entity_type, entity_id)` tool (or `POST /v1/visibility/can_access`) for every cited entity and drop anything not allowed. The authoritative visibility rules and the canonical `entity_type` allowlist live in `apps/api/src/services/visibility.service.ts`; the full agent protocol including `asker_user_id` selection, handling of unsupported types, and HITL routing is in `docs/reference/agent-conventions.md`.
- **Agentic platform capabilities** (AGENTIC_TODO Waves 1-5, migrations 0127-0140). The platform ships a self-contained set of cross-cutting agent surfaces on top of the per-app tool catalogs:
  - **Identity, audit, heartbeat** (§10, Wave 1, migration 0127): `users.kind` enum (`human`/`agent`/`service`) mirrored onto `activity_log.actor_type` at write time; `agent_runners` table records `last_heartbeat_at`, version, and advertised capabilities. MCP tools: `agent_heartbeat`, `agent_audit`, `agent_self_report`.
  - **Approval queues** (§9, Wave 2, migration 0128): durable `agent_proposals` table + `proposal_create` / `proposal_list` / `proposal_decide` MCP tools. Emits `proposal.created` and `proposal.decided` Bolt events on the `platform` source.
  - **Unified activity view** (§5, Wave 3, migration 0129): `v_activity_unified` view UNIONs Bam `activity_log`, `bond_activities`, and `ticket_activity_log` with normalized columns. Helpdesk `actor_type='agent'` (human support agent) is remapped to the §10 `'human'` kind so the semantics do not collide.
  - **Read plane** (Wave 3): `search_everything` (cross-app fan-out with normalized scoring and optional asker-mode `can_access` filtering), `resolve_references` (deterministic mention extraction plus per-app search, canonical syntax in `packages/shared/src/mention-syntax.ts`), `activity_query` + `activity_by_actor`, composite `account_view` / `project_view` / `user_view`.
  - **Write plane** (Wave 4, migrations 0130-0133): scheduled Banter posts with per-channel quiet hours (`banter_schedule_post`), idempotent upserts (`bond_upsert_contact`, `beacon_upsert_by_slug`, `helpdesk_upsert_user`, `task_upsert_by_external_id` — each emits a `*.upserted` event with a `created` flag), the `entity_links` durable cross-app linking table with backfill from known per-app FKs, and a federated `attachment_get` / `attachment_list` dispatcher.
  - **Agent policies and outbound webhooks** (§15 + §20, Wave 5, migrations 0139 + 0140): `agent_policies` drives per-agent kill switches and glob-prefix tool allowlists (`banter.*`, `bond.*`, etc.). A policy-check middleware in `apps/mcp-server/src/lib/register-tool.ts` fail-closes every service-account tool invocation with a short-TTL in-process cache plus Redis PubSub (`agent_policies:invalidate`) for fast propagation. Always-permitted core set: `get_server_info`, `get_me`, `agent_heartbeat`. Every surface that gates an agent on its row (the MCP gate via the api's `checkPolicy`, the permission resolver, the Banter pattern fan-out, the Banter subscription `effective` flag, both webhook dispatchers) decides with the one `agentPolicyDecision` in `packages/shared/src/agent-policy.ts` (#461): humans are not gated, and an agent or service user with NO row is denied everywhere. The table is keyed by `agent_user_id` alone, so an agent's one row (owned by its home org) is its kill switch in every org; gate reads find it regardless of the bound org through the SECURITY DEFINER `agent_policy_gate_row(agent_user_id)` (migration 0374), and every gate read goes through the one shared reader in `packages/shared/src/agent-policy-gate-read.ts` (`readAgentPolicyGateRow`, or `agentPolicyGateEnabledSql` / `agentPolicyFromGateEnabled` for a per-row select), never a direct call to the function or a direct `agent_policies` read (#475), while admin reads stay org-bound. `scripts/lib/agent-policy-single-source.test.mjs` fails on a second implementation, a direct gate-function call or a gating `agent_policies` read. Outbound webhooks push subscribed Bolt events to agent runners via HMAC-signed POSTs with a 0s/30s/2m/10m/30m/2h/6h/dead-letter backoff schedule, SSRF guards, 256KB payload cap, and auto-disable at 20 consecutive failures.
  - **Long tail** (Wave 5): dedupe primitives (`bond_find_duplicates`, `helpdesk_find_similar_tickets`, `dedupe_record_decision` / `dedupe_list_pending` backed by `dedupe_decisions`), trend queries (`helpdesk_ticket_count_by_phrase`, `bam_task_count_by_phrase`), `expertise_for_topic`, Bolt observability (`bolt_event_trace`, `bolt_recent_events`, runtime `catalog.drift_detected`), Banter agent-pattern subscriptions with `can_access`-gated worker fan-out, mixed-roster availability (`book_find_meeting_time_for_users`), and Redis-backed ingest-fingerprint dedup.
- **Bolt catalog drift guard** is `scripts/check-bolt-catalog.mjs`. It scans every `publishBoltEvent(...)` call site under `apps/` and fails CI if the `(source, event_type)` pair is missing from `apps/bolt-api/src/services/event-catalog.ts`. Run it to see the current number of registered `(source, event_type)` pairs and `BOLT_SOURCES`; this file does not record the count.
- **Seeding** is orchestrated by `scripts/seed-all.mjs`, invoked via the `docker compose --profile seed run --rm seed` sidecar (see `docker-compose.yml`). The orchestrator reads `SEED_ORG_SLUG` from the environment and runs seeders in four dependency phases: Phase A `seed-platform.mjs` (fatal on failure, seeds users/projects/tasks), Phase B per-app seeders (non-fatal, serial for log clarity), Phase C `seed-banter.mjs` + `seed-helpdesk.mjs` (depend on Phase A users), Phase D `seed-acme-scenario.mjs` (the cross-app "Acme lead to delivery" chain). Per-app seeders resolve the org dynamically via `SEED_ORG_SLUG`, so no script hardcodes a UUID. See `docs/history/2026-04-15-seeding/seeding-recovery-plan.md` for the gap analysis and the human-tester checklist that shaped the current seed set.

## Error Response Envelope

All API errors follow this structure:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "...",
    "details": [{ "field": "title", "issue": "required" }],
    "request_id": "req_abc123"
  }
}
```

## Environment Configuration

Required env vars: `POSTGRES_USER`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `SESSION_SECRET`, `INTERNAL_SERVICE_SECRET`, `MCP_INTERNAL_API_TOKEN`. See `.env.example` for the full list including optional OAuth, SMTP, and port overrides.

Optional test/dev knobs on every Fastify service: set `BBB_E2E_PERMISSIVE_RATE_LIMIT=1` to multiply the global Fastify rate limit ceiling by `RATE_LIMIT_E2E_MULTIPLIER` (default 100x), unblocking parallel Playwright workers. Every service registers its global limit through `registerGlobalRateLimit` in `@bigbluebam/service-health` (#411), which owns this rule; `scripts/lib/rate-limit-single-registration.test.mjs` fails if a service imports `@fastify/rate-limit` directly or a compose service misses the flag. Already on by default in `docker-compose.dev.yml` and any non-production `NODE_ENV`; production stays strict unless the flag is set explicitly. Per-route rate limits (org admin, llm-provider, change-password, switch-org, guest-invite, feed ingest) are unaffected.

RLS posture is controlled by `BBB_RLS_ENFORCE` (default off during the staged Wave 1.A rollout). Set to `1` to force the api role into NOBYPASSRLS mode so policies bind on every query. Seeding respects `SEED_ORG_SLUG`, which resolves the target org via slug rather than a hardcoded UUID.

## Development Phases

The project is planned in 7 phases over ~30 weeks. Phase 1 (Foundation) covers monorepo scaffolding, Docker stack, auth, org/user/project CRUD, basic board with drag-and-drop. Refer to Section 26 of the design document for the full breakdown.
