import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';

/**
 * #447: worker jobs run on the worker's pool, which carries no app.current_org_id. Under
 * BBB_RLS_ENFORCE=1 with a NOBYPASSRLS role every read of an RLS-protected table there saw no row
 * and every write matched none, so each job "succeeded" having done nothing. The jobs now bind the
 * org per unit of work (src/utils/org-scope.ts) and list orgs / resolve a row's org through the
 * definer functions of migrations 0325 and 0371.
 *
 * Here the worker's pool is the NOSUPERUSER NOBYPASSRLS probe role, and each job is run for real
 * against rows seeded (as the superuser) in one org. Every assertion is on an effect the job can
 * only produce if it saw that org's rows: a row it updated, a branch only a found row reaches, an
 * event it published for a row. The first test proves the probe role is RLS-bound, so a pass
 * cannot come from a role that bypasses the policies.
 *
 * CI provides DATABASE_URL (superuser, to seed and inspect) and RLS_PROBE_DATABASE_URL
 * (scripts/ci/create-rls-probe-role.sql). Locally, point both at a throwaway migrated Postgres.
 * Skips without them; fails in CI.
 */

const ADMIN_URL = process.env.DATABASE_URL;
const PROBE_URL = process.env.RLS_PROBE_DATABASE_URL;
const IN_CI = process.env.CI === 'true' || process.env.CI === '1';
const usable =
  !!ADMIN_URL && !!PROBE_URL && !ADMIN_URL.includes('test:test@localhost:5432/test') && PROBE_URL !== ADMIN_URL;

const { publishBoltEvent } = vi.hoisted(() => ({ publishBoltEvent: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock('../src/utils/bolt-events.js', () => ({ publishBoltEvent }));
// No job here reaches object storage: every seeded document row has no object key, and the branch
// that says so is only reachable once the row itself was found.
vi.mock('../src/utils/storage.js', () => ({ getObjectBuffer: vi.fn(async () => null) }));

if (IN_CI && !usable) {
  describe('worker jobs under RLS enforce (#447)', () => {
    it('has a superuser DATABASE_URL and a NOBYPASSRLS RLS_PROBE_DATABASE_URL in CI', () => {
      throw new Error('RLS_PROBE_DATABASE_URL / DATABASE_URL missing in CI; see scripts/ci/create-rls-probe-role.sql');
    });
  });
}

type LogCall = { level: string; obj: unknown; msg: string };

function makeLogger(): Logger & { calls: LogCall[]; said: (re: RegExp) => boolean } {
  const calls: LogCall[] = [];
  const rec = (level: string) => (obj: unknown, msg?: string) => {
    calls.push({ level, obj, msg: typeof obj === 'string' ? obj : (msg ?? '') });
  };
  const logger = {
    calls,
    said: (re: RegExp) => calls.some((c) => re.test(c.msg)),
    info: rec('info'),
    warn: rec('warn'),
    error: rec('error'),
    debug: rec('debug'),
    child: () => logger,
  };
  return logger as unknown as Logger & { calls: LogCall[]; said: (re: RegExp) => boolean };
}

const asJob = <T>(data: T): Job<T> => ({ id: `rls-${randomUUID()}`, data, attemptsMade: 0 }) as unknown as Job<T>;

(usable ? describe : describe.skip)('worker jobs under RLS enforce (#447)', () => {
  const admin = postgres(ADMIN_URL ?? 'postgres://x@localhost:1/x', { max: 2, onnotice: () => {} });
  const probe = postgres(PROBE_URL ?? 'postgres://x@localhost:1/x', { max: 1, onnotice: () => {} });
  const tag = Date.now().toString(36);
  const org = randomUUID();
  const user = randomUUID();
  const project = randomUUID();
  const sprint = randomUUID();
  const task = randomUUID();
  const contract = randomUUID();
  const obligation = randomUUID();
  const deadline = randomUUID();
  const proposal = randomUUID();
  const engagement = randomUUID();
  const extractionRun = randomUUID();
  const request = randomUUID();
  const offer = randomUUID();
  const runner = randomUUID();
  const delivery = randomUUID();
  const deadDelivery = randomUUID();
  const channel = randomUUID();
  const subscription = randomUUID();
  const scheduled = randomUUID();
  let dbModule: typeof import('../src/utils/db.js') | undefined;

  beforeAll(async () => {
    const smtp = { host: '8.8.8.8', port: 587, from: 'skipper@gilligantravel.example' };
    await admin`INSERT INTO organizations (id, name, slug, settings)
                VALUES (${org}, 'Gilligan Travel Worker Jobs', ${`worker-jobs-${tag}`}, ${admin.json({ smtp })})`;
    await admin`INSERT INTO users (id, org_id, email, display_name, password_hash)
                VALUES (${user}, ${org}, ${`skipper-jobs-${tag}@gilligantravel.example`}, 'Skipper', 'x')`;
    await admin`INSERT INTO projects (id, org_id, name, slug) VALUES (${project}, ${org}, 'Lagoon Hut Rebuild', ${`lagoon-${tag}`})`;
    await admin`INSERT INTO sprints (id, project_id, name) VALUES (${sprint}, ${project}, 'Coconut Sprint')`;
    await admin`INSERT INTO tasks (id, project_id, org_id, human_id, title, sprint_id, due_date)
                VALUES (${task}, ${project}, ${org}, ${`LAG-${tag}`}, 'Patch the hut roof', ${sprint}, CURRENT_DATE - 3)`;

    // Bulwark: an expired notice proposal whose draft the reconcile must reset.
    await admin`INSERT INTO bulwark_contracts (id, organization_id, title, bin_asset_id, created_by)
                VALUES (${contract}, ${org}, 'Lagoon Hut Subcontract', ${randomUUID()}, ${user})`;
    await admin`INSERT INTO bulwark_obligations (id, organization_id, contract_id, dedup_key, obligation_type, title, review_status)
                VALUES (${obligation}, ${org}, ${contract}, ${`k-${tag}`}, 'notice', 'Notice of rescue sighting', 'confirmed')`;
    await admin`INSERT INTO agent_proposals (id, org_id, actor_id, proposer_kind, proposed_action, proposed_payload, status, expires_at)
                VALUES (${proposal}, ${org}, ${user}, 'agent', 'bulwark.send_notice',
                        ${admin.json({ bulwark_draft_id: deadline })}, 'expired', now() - interval '1 hour')`;
    await admin`INSERT INTO bulwark_notice_deadlines (id, organization_id, obligation_id, contract_id, triggering_event_id, anchor_source,
                                                      triggered_at, resolved_timezone, due_at, notice_status, notice_proposal_id)
                VALUES (${deadline}, ${org}, ${obligation}, ${contract}, ${randomUUID()}, 'logged_at', now(), 'UTC',
                        now() + interval '7 days', 'proposed', ${proposal})`;

    // Burn and Bursar: document rows with no object key, plus a running extraction run.
    await admin`INSERT INTO burn_engagements (id, organization_id, title, chain_root_id, created_by)
                VALUES (${engagement}, ${org}, 'Coconut Radio SOW', ${engagement}, ${user})`;
    await admin`INSERT INTO burn_extraction_runs (id, organization_id, engagement_id, status)
                VALUES (${extractionRun}, ${org}, ${engagement}, 'running')`;
    await admin`INSERT INTO bursar_requests (id, organization_id, title, created_by) VALUES (${request}, ${org}, 'Raft lumber RFP', ${user})`;
    await admin`INSERT INTO bursar_offers (id, organization_id, request_id, created_by) VALUES (${offer}, ${org}, ${request}, ${user})`;

    // Agent webhooks: a pending delivery to a runner whose hook is off, and a dead-lettered one.
    await admin`INSERT INTO agent_runners (id, org_id, user_id, name) VALUES (${runner}, ${org}, ${user}, 'Professor bot')`;
    await admin`INSERT INTO agent_webhook_deliveries (id, org_id, runner_id, event_id, event_source, event_type, payload, status)
                VALUES (${delivery}, ${org}, ${runner}, ${randomUUID()}, 'bam', 'task.created', ${admin.json({})}, 'pending')`;
    await admin`INSERT INTO agent_webhook_deliveries (id, org_id, runner_id, event_id, event_source, event_type, payload, status, attempt_count, last_attempt_at)
                VALUES (${deadDelivery}, ${org}, ${runner}, ${randomUUID()}, 'bam', 'task.updated', ${admin.json({})}, 'dead_lettered', 8, now())`;

    // Banter: a channel subscription whose agent policy is switched off, and a scheduled post.
    await admin`INSERT INTO banter_channels (id, org_id, name, slug, created_by, type)
                VALUES (${channel}, ${org}, 'rescue-watch', ${`rescue-watch-${tag}`}, ${user}, 'public')`;
    await admin`INSERT INTO banter_agent_subscriptions (id, org_id, subscriber_user_id, channel_id, pattern_spec, opted_in_by)
                VALUES (${subscription}, ${org}, ${user}, ${channel}, ${admin.json({ kind: 'interrogative' })}, ${user})`;
    await admin`INSERT INTO agent_policies (agent_user_id, org_id, updated_by, enabled) VALUES (${user}, ${org}, ${user}, false)`;
    await admin`INSERT INTO banter_scheduled_messages (id, org_id, channel_id, author_id, content, scheduled_at)
                VALUES (${scheduled}, ${org}, ${channel}, ${user}, 'Sighting drill at noon', now() + interval '1 hour')`;

    // Braid and Basis settings, so their enumerators list the org.
    await admin`INSERT INTO braid_org_settings (organization_id, rescan_max_age_days) VALUES (${org}, 30)`;
    await admin`INSERT INTO basis_org_settings (organization_id) VALUES (${org})`;

    dbModule = await import('../src/utils/db.js');
    dbModule.createDb(PROBE_URL as string);
  });

  afterAll(async () => {
    await dbModule?.closeDb();
    const del = async (q: Promise<unknown>) => {
      await q.catch(() => {});
    };
    await del(admin`DELETE FROM basis_org_settings WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM braid_org_settings WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM banter_scheduled_messages WHERE org_id = ${org}`);
    await del(admin`DELETE FROM agent_policies WHERE org_id = ${org}`);
    await del(admin`DELETE FROM banter_agent_subscriptions WHERE org_id = ${org}`);
    await del(admin`DELETE FROM banter_channels WHERE org_id = ${org}`);
    await del(admin`DELETE FROM agent_webhook_deliveries WHERE org_id = ${org}`);
    await del(admin`DELETE FROM agent_runners WHERE org_id = ${org}`);
    await del(admin`DELETE FROM bursar_offers WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM bursar_requests WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM burn_extraction_runs WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM burn_engagements WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM bulwark_notice_deadlines WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM agent_proposals WHERE org_id = ${org}`);
    await del(admin`DELETE FROM bulwark_obligations WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM bulwark_contracts WHERE organization_id = ${org}`);
    await del(admin`DELETE FROM tasks WHERE project_id = ${project}`);
    await del(admin`DELETE FROM sprints WHERE project_id = ${project}`);
    await del(admin`DELETE FROM projects WHERE id = ${project}`);
    await del(admin`DELETE FROM users WHERE id = ${user}`);
    await del(admin`DELETE FROM organizations WHERE id = ${org}`);
    await admin.end();
    await probe.end();
  });

  it('the probe role is RLS-bound: with no org bound it sees none of the org rows', async () => {
    const [role] = await probe`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    expect(await probe`SELECT id FROM tasks WHERE id = ${task}`).toHaveLength(0);
    expect(await probe`SELECT id FROM bulwark_contracts WHERE id = ${contract}`).toHaveLength(0);
    expect(await probe`SELECT id FROM agent_webhook_deliveries WHERE id = ${delivery}`).toHaveLength(0);
    expect(await probe`SELECT id FROM organizations WHERE id = ${org}`).toHaveLength(0);
  });

  it('the definer enumerators and resolvers find the org on the probe role (migrations 0325, 0371)', async () => {
    const { listOrgIds, resolveOrgId } = await import('../src/utils/org-scope.js');
    expect(await listOrgIds('agent_proposal_decided', ['bulwark.send_notice'])).toContain(org);
    expect(await listOrgIds('agent_webhook_dead_letter', new Date(Date.now() - 15 * 60_000))).toContain(org);
    expect(await listOrgIds('bam_overdue_task')).toContain(org);
    expect(await listOrgIds('banter_scheduled_pending')).toContain(org);
    expect(await listOrgIds('basis_engine')).toContain(org);
    expect(await listOrgIds('braid_engine')).toContain(org);
    expect(await resolveOrgId('project', project)).toBe(org);
    expect(await resolveOrgId('task', task)).toBe(org);
    expect(await resolveOrgId('agent_webhook_delivery', delivery)).toBe(org);
    expect(await resolveOrgId('banter_scheduled_message', scheduled)).toBe(org);
    expect(await resolveOrgId('project', randomUUID())).toBeNull();
  });

  it('orgDb() refuses to run outside a scope, so a lost binding fails loudly', async () => {
    const { orgDb } = await import('../src/utils/org-scope.js');
    expect(() => orgDb()).toThrow(/outside withOrgScope/);
  });

  it('bulwark-extract finds the contract (and stops only at its missing object key)', async () => {
    const { processBulwarkExtractJob } = await import('../src/jobs/bulwark-extract.job.js');
    const logger = makeLogger();
    const post = vi.fn();
    const job = { ...asJob({ org_id: org, contract_id: contract }), timestamp: Date.now(), updateData: vi.fn() };
    await processBulwarkExtractJob(job as never, logger, { post: post as never, sleep: async () => {} });
    expect(logger.said(/contract not found/)).toBe(false);
    expect(logger.said(/bin asset has no object key/)).toBe(true);
  });

  it('bulwark-proposal-reconcile resets the expired proposal draft', async () => {
    const { processBulwarkProposalReconcileJob } = await import('../src/jobs/bulwark-proposal-reconcile.job.js');
    await processBulwarkProposalReconcileJob(asJob({ organization_id: org }) as never, makeLogger());
    const [d] = await admin`SELECT notice_status, notice_proposal_id FROM bulwark_notice_deadlines WHERE id = ${deadline}`;
    expect(d).toEqual({ notice_status: 'none', notice_proposal_id: null });
  });

  it('burn-extract-deliverables finds the engagement, and its DLQ fails the running run', async () => {
    const { processBurnExtractDeliverablesJob, burnExtractDeliverablesDlq } = await import(
      '../src/jobs/burn-extract-deliverables.job.js'
    );
    const logger = makeLogger();
    await processBurnExtractDeliverablesJob(asJob({ organization_id: org, engagement_id: engagement }) as never, logger);
    expect(logger.said(/engagement not found/)).toBe(false);
    expect(logger.said(/no bin asset \/ object key/)).toBe(true);

    await burnExtractDeliverablesDlq({ organization_id: org, engagement_id: engagement } as never, new Error('gave up'), makeLogger());
    const [run] = await admin`SELECT status, error FROM burn_extraction_runs WHERE id = ${extractionRun}`;
    expect(run).toEqual({ status: 'failed', error: 'gave up' });
  });

  it('bursar-parse-offer finds the offer (and stops only at its missing document)', async () => {
    const { processBursarParseOfferJob } = await import('../src/jobs/bursar-parse-offer.job.js');
    const logger = makeLogger();
    await processBursarParseOfferJob(asJob({ organization_id: org, offer_id: offer }) as never, logger);
    expect(logger.said(/offer not found/)).toBe(false);
    expect(logger.said(/no inline text and no pinned Bin version/)).toBe(true);
  });

  it('agent-webhook-dispatch resolves the delivery org and fails a delivery to a disabled hook', async () => {
    const { processAgentWebhookDispatchJob } = await import('../src/jobs/agent-webhook-dispatch.job.js');
    await processAgentWebhookDispatchJob(asJob({ delivery_id: delivery }) as never, {} as never, makeLogger());
    const [d] = await admin`SELECT status, last_error FROM agent_webhook_deliveries WHERE id = ${delivery}`;
    expect(d).toEqual({ status: 'failed', last_error: 'Runner webhook disabled or URL cleared' });
  });

  it('agent-webhook-dlq surfaces the org dead-lettered delivery', async () => {
    const { processAgentWebhookDlqJob } = await import('../src/jobs/agent-webhook-dlq.job.js');
    publishBoltEvent.mockClear();
    await processAgentWebhookDlqJob(asJob({}) as never, makeLogger());
    const mine = publishBoltEvent.mock.calls.filter((c) => (c as unknown[])[3] === org);
    expect(mine.map((c) => ((c as unknown[])[2] as { delivery_id: string }).delivery_id)).toEqual([deadDelivery]);
  });

  it('banter-pattern-match lists the channel subscription and reads the switched-off agent policy', async () => {
    const { buildProductionDeps } = await import('../src/jobs/banter-pattern-match.job.js');
    const deps = buildProductionDeps({} as never, makeLogger(), { apiInternalUrl: 'http://localhost:1', internalServiceSecret: 'x' });
    const subs = await deps.listActiveSubscriptions(channel);
    expect(subs.map((s) => s.id)).toEqual([subscription]);
    // Unbound, the §15 kill switch read no row and a disabled agent matched as if unrestricted.
    // The read goes through agent_policy_gate_row (0374), so it finds the row on the probe role
    // with no org bound at all, as it must for an agent acting outside its home org (#461).
    expect(await deps.loadAgentPolicy(user)).toMatchObject({ enabled: false });
    // An agent with no row reads null, which the shared decision denies.
    expect(await deps.loadAgentPolicy(randomUUID())).toBeNull();
    await deps.markMatched(subscription, org);
    const [s] = await admin`SELECT match_count FROM banter_agent_subscriptions WHERE id = ${subscription}`;
    expect(s?.match_count).toBe(1);
  });

  it('banter-scheduled-post reconcile re-enqueues the org pending post', async () => {
    const { reconcileScheduledPosts } = await import('../src/jobs/banter-scheduled-post.job.js');
    const queued: string[] = [];
    await reconcileScheduledPosts(async (_jobId, data) => {
      queued.push(data.scheduled_message_id);
    }, makeLogger());
    expect(queued).toContain(scheduled);
  });

  it('bam-task-overdue-sweep alerts the overdue task and stamps it', async () => {
    const { processBamTaskOverdueSweepJob } = await import('../src/jobs/bam-task-overdue-sweep.job.js');
    publishBoltEvent.mockClear();
    await processBamTaskOverdueSweepJob(asJob({ organization_id: org }) as never, makeLogger());
    expect(publishBoltEvent.mock.calls.some((c) => (c as unknown[])[0] === 'task.overdue' && (c as unknown[])[3] === org)).toBe(true);
    const [t] = await admin`SELECT overdue_alerted_at FROM tasks WHERE id = ${task}`;
    expect(t?.overdue_alerted_at).not.toBeNull();
  });

  it('export reads the project tasks', async () => {
    const { processExportJob } = await import('../src/jobs/export.job.js');
    const logger = makeLogger();
    await processExportJob(asJob({ project_id: project, format: 'json', user_id: user }) as never, logger);
    const done = logger.calls.find((c) => /Export generated successfully/.test(c.msg));
    expect((done?.obj as { taskCount?: number } | undefined)?.taskCount).toBe(1);
  });

  it('sprint-close completes the sprint', async () => {
    const { processSprintCloseJob } = await import('../src/jobs/sprint-close.job.js');
    await processSprintCloseJob(asJob({ sprint_id: sprint, project_id: project }) as never, makeLogger());
    const [s] = await admin`SELECT status, closed_at FROM sprints WHERE id = ${sprint}`;
    expect(s?.status).toBe('completed');
    expect(s?.closed_at).not.toBeNull();
  });

  it('braid-candidate-retention and braid-rescan sweep the org', async () => {
    const { processBraidCandidateRetentionJob } = await import('../src/jobs/braid-candidate-retention.job.js');
    const retention = makeLogger();
    await processBraidCandidateRetentionJob(asJob({ organization_id: org }) as never, retention);
    const done = retention.calls.find((c) => /braid-candidate-retention: done/.test(c.msg));
    expect((done?.obj as { orgsSwept?: number } | undefined)?.orgsSwept).toBe(1);

    const { processBraidRescanJob } = await import('../src/jobs/braid-rescan.job.js');
    await processBraidRescanJob(asJob({ organization_id: org }) as never, { add: vi.fn() } as never, makeLogger());
    const [s] = await admin`SELECT last_rescan_at FROM braid_org_settings WHERE organization_id = ${org}`;
    expect(s?.last_rescan_at).not.toBeNull();
  });

  it("the org's own SMTP relay is read (it was silently skipped for the platform relay)", async () => {
    const { getSmtpConfigForOrg } = await import('../src/utils/smtp-config.js');
    const { getDb } = await import('../src/utils/db.js');
    const cfg = await getSmtpConfigForOrg(getDb(), org, {} as never);
    expect(cfg).toMatchObject({ layer: 'org', host: '8.8.8.8' });
  });
});
