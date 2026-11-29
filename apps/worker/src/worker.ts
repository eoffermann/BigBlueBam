import 'dotenv/config';
import { Queue, type Job, type QueueOptions } from 'bullmq';
// #315: every Worker records itself for graceful shutdown at construction; never import Worker
// from bullmq here (lib/worker-shutdown.test.ts enforces it).
import { Worker, workerRegistry } from './lib/worker-registry.js';
import Redis from 'ioredis';
import pino from 'pino';
import { loadEnv } from './env.js';
import { createDb, closeDb, getDb } from './utils/db.js';
import { recordWorkerError } from './utils/record-error.js';
import { processEmailJob, type EmailJobData } from './jobs/email.job.js';
import { processNotificationJob, type NotificationJobData } from './jobs/notification.job.js';
import { processSprintCloseJob, type SprintCloseJobData } from './jobs/sprint-close.job.js';
import { processExportJob, type ExportJobData } from './jobs/export.job.js';
import { processBanterNotificationJob, type BanterNotificationJobData } from './jobs/banter-notification.job.js';
import { processBanterRetentionJob, type BanterRetentionJobData } from './jobs/banter-retention.job.js';
import { processBanterUploadSweepJob, type BanterUploadSweepJobData } from './jobs/banter-upload-sweep.job.js';
import { processBackupJob, type BackupJobData } from './jobs/backup-database.job.js';
import { processRestoreJob, type RestoreJobData } from './jobs/restore-database.job.js';
import { processBanterTranscriptionJob, type BanterTranscriptionJobData } from './jobs/banter-transcription.job.js';
import { processHelpdeskTaskCreateJob, type HelpdeskTaskCreateJobData } from './jobs/helpdesk-task-create.job.js';
import { processBeaconVectorSyncJob, type BeaconVectorSyncJobData } from './jobs/beacon-vector-sync.job.js';
import { processBeaconExpirySweepJob, type BeaconExpirySweepJobData } from './jobs/beacon-expiry-sweep.job.js';
import { processLivekitIpDriftJob, type LivekitIpDriftJobData } from './jobs/livekit-ip-drift.job.js';
import { processTurnCertExpiryJob, type TurnCertExpiryJobData } from './jobs/turn-cert-expiry.job.js';
import { processBearingSnapshotJob, type BearingSnapshotJobData } from './jobs/bearing-snapshot.job.js';
import { processBasisPartitionProvisionJob, type BasisPartitionProvisionJobData } from './jobs/basis-partition-provision.job.js';
import { processBasisMetricSnapshotJob, type BasisMetricSnapshotJobData } from './jobs/basis-metric-snapshot.job.js';
import { processBasisMovementScanJob, type BasisMovementScanJobData } from './jobs/basis-movement-scan.job.js';
import { processBasisExplainJob, type BasisExplainJobData } from './jobs/basis-explain.job.js';
import { processBasisRetentionSweepJob, type BasisRetentionSweepJobData } from './jobs/basis-retention-sweep.job.js';
import { processBearingRecomputeJob, type BearingRecomputeJobData } from './jobs/bearing-recompute.job.js';
import { processBearingDigestJob, type BearingDigestJobData } from './jobs/bearing-digest.job.js';
import { processBoltExecuteJob, type BoltExecuteJobData } from './jobs/bolt-execute.job.js';
import {
  processBoltScheduleTickJob,
  type BoltScheduleTickJobData,
} from './jobs/bolt-schedule-tick.job.js';
import { processBlastSendJob, type BlastSendJobData } from './jobs/blast-send.job.js';
import { processBondStaleDealsJob, type BondStaleDealsJobData } from './jobs/bond-stale-deals.job.js';
import {
  processBamTaskOverdueSweepJob,
  type BamTaskOverdueSweepJobData,
} from './jobs/bam-task-overdue-sweep.job.js';
import {
  processBillPdfGenerateJob,
  type BillPdfGenerateJobData,
} from './jobs/bill-pdf-generate.job.js';
import {
  processBillEmailSendJob,
  type BillEmailSendJobData,
} from './jobs/bill-email-send.job.js';
import {
  processBillOverdueReminderJob,
  type BillOverdueReminderJobData,
} from './jobs/bill-overdue-reminder.job.js';
import {
  processBillRecurringGenerateJob,
  type BillRecurringGenerateJobData,
} from './jobs/bill-recurring-generate.job.js';
import {
  processBlankConfirmationEmailJob,
  type BlankConfirmationEmailJobData,
} from './jobs/blank-confirmation-email.job.js';
import {
  processBlankFileProcessJob,
  type BlankFileProcessJobData,
} from './jobs/blank-file-process.job.js';
import {
  processBenchReportDeliverJob,
  type BenchReportDeliverJobData,
} from './jobs/bench-report-deliver.job.js';
import {
  processBenchMvRefreshJob,
  type BenchMvRefreshJobData,
} from './jobs/bench-mv-refresh.job.js';
import { processBriefEmbedJob, type BriefEmbedJobData } from './jobs/brief-embed.job.js';
import { processBriefSnapshotJob, type BriefSnapshotJobData } from './jobs/brief-snapshot.job.js';
import { processBriefExportJob, type BriefExportJobData } from './jobs/brief-export.job.js';
import { processBriefCleanupJob, type BriefCleanupJobData } from './jobs/brief-cleanup.job.js';
import {
  processHelpdeskSlaMonitorJob,
  type HelpdeskSlaMonitorJobData,
} from './jobs/helpdesk-sla-monitor.job.js';
import {
  processBearingWatcherNotifyJob,
  type BearingWatcherNotifyJobData,
} from './jobs/bearing-watcher-notify.job.js';
import {
  processBoardThumbnailJob,
  type BoardThumbnailJobData,
} from './jobs/board-thumbnail.job.js';
import {
  processBoltExecutionCleanupJob,
  type BoltExecutionCleanupJobData,
} from './jobs/bolt-execution-cleanup.job.js';
import {
  processBondBulkScoreJob,
  type BondBulkScoreJobData,
} from './jobs/bond-bulk-score.job.js';
import {
  processHelpdeskEmailNotifyJob,
  type HelpdeskEmailNotifyJobData,
} from './jobs/helpdesk-email-notify.job.js';
// §13 Wave 4 scheduled banter
import {
  processBanterScheduledPostJob,
  reconcileScheduledPosts,
  type BanterScheduledPostJobData,
} from './jobs/banter-scheduled-post.job.js';
// §1 Wave 5 banter subs
import { startBanterPatternMatchConsumer } from './jobs/banter-pattern-match.job.js';
// Banter Feed fan-in (docs/plans/banter-feed-design-document.md §10)
import {
  processBanterFeedFaninJob,
  type BanterFeedFaninJobData,
} from './jobs/banter-feed-fanin.job.js';
// §20 Wave 5 webhooks
import {
  processAgentWebhookDispatchJob,
  type AgentWebhookDispatchJobData,
} from './jobs/agent-webhook-dispatch.job.js';
import {
  processAgentWebhookDlqJob,
  type AgentWebhookDlqJobData,
} from './jobs/agent-webhook-dlq.job.js';
// Slack workspace -> Banter importer (docs/plans/slack-import-design.md).
import {
  processSlackImportJob,
  type SlackImportJobData,
} from './jobs/slack-import.job.js';
// Phase 0 task Links field — external-URL title fetch, enqueued by the Bam
// api when a link is added without a title (docs/plans/bam-csv-import-plan.md §4.3).
import {
  processTaskLinkTitleFetchJob,
  type TaskLinkTitleFetchJobData,
} from './jobs/task-link-title-fetch.job.js';
// Issue #186: replay of GitHub webhook deliveries the api could not apply inline.
import { processGithubDeliveryRetryJob } from './jobs/github-delivery-retry.job.js';
import { GITHUB_DELIVERY_RETRY_QUEUE, type GithubDeliveryRetryJobData } from '@bigbluebam/shared';
// §13 Bureau presence reaper — sweep sessions whose Redis TTL has lapsed,
// emit room_leave + presence_delta, close the durable session row.
import {
  processBureauPresenceReapJob,
  type BureauPresenceReapJobData,
} from './jobs/bureau-presence-reap.js';
import {
  processBureauChatExpiryJob,
  type BureauChatExpiryJobData,
} from './jobs/bureau-chat-expiry.job.js';
// §10 Bureau summon fan-out — large-room recipient delivery off the WS hot path.
import {
  processBureauSummonFanoutJob,
  type BureauSummonFanoutJobData,
} from './jobs/bureau-summon-fanout.js';
// §4.3 Bureau knock timeout — fires 30s after a knock is created and auto-
// resolves any still-pending knock as `timed_out`.
import {
  processBureauKnockTimeoutJob,
  type BureauKnockTimeoutJobData,
} from './jobs/bureau-knock-timeout.js';
// Workstream 4: Bureau booking lifecycle — delayed jobs that apply the
// door privacy override at starts_at and clear it at ends_at.
import {
  processBureauBookingActivateJob,
  processBureauBookingReleaseJob,
  type BureauBookingActivateJobData,
  type BureauBookingReleaseJobData,
} from './jobs/bureau-booking-lifecycle.js';
// Workstream 14: Bureau daily analytics rollup. Cron `0 0 * * *` writes one
// row per floor per day into bureau_floor_analytics for Bench dashboards.
import {
  processBureauAnalyticsRollupJob,
  type BureauAnalyticsRollupJobData,
} from './jobs/bureau-analytics-rollup.js';
// Book task #63: external-calendar sync sweep — triggers the Book API's
// internal sync engine for every due connection (ICS feeds today).
import {
  processBookCalendarSyncJob,
  type BookCalendarSyncJobData,
} from './jobs/book-calendar-sync.job.js';
// Bin AV-scan sweep — the suite's first virus scanner. Flips pending bin_assets
// to clean/infected/skipped so the §9.3 serving gate is autonomous.
import {
  processBinAvScanJob,
  type BinAvScanJobData,
} from './jobs/bin-av-scan.job.js';
// Bin media transcode — proxy/poster generation for clean media versions.
import {
  processBinTranscodeJob,
  type BinTranscodeJobData,
} from './jobs/bin-transcode.job.js';
// Bin model processing — FBX/OBJ/STL/... -> GLB proxy + probe (Bay FBX 3D review).
import {
  processBinModelProcessJob,
  type BinModelProcessJobData,
} from './jobs/bin-model-process.job.js';
// Blip telemetry worker jobs (docs/plans/BigBlueBam_Blip_Design_Document.md §4.2,
// §11.2, §12, §14, §23). Queue contracts live in @bigbluebam/shared.
import {
  BLIP_INGEST_QUEUE,
  BLIP_EXPORT_JSONL_QUEUE,
  BLIP_TIMELAPSE_QUEUE,
  BLIP_FIELD_INDEX_QUEUE,
  type BlipIngestJobData,
  type BlipExportJobData,
  type BlipTimelapseJobData,
  type BlipFieldIndexJobData,
} from '@bigbluebam/shared';
import { processBlipIngestJob } from './jobs/blip-ingest.job.js';
import { withRetention } from './lib/job-retention.js';
import {
  processBlipPartitionProvisionJob,
  type BlipPartitionProvisionJobData,
} from './jobs/blip-partition-provision.job.js';
import {
  processBlipRetentionSweepJob,
  type BlipRetentionSweepJobData,
} from './jobs/blip-retention-sweep.job.js';
import {
  processBlipWatchEvalJob,
  type BlipWatchEvalJobData,
} from './jobs/blip-watch-eval.job.js';
import { processBlipFieldIndexJob } from './jobs/blip-field-index.job.js';
import { processBlipExportJsonlJob } from './jobs/blip-export-jsonl.job.js';
import { processBlipTimelapseJob } from './jobs/blip-timelapse.job.js';
// Braid identity-resolution engine (Braid design spec §4 / §6). Queue contract in
// @bigbluebam/shared; the engine + advisory lock live under lib/braid.
import { BRAID_MATCH_ON_INGEST_QUEUE, type BraidMatchOnIngestJobData } from '@bigbluebam/shared';
import {
  processBraidMatchOnIngestJob,
  braidIngestDlq,
} from './jobs/braid-match-on-ingest.job.js';
import {
  processBraidRescanJob,
  type BraidRescanJobData,
} from './jobs/braid-rescan.job.js';
import {
  processBraidProposalReconcileJob,
  type BraidProposalReconcileJobData,
} from './jobs/braid-proposal-reconcile.job.js';
import {
  processBraidCandidateRetentionJob,
  type BraidCandidateRetentionJobData,
} from './jobs/braid-candidate-retention.job.js';

// Bulwark (contract-obligation monitor) engine (Bulwark design spec §4 / §9.2). The 7 bulwark-*
// jobs are thin HTTP callers that invoke the engine over bulwark-api's internal routes. Queue
// contracts live in @bigbluebam/shared.
import {
  BULWARK_EXTRACT_OBLIGATIONS_QUEUE,
  BULWARK_FIRE_ON_EVENT_QUEUE,
  BULWARK_RADAR_SWEEP_QUEUE,
  BULWARK_STATE_RECONCILE_QUEUE,
  BULWARK_PROPOSAL_RECONCILE_QUEUE,
  BULWARK_GATE_RECONCILE_QUEUE,
  BULWARK_RETENTION_QUEUE,
  BULWARK_EXTRACT_REDRIVE_QUEUE,
  type BulwarkExtractObligationsJobData,
  type BulwarkFireOnEventJobData,
  type BulwarkSweepJobData,
} from '@bigbluebam/shared';
import { processBulwarkExtractJob } from './jobs/bulwark-extract.job.js';
import { processBulwarkExtractRedriveJob } from './jobs/bulwark-extract-redrive.job.js';
import { postBulwark } from './jobs/bulwark-shared.js';
import {
  processBulwarkFireOnEventJob,
  bulwarkFireOnEventDlq,
} from './jobs/bulwark-fire-on-event.job.js';
import { processBulwarkRadarSweepJob } from './jobs/bulwark-radar-sweep.job.js';
import { processBulwarkStateReconcileJob } from './jobs/bulwark-state-reconcile.job.js';
import { processBulwarkProposalReconcileJob } from './jobs/bulwark-proposal-reconcile.job.js';
import { processBulwarkGateReconcileJob } from './jobs/bulwark-gate-reconcile.job.js';
import { processBulwarkRetentionJob } from './jobs/bulwark-retention.job.js';

// Burn (contract-consumption monitor) engine (Burn design spec §4 / §8.1). 11 queues: 2 LLM
// families (extract, attribute) use row claims + checkpoints, the rest are thin callers to
// burn-api internal engine routes. Queue contracts live in @bigbluebam/shared.
import {
  BURN_EXTRACT_DELIVERABLES_QUEUE,
  BURN_ATTRIBUTE_BATCH_QUEUE,
  BURN_CLAIM_REAPER_QUEUE,
  BURN_VARIANCE_SWEEP_QUEUE,
  BURN_REVALUE_QUEUE,
  BURN_SILENT_DELIVERABLE_SWEEP_QUEUE,
  BURN_ROLLUP_REFRESH_QUEUE,
  BURN_CALIBRATION_RECOMPUTE_QUEUE,
  BURN_PROPOSAL_RECONCILE_QUEUE,
  BURN_RETENTION_QUEUE,
  BURN_EMBED_SYNC_QUEUE,
  type BurnExtractDeliverablesJobData,
  type BurnSweepJobData,
} from '@bigbluebam/shared';
import { processBurnExtractDeliverablesJob, burnExtractDeliverablesDlq } from './jobs/burn-extract-deliverables.job.js';
import { processBurnAttributeBatchJob } from './jobs/burn-attribute-batch.job.js';
import { processBurnClaimReaperJob } from './jobs/burn-claim-reaper.job.js';
import { processBurnVarianceSweepJob } from './jobs/burn-variance-sweep.job.js';
import { processBurnRevalueJob } from './jobs/burn-revalue.job.js';
import { processBurnSilentDeliverableSweepJob } from './jobs/burn-silent-deliverable-sweep.job.js';
import { processBurnRollupRefreshJob } from './jobs/burn-rollup-refresh.job.js';
import { processBurnCalibrationRecomputeJob } from './jobs/burn-calibration-recompute.job.js';
import { processBurnProposalReconcileJob } from './jobs/burn-proposal-reconcile.job.js';
import { processBurnRetentionJob } from './jobs/burn-retention.job.js';
import { processBurnEmbedSyncJob } from './jobs/burn-embed-sync.job.js';

// Bursar (contract intake / scope-derivation / leveling engine) jobs (Bursar spec 3.2 / 4.1 / 15).
// 10 queues: 3 EVENT-DRIVEN consumers (derive-scope, parse-offer, level) enqueued by bursar-api,
// and 7 SCHEDULED sweeps that are thin HTTP callers to bursar-api's internal engine dispatcher.
// Locks live inside bursar-api. Queue contracts live in @bigbluebam/shared.
import {
  BURSAR_DERIVE_SCOPE_QUEUE,
  BURSAR_PARSE_OFFER_QUEUE,
  BURSAR_LEVEL_QUEUE,
  BURSAR_DRIFT_SWEEP_QUEUE,
  BURSAR_RENEWAL_RADAR_QUEUE,
  BURSAR_MISMATCH_RECONCILE_QUEUE,
  BURSAR_RUN_REAPER_QUEUE,
  BURSAR_DRAFT_RECONCILE_QUEUE,
  BURSAR_WEEKLY_DIGEST_QUEUE,
  BURSAR_RETENTION_QUEUE,
  type BursarDeriveScopeJobData,
  type BursarParseOfferJobData,
  type BursarLevelJobData,
  type BursarSweepJobData,
} from '@bigbluebam/shared';
import { processBursarDeriveScopeJob } from './jobs/bursar-derive-scope.job.js';
import { processBursarParseOfferJob } from './jobs/bursar-parse-offer.job.js';
import { processBursarLevelJob } from './jobs/bursar-level.job.js';
import { processBursarDriftSweepJob } from './jobs/bursar-drift-sweep.job.js';
import { processBursarRenewalRadarJob } from './jobs/bursar-renewal-radar.job.js';
import { processBursarMismatchReconcileJob } from './jobs/bursar-mismatch-reconcile.job.js';
import { processBursarRunReaperJob } from './jobs/bursar-run-reaper.job.js';
import { processBursarDraftReconcileJob } from './jobs/bursar-draft-reconcile.job.js';
import { processBursarWeeklyDigestJob } from './jobs/bursar-weekly-digest.job.js';
import { processBursarRetentionJob } from './jobs/bursar-retention.job.js';
// Bastion (compliance evidence engine) jobs (Bastion spec 7). Thin callers into bastion-api's
// internal engines route; queue contracts live in @bigbluebam/shared.
import {
  BASTION_EVALUATE_TICK_QUEUE,
  BASTION_EVALUATE_RUN_QUEUE,
  BASTION_OUTBOX_DRAIN_QUEUE,
  BASTION_LEDGER_SEAL_QUEUE,
  BASTION_LEDGER_VERIFY_QUEUE,
  BASTION_RUN_REAPER_QUEUE,
  BASTION_EVALUATION_MISSED_QUEUE,
  BASTION_WEEKLY_READINESS_QUEUE,
  BASTION_RETENTION_QUEUE,
  BASTION_EVIDENCE_INGEST_QUEUE,
  BASTION_EVIDENCE_EXPIRY_QUEUE,
  BASTION_GAP_RANK_QUEUE,
  BASTION_PROPOSAL_RECONCILE_QUEUE,
  BASTION_COMPILE_QUEUE,
  BASTION_ATTESTATION_NUDGE_QUEUE,
  BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE,
  BASTION_OBJECT_SWEEP_QUEUE,
  BASTION_OBJECT_BACKUP_QUEUE,
  BASTION_EXPORT_PACKET_QUEUE,
  type BastionObjectBackupJobData,
  type BastionExportPacketJobData,
  type BastionQuestionnaireJobData,
  type BastionCompileJobData,
  type BastionEvaluateRunJobData,
  type BastionSweepJobData,
} from '@bigbluebam/shared';
import { processBastionEvaluateRunJob } from './jobs/bastion-evaluate-run.job.js';
import { processBastionCompileJob } from './jobs/bastion-compile.job.js';
import { processBastionQuestionnaireAutofillJob } from './jobs/bastion-questionnaire-autofill.job.js';
import { makeBastionEngineJob, processBastionEvaluateTickJob } from './jobs/bastion-engines.job.js';
import { postBastion } from './jobs/bastion-shared.js';
import { processBastionObjectBackupJob } from './jobs/bastion-object-backup.job.js';
import { createBastionPacketStorage, processBastionExportPacketJob } from './jobs/bastion-export-packet.job.js';
import { StorageNotConfiguredError } from '@bigbluebam/storage';
import { sql as drizzleSql } from 'drizzle-orm';
import { SCHEDULED_JOB_RETENTION } from './lib/job-retention.js';

const env = loadEnv();

const logger = pino({
  level: env.LOG_LEVEL,
  transport: {
    target: 'pino-pretty',
    options: { colorize: true },
  },
});

logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'Starting BigBlueBam worker');

// Connect to Redis
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });

redis.on('connect', () => logger.info('Connected to Redis'));
redis.on('error', (err) => logger.error({ err }, 'Redis connection error'));

// Connect to Postgres via Drizzle
createDb(env.DATABASE_URL);
logger.info('Connected to Postgres');

// BullMQ connection options
const connection = { connection: redis };

// Bounded retention for every BullMQ queue. Without these bounds BullMQ keeps
// every completed and failed job (and its full payload) in Redis forever, which
// is what filled Redis to its maxmemory cap and, under the noeviction policy,
// blocked ALL enqueues with "OOM command not allowed". Failed jobs are retained
// longer than completed ones so there is still a debugging trail.
const DEFAULT_JOB_OPTS = {
  removeOnComplete: { count: 1000, age: 24 * 3600 }, // keep last 1000 or 24h
  removeOnFail: { count: 5000, age: 7 * 24 * 3600 }, // keep last 5000 or 7d
} as const;

// Factory that stamps DEFAULT_JOB_OPTS onto every queue it creates. Callers may
// pass extra QueueOptions (e.g. a typed generic is applied via makeQueue<T>()),
// and a caller-supplied defaultJobOptions (attempts/backoff/DLQ retention) is
// MERGED over the retention bounds so retry config is preserved while the
// removeOnComplete/removeOnFail caps always apply.
function makeQueue<T = unknown>(name: string, extra: Partial<QueueOptions> = {}): Queue<T> {
  const { defaultJobOptions, ...rest } = extra;
  return new Queue<T>(name, {
    ...rest,
    connection: redis,
    defaultJobOptions: { ...DEFAULT_JOB_OPTS, ...(defaultJobOptions ?? {}) },
  });
}

// Email worker
const emailWorker = new Worker<EmailJobData>(
  'email',
  async (job: Job<EmailJobData>) => {
    await processEmailJob(job, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

emailWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'email' }, 'Job completed');
});

emailWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'email', err }, 'Job failed');
  // Mirror the failure into system_errors so the SuperUser Console's
  // Log Analysis tab can surface it. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'email',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Notifications worker
const notificationWorker = new Worker<NotificationJobData>(
  'notifications',
  async (job: Job<NotificationJobData>) => {
    await processNotificationJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

notificationWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'notifications' }, 'Job completed');
});

notificationWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'notifications', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'notifications',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Sprint close worker
const sprintCloseWorker = new Worker<SprintCloseJobData>(
  'sprint-close',
  async (job: Job<SprintCloseJobData>) => {
    await processSprintCloseJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

sprintCloseWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'sprint-close' }, 'Job completed');
});

sprintCloseWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'sprint-close', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'sprint-close',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Export worker
const exportWorker = new Worker<ExportJobData>(
  'export',
  async (job: Job<ExportJobData>) => {
    await processExportJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

exportWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'export' }, 'Job completed');
});

exportWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'export', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'export',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Banter notification worker
const banterNotificationWorker = new Worker<BanterNotificationJobData>(
  'banter-notifications',
  async (job: Job<BanterNotificationJobData>) => {
    await processBanterNotificationJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

banterNotificationWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'banter-notifications' }, 'Job completed');
});

banterNotificationWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-notifications', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'banter-notifications',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Banter data retention worker
const banterRetentionWorker = new Worker<BanterRetentionJobData>(
  'banter-retention',
  async (job: Job<BanterRetentionJobData>) => {
    await processBanterRetentionJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

banterRetentionWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'banter-retention' }, 'Job completed');
});

banterRetentionWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-retention', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'banter-retention',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Banter call transcription worker (post-call STT via voice-agent)
const banterTranscriptionWorker = new Worker<BanterTranscriptionJobData>(
  'banter-transcription',
  async (job: Job<BanterTranscriptionJobData>) => {
    await processBanterTranscriptionJob(job, env, logger);
  },
  { ...connection, concurrency: 2 },
);

banterTranscriptionWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'banter-transcription' }, 'Job completed');
});

banterTranscriptionWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-transcription', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'banter-transcription',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// §13 Wave 4 scheduled banter — delayed and quiet-hours-deferred post delivery.
const banterScheduledPostWorker = new Worker<BanterScheduledPostJobData>(
  'banter-scheduled-post',
  async (job: Job<BanterScheduledPostJobData>) => {
    await processBanterScheduledPostJob(job, redis, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

banterScheduledPostWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'banter-scheduled-post' }, 'Job completed');
});

banterScheduledPostWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-scheduled-post', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'banter-scheduled-post',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Schedule banter retention as a daily cron (1 AM UTC, offset from other sweeps)
const banterRetentionQueue = makeQueue('banter-retention');
banterRetentionQueue
  .upsertJobScheduler(
    'banter-retention-daily',
    { pattern: '0 1 * * *' }, // 1 AM daily
    withRetention({ name: 'daily-retention', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register banter retention scheduler'));

// Banter abandoned-upload sweep (#501): staging objects and never-posted uploads whose grant
// has lapsed and that no attachment row names. Bounded per run; see the job for the rule.
const banterUploadSweepWorker = new Worker<BanterUploadSweepJobData>(
  'banter-upload-sweep',
  async (job: Job<BanterUploadSweepJobData>) => {
    await processBanterUploadSweepJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

banterUploadSweepWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'banter-upload-sweep' }, 'Job completed');
});

banterUploadSweepWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-upload-sweep', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'banter-upload-sweep',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

const banterUploadSweepQueue = makeQueue('banter-upload-sweep');
banterUploadSweepQueue
  .upsertJobScheduler(
    'banter-upload-sweep-daily',
    { pattern: '30 1 * * *' }, // 1:30 AM daily, after banter-retention
    withRetention({ name: 'daily-upload-sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register banter upload sweep scheduler'));

// Helpdesk task-create worker (HB-23 — async fallback for ticket→task creation)
const helpdeskTaskCreateWorker = new Worker<HelpdeskTaskCreateJobData>(
  'helpdesk-task-create',
  async (job: Job<HelpdeskTaskCreateJobData>) => {
    await processHelpdeskTaskCreateJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

helpdeskTaskCreateWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'helpdesk-task-create' }, 'Job completed');
});

helpdeskTaskCreateWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'helpdesk-task-create', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'helpdesk-task-create',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Beacon vector sync worker
const beaconVectorSyncWorker = new Worker<BeaconVectorSyncJobData>(
  'beacon-vector-sync',
  async (job: Job<BeaconVectorSyncJobData>) => {
    await processBeaconVectorSyncJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

beaconVectorSyncWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'beacon-vector-sync' }, 'Job completed');
});

beaconVectorSyncWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'beacon-vector-sync', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'beacon-vector-sync',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Beacon expiry sweep worker (Fridge Cleanout §6.1 — daily cron)
const beaconExpirySweepWorker = new Worker<BeaconExpirySweepJobData>(
  'beacon-expiry-sweep',
  async (job: Job<BeaconExpirySweepJobData>) => {
    await processBeaconExpirySweepJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

beaconExpirySweepWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'beacon-expiry-sweep' }, 'Job completed');
});

beaconExpirySweepWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'beacon-expiry-sweep', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'beacon-expiry-sweep',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Schedule the expiry sweep as a daily repeatable job
const beaconExpirySweepQueue = makeQueue('beacon-expiry-sweep');
beaconExpirySweepQueue.upsertJobScheduler(
  'beacon-expiry-sweep-daily',
  { pattern: '0 3 * * *' }, // 3 AM daily
  withRetention({ name: 'daily-sweep', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register beacon expiry sweep scheduler'));

// LiveKit address-drift watchdog (hourly). Compares the public IP
// LiveKit is advertising (advertised.json, rendered by the
// livekit-config service) against a fresh STUN detection, and writes a
// LIVEKIT_WAN_IP_DRIFT row to system_errors with the remediation
// command when the ISP rotated the address out from under the running
// config. The worker can't restart containers, so loud-and-actionable
// is the contract here.
const livekitIpDriftWorker = new Worker<LivekitIpDriftJobData>(
  'livekit-ip-drift',
  async (job: Job<LivekitIpDriftJobData>) => {
    await processLivekitIpDriftJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

livekitIpDriftWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'livekit-ip-drift' }, 'Job completed');
});

livekitIpDriftWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'livekit-ip-drift', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'livekit-ip-drift',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Hourly at :17 — offset from the pile of on-the-hour jobs.
const livekitIpDriftQueue = makeQueue('livekit-ip-drift');
livekitIpDriftQueue.upsertJobScheduler(
  'livekit-ip-drift-hourly',
  { pattern: '17 * * * *' },
  withRetention({ name: 'drift-check', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register livekit ip drift scheduler'));

// TURN-TLS certificate expiry watchdog (daily). On Railway TURN is the
// only media path and the cert is delivered as env-var PEMs (no
// auto-renew possible) — an expired cert silently kills calling, so the
// worker warns the Log at T-14 days with the exact renewal steps. The
// job no-ops when LIVEKIT_TURN_CHECK_TARGET is unset (LAN deploys).
const turnCertExpiryWorker = new Worker<TurnCertExpiryJobData>(
  'turn-cert-expiry',
  async (job: Job<TurnCertExpiryJobData>) => {
    await processTurnCertExpiryJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

turnCertExpiryWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'turn-cert-expiry' }, 'Job completed');
});

turnCertExpiryWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'turn-cert-expiry', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'turn-cert-expiry',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

const turnCertExpiryQueue = makeQueue('turn-cert-expiry');
turnCertExpiryQueue.upsertJobScheduler(
  'turn-cert-expiry-daily',
  { pattern: '23 4 * * *' }, // 04:23 UTC daily
  withRetention({ name: 'cert-check', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register turn cert expiry scheduler'));

// Schedule bearing snapshot as a daily repeatable job (midnight UTC)
const bearingSnapshotQueue = makeQueue('bearing-snapshot');
bearingSnapshotQueue.upsertJobScheduler(
  'bearing-snapshot-daily',
  { pattern: '0 0 * * *' }, // midnight UTC
  withRetention({ name: 'daily-snapshot', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register bearing snapshot scheduler'));

// Bearing snapshot worker (daily KR progress snapshots)
const bearingSnapshotWorker = new Worker<BearingSnapshotJobData>(
  'bearing-snapshot',
  async (job: Job<BearingSnapshotJobData>) => {
    await processBearingSnapshotJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

bearingSnapshotWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bearing-snapshot' }, 'Job completed');
});

bearingSnapshotWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bearing-snapshot', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bearing-snapshot',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// ─── Basis (governed metric layer) scheduled jobs ──────────────────────────
// Cron minutes are pinned OFF :00 (the hourly snapshot owns :00) so the
// retention DROP (ACCESS EXCLUSIVE) never overlaps a snapshot write (spec 6).
const basisPartitionProvisionQueue = makeQueue('basis-partition-provision');
basisPartitionProvisionQueue
  .upsertJobScheduler('basis-partition-provision-daily', { pattern: '45 2 * * *' }, withRetention({ name: 'provision', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-partition-provision scheduler'));
new Worker<BasisPartitionProvisionJobData>(
  'basis-partition-provision',
  async (job: Job<BasisPartitionProvisionJobData>) => { await processBasisPartitionProvisionJob(job, logger); },
  { ...connection, concurrency: 1 },
);

const basisSnapshotQueue = makeQueue('basis-metric-snapshot');
basisSnapshotQueue
  .upsertJobScheduler('basis-metric-snapshot-hourly', { pattern: '0 * * * *' }, withRetention({ name: 'snapshot-hour', data: { grain: 'hour' } }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-metric-snapshot hourly scheduler'));
basisSnapshotQueue
  .upsertJobScheduler('basis-metric-snapshot-daily', { pattern: '5 1 * * *' }, withRetention({ name: 'snapshot-day', data: { grain: 'day' } }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-metric-snapshot daily scheduler'));
new Worker<BasisMetricSnapshotJobData>(
  'basis-metric-snapshot',
  async (job: Job<BasisMetricSnapshotJobData>) => { await processBasisMetricSnapshotJob(job, logger); },
  { ...connection, concurrency: 1 },
);

const basisExplainQueue = makeQueue('basis-explain');
basisExplainQueue
  .upsertJobScheduler('basis-explain-narrative', { pattern: '*/10 * * * *' }, withRetention({ name: 'narrate', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-explain scheduler'));
new Worker<BasisExplainJobData>(
  'basis-explain',
  async (job: Job<BasisExplainJobData>) => { await processBasisExplainJob(job, logger); },
  { ...connection, concurrency: 1 },
);

const basisMovementScanQueue = makeQueue('basis-movement-scan');
basisMovementScanQueue
  .upsertJobScheduler('basis-movement-scan-daily', { pattern: '30 4 * * *' }, withRetention({ name: 'scan', data: { grain: 'day' } }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-movement-scan scheduler'));
new Worker<BasisMovementScanJobData>(
  'basis-movement-scan',
  async (job: Job<BasisMovementScanJobData>) => { await processBasisMovementScanJob(job, logger); },
  { ...connection, concurrency: 1 },
);

const basisRetentionSweepQueue = makeQueue('basis-retention-sweep');
basisRetentionSweepQueue
  .upsertJobScheduler('basis-retention-sweep-daily', { pattern: '15 3 * * *' }, withRetention({ name: 'sweep', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register basis-retention-sweep scheduler'));
new Worker<BasisRetentionSweepJobData>(
  'basis-retention-sweep',
  async (job: Job<BasisRetentionSweepJobData>) => { await processBasisRetentionSweepJob(job, logger); },
  { ...connection, concurrency: 1 },
);

// Bearing recompute worker (recalculates KR progress from Bam data)
const bearingRecomputeWorker = new Worker<BearingRecomputeJobData>(
  'bearing-recompute',
  async (job: Job<BearingRecomputeJobData>) => {
    await processBearingRecomputeJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

bearingRecomputeWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bearing-recompute' }, 'Job completed');
});

bearingRecomputeWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bearing-recompute', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bearing-recompute',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bearing digest worker (weekly goals summary)
const bearingDigestWorker = new Worker<BearingDigestJobData>(
  'bearing-digest',
  async (job: Job<BearingDigestJobData>) => {
    await processBearingDigestJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

bearingDigestWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bearing-digest' }, 'Job completed');
});

bearingDigestWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bearing-digest', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bearing-digest',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bearing watcher-notify worker (emails goal watchers on status changes)
const bearingWatcherNotifyWorker = new Worker<BearingWatcherNotifyJobData>(
  'bearing-watcher-notify',
  async (job: Job<BearingWatcherNotifyJobData>) => {
    await processBearingWatcherNotifyJob(job, env, logger);
  },
  { ...connection, concurrency: 1 },
);
bearingWatcherNotifyWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bearing-watcher-notify' }, 'Job completed');
});
bearingWatcherNotifyWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bearing-watcher-notify', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bearing-watcher-notify',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bolt execution worker (runs automation action sequences via MCP tool calls)
const boltExecuteWorker = new Worker<BoltExecuteJobData>(
  'bolt-execute',
  async (job: Job<BoltExecuteJobData>) => {
    await processBoltExecuteJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

boltExecuteWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bolt-execute' }, 'Job completed');
});

boltExecuteWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bolt-execute', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bolt-execute',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bolt schedule tick worker (G2 — scans bolt_schedules every minute and fires
// synthetic cron.fired events for due rows)
const boltScheduleTickWorker = new Worker<BoltScheduleTickJobData>(
  'bolt-schedule',
  async (job: Job<BoltScheduleTickJobData>) => {
    await processBoltScheduleTickJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

boltScheduleTickWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bolt-schedule' }, 'Job completed');
});

boltScheduleTickWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bolt-schedule', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bolt-schedule',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Schedule bolt schedule-tick as a once-a-minute repeating job
const boltScheduleQueue = makeQueue('bolt-schedule');
boltScheduleQueue.upsertJobScheduler(
  'bolt-schedule-tick',
  { pattern: '* * * * *' }, // every minute
  withRetention({ name: 'tick', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register bolt schedule tick scheduler'));

// Blast send worker (processes campaign email delivery)
const blastSendWorker = new Worker<BlastSendJobData>(
  'blast-send',
  async (job: Job<BlastSendJobData>) => {
    await processBlastSendJob(job, env, logger);
  },
  { ...connection, concurrency: 1 }, // serialize campaign sends to respect SMTP rate limits
);

blastSendWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'blast-send' }, 'Job completed');
});

blastSendWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blast-send', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'blast-send',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bond stale-deals worker (daily cron — detects rotting deals and emits bolt events)
const bondStaleDealsWorker = new Worker<BondStaleDealsJobData>(
  'bond-stale-deals',
  async (job: Job<BondStaleDealsJobData>) => {
    await processBondStaleDealsJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

bondStaleDealsWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bond-stale-deals' }, 'Job completed');
});

bondStaleDealsWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bond-stale-deals', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bond-stale-deals',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Schedule bond stale-deals sweep as a daily repeatable job at 02:00 UTC
// (offset from beacon-expiry-sweep @ 03:00 and bearing-snapshot @ 00:00)
const bondStaleDealsQueue = makeQueue('bond-stale-deals');
bondStaleDealsQueue.upsertJobScheduler(
  'bond-stale-deals-daily',
  { pattern: '0 2 * * *' }, // 2 AM daily
  withRetention({ name: 'daily-sweep', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register bond stale-deals scheduler'));

// Bam task-overdue sweep worker (low-latency live path for the task.overdue Bolt event).
// Runs every 30 minutes; emits task.overdue with trigger_at = due_date so it converges on the
// same Bulwark arm key as the 30-min state-reconcile backstop, and stamps overdue_alerted_at for
// idempotency (reset on the task.service due_date-change path).
const bamTaskOverdueSweepWorker = new Worker<BamTaskOverdueSweepJobData>(
  'bam-task-overdue-sweep',
  async (job: Job<BamTaskOverdueSweepJobData>) => {
    await processBamTaskOverdueSweepJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);

bamTaskOverdueSweepWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bam-task-overdue-sweep' }, 'Job completed');
});

bamTaskOverdueSweepWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bam-task-overdue-sweep', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bam-task-overdue-sweep',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Schedule the task-overdue sweep every 30 minutes (low-latency but not hammering; the 30-min
// Bulwark state-reconcile is the durable backstop). Offset to :07 / :37 to avoid the on-the-hour
// and on-the-half-hour job pileups.
const bamTaskOverdueSweepQueue = makeQueue('bam-task-overdue-sweep');
bamTaskOverdueSweepQueue.upsertJobScheduler(
  'bam-task-overdue-sweep-30m',
  { pattern: '7,37 * * * *' }, withRetention(// every 30 minutes at :07 and :37
  { name: 'sweep', data: {} }),
).catch((err) => logger.error({ err }, 'Failed to register bam task-overdue sweep scheduler'));

// ---------------------------------------------------------------------------
// Wave 2C deferred workers (Bill, Blank, Bench, Brief, Helpdesk).
// ---------------------------------------------------------------------------

// Bill PDF-generate worker. Handles direct {workerJobId} jobs and runs a
// repeatable sweep every 2 minutes against pending bill_worker_jobs rows.
const billPdfGenerateWorker = new Worker<BillPdfGenerateJobData>(
  'bill-pdf-generate',
  async (job: Job<BillPdfGenerateJobData>) => {
    await processBillPdfGenerateJob(job, logger, env);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
billPdfGenerateWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bill-pdf-generate' }, 'Job completed');
});
billPdfGenerateWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bill-pdf-generate', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bill-pdf-generate',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const billPdfGenerateQueue = makeQueue('bill-pdf-generate');
billPdfGenerateQueue
  .upsertJobScheduler(
    'bill-pdf-generate-sweep',
    { pattern: '*/2 * * * *' },
    withRetention({ name: 'sweep', data: { sweep: true } }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bill-pdf-generate sweep scheduler'));

// Bill email-send worker.
const billEmailSendWorker = new Worker<BillEmailSendJobData>(
  'bill-email-send',
  async (job: Job<BillEmailSendJobData>) => {
    await processBillEmailSendJob(job, env, logger);
  },
  { ...connection, concurrency: 1 },
);
billEmailSendWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bill-email-send' }, 'Job completed');
});
billEmailSendWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bill-email-send', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bill-email-send',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const billEmailSendQueue = makeQueue('bill-email-send');
billEmailSendQueue
  .upsertJobScheduler(
    'bill-email-send-sweep',
    { pattern: '*/2 * * * *' },
    withRetention({ name: 'sweep', data: { sweep: true } }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bill-email-send sweep scheduler'));

// Bill overdue-reminder worker (daily at 09:00 UTC).
const billOverdueReminderWorker = new Worker<BillOverdueReminderJobData>(
  'bill-overdue-reminder',
  async (job: Job<BillOverdueReminderJobData>) => {
    await processBillOverdueReminderJob(job, env, logger);
  },
  { ...connection, concurrency: 1 },
);
billOverdueReminderWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bill-overdue-reminder' }, 'Job completed');
});
billOverdueReminderWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bill-overdue-reminder', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bill-overdue-reminder',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const billOverdueReminderQueue = makeQueue('bill-overdue-reminder');
billOverdueReminderQueue
  .upsertJobScheduler(
    'bill-overdue-reminder-daily',
    { pattern: '0 9 * * *' },
    withRetention({ name: 'daily', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bill-overdue-reminder scheduler'));

// Bill recurring-invoice generation sweep (daily at 06:00 UTC). Finds active
// schedules due (next_run_at <= now), materialises a draft/finalized invoice
// from each template, and advances next_run_at by the cadence.
const billRecurringGenerateWorker = new Worker<BillRecurringGenerateJobData>(
  'bill-recurring-generate',
  async (job: Job<BillRecurringGenerateJobData>) => {
    await processBillRecurringGenerateJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
billRecurringGenerateWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bill-recurring-generate' }, 'Job completed');
});
billRecurringGenerateWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bill-recurring-generate', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bill-recurring-generate',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const billRecurringGenerateQueue = makeQueue('bill-recurring-generate');
billRecurringGenerateQueue
  .upsertJobScheduler(
    'bill-recurring-generate-daily',
    { pattern: '0 6 * * *' }, // 6 AM UTC daily
    withRetention({ name: 'daily-sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bill-recurring-generate scheduler'));

// Blank confirmation-email worker.
const blankConfirmationEmailWorker = new Worker<BlankConfirmationEmailJobData>(
  'blank-confirmation-email',
  async (job: Job<BlankConfirmationEmailJobData>) => {
    await processBlankConfirmationEmailJob(job, env, redis, logger);
  },
  { ...connection, concurrency: 1 },
);
blankConfirmationEmailWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'blank-confirmation-email' }, 'Job completed');
});
blankConfirmationEmailWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blank-confirmation-email', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'blank-confirmation-email',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const blankConfirmationEmailQueue = makeQueue('blank-confirmation-email');
blankConfirmationEmailQueue
  .upsertJobScheduler(
    'blank-confirmation-email-sweep',
    { pattern: '*/2 * * * *' },
    withRetention({ name: 'sweep', data: { sweep: true } }),
  )
  .catch((err) =>
    logger.error({ err }, 'Failed to register blank-confirmation-email sweep scheduler'),
  );

// Blank file-processing worker.
const blankFileProcessWorker = new Worker<BlankFileProcessJobData>(
  'blank-file-process',
  async (job: Job<BlankFileProcessJobData>) => {
    await processBlankFileProcessJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
blankFileProcessWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'blank-file-process' }, 'Job completed');
});
blankFileProcessWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blank-file-process', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'blank-file-process',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const blankFileProcessQueue = makeQueue('blank-file-process');
blankFileProcessQueue
  .upsertJobScheduler(
    'blank-file-process-sweep',
    { pattern: '*/5 * * * *' },
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register blank-file-process sweep scheduler'));

// Bench scheduled-report delivery worker.
const benchReportDeliverWorker = new Worker<BenchReportDeliverJobData>(
  'bench-report-deliver',
  async (job: Job<BenchReportDeliverJobData>) => {
    await processBenchReportDeliverJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
benchReportDeliverWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bench-report-deliver' }, 'Job completed');
});
benchReportDeliverWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bench-report-deliver', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bench-report-deliver',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Bench materialized-view refresh scheduler (every 5 minutes).
const benchMvRefreshWorker = new Worker<BenchMvRefreshJobData>(
  'bench-mv-refresh',
  async (job: Job<BenchMvRefreshJobData>) => {
    await processBenchMvRefreshJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
benchMvRefreshWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bench-mv-refresh' }, 'Job completed');
});
benchMvRefreshWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bench-mv-refresh', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bench-mv-refresh',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const benchMvRefreshQueue = makeQueue('bench-mv-refresh');
benchMvRefreshQueue
  .upsertJobScheduler(
    'bench-mv-refresh-tick',
    { pattern: '*/5 * * * *' },
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bench-mv-refresh scheduler'));

// Brief document embedding worker (every 5 minutes).
const briefEmbedWorker = new Worker<BriefEmbedJobData>(
  'brief-embed',
  async (job: Job<BriefEmbedJobData>) => {
    await processBriefEmbedJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
briefEmbedWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'brief-embed' }, 'Job completed');
});
briefEmbedWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'brief-embed', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'brief-embed',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const briefEmbedQueue = makeQueue('brief-embed');
briefEmbedQueue
  .upsertJobScheduler(
    'brief-embed-tick',
    { pattern: '*/5 * * * *' },
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register brief-embed scheduler'));

// Brief document snapshot worker (daily at 4 AM UTC).
const briefSnapshotWorker = new Worker<BriefSnapshotJobData>(
  'brief-snapshot',
  async (job: Job<BriefSnapshotJobData>) => {
    await processBriefSnapshotJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
briefSnapshotWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'brief-snapshot' }, 'Job completed');
});
briefSnapshotWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'brief-snapshot', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'brief-snapshot',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const briefSnapshotQueue = makeQueue('brief-snapshot');
briefSnapshotQueue
  .upsertJobScheduler(
    'brief-snapshot-daily',
    { pattern: '0 4 * * *' }, // 4 AM daily
    withRetention({ name: 'daily-snapshot', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register brief-snapshot scheduler'));

// Brief document export worker (on-demand, no schedule).
const briefExportWorker = new Worker<BriefExportJobData>(
  'brief-export',
  async (job: Job<BriefExportJobData>) => {
    await processBriefExportJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
briefExportWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'brief-export' }, 'Job completed');
});
briefExportWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'brief-export', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'brief-export',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Brief cleanup worker (weekly, Sunday 5 AM UTC).
const briefCleanupWorker = new Worker<BriefCleanupJobData>(
  'brief-cleanup',
  async (job: Job<BriefCleanupJobData>) => {
    await processBriefCleanupJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
briefCleanupWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'brief-cleanup' }, 'Job completed');
});
briefCleanupWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'brief-cleanup', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'brief-cleanup',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const briefCleanupQueue = makeQueue('brief-cleanup');
briefCleanupQueue
  .upsertJobScheduler(
    'brief-cleanup-weekly',
    { pattern: '0 5 * * 0' }, // Sunday 5 AM UTC
    withRetention({ name: 'weekly-cleanup', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register brief-cleanup scheduler'));

// Helpdesk SLA monitor (every 5 minutes).
const helpdeskSlaMonitorWorker = new Worker<HelpdeskSlaMonitorJobData>(
  'helpdesk-sla-monitor',
  async (job: Job<HelpdeskSlaMonitorJobData>) => {
    await processHelpdeskSlaMonitorJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
helpdeskSlaMonitorWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'helpdesk-sla-monitor' }, 'Job completed');
});
helpdeskSlaMonitorWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'helpdesk-sla-monitor', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'helpdesk-sla-monitor',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const helpdeskSlaMonitorQueue = makeQueue('helpdesk-sla-monitor');
helpdeskSlaMonitorQueue
  .upsertJobScheduler(
    'helpdesk-sla-monitor-tick',
    { pattern: '*/5 * * * *' },
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register helpdesk-sla-monitor scheduler'));

// Board thumbnail generation worker (on-demand + daily sweep at 04:00 UTC).
const boardThumbnailWorker = new Worker<BoardThumbnailJobData>(
  'board-thumbnail',
  async (job: Job<BoardThumbnailJobData>) => {
    await processBoardThumbnailJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
boardThumbnailWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'board-thumbnail' }, 'Job completed');
});
boardThumbnailWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'board-thumbnail', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'board-thumbnail',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const boardThumbnailQueue = makeQueue('board-thumbnail');
boardThumbnailQueue
  .upsertJobScheduler(
    'board-thumbnail-sweep-daily',
    { pattern: '0 4 * * *' }, // 4 AM daily
    withRetention({ name: 'sweep', data: { sweep: true } }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register board-thumbnail sweep scheduler'));

// Bolt execution cleanup worker (daily at 03:30 UTC).
const boltExecutionCleanupWorker = new Worker<BoltExecutionCleanupJobData>(
  'bolt-execution-cleanup',
  async (job: Job<BoltExecutionCleanupJobData>) => {
    await processBoltExecutionCleanupJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
boltExecutionCleanupWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bolt-execution-cleanup' }, 'Job completed');
});
boltExecutionCleanupWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bolt-execution-cleanup', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bolt-execution-cleanup',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const boltExecutionCleanupQueue = makeQueue('bolt-execution-cleanup');
boltExecutionCleanupQueue
  .upsertJobScheduler(
    'bolt-execution-cleanup-daily',
    { pattern: '30 3 * * *' }, // 3:30 AM daily
    withRetention({ name: 'daily-cleanup', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bolt-execution-cleanup scheduler'));

// Bond bulk lead-score recalculation worker (daily at 05:00 UTC).
const bondBulkScoreWorker = new Worker<BondBulkScoreJobData>(
  'bond-bulk-score',
  async (job: Job<BondBulkScoreJobData>) => {
    await processBondBulkScoreJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bondBulkScoreWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bond-bulk-score' }, 'Job completed');
});
bondBulkScoreWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bond-bulk-score', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bond-bulk-score',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const bondBulkScoreQueue = makeQueue('bond-bulk-score');
bondBulkScoreQueue
  .upsertJobScheduler(
    'bond-bulk-score-daily',
    { pattern: '0 5 * * *' }, // 5 AM daily
    withRetention({ name: 'daily-score', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bond-bulk-score scheduler'));

// §20 Wave 5 webhooks: outbound dispatcher to agent runners.
const agentWebhookDispatchWorker = new Worker<AgentWebhookDispatchJobData>(
  'agent-webhook-dispatch',
  async (job: Job<AgentWebhookDispatchJobData>) => {
    await processAgentWebhookDispatchJob(job, redis, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
agentWebhookDispatchWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'agent-webhook-dispatch' }, 'Job completed');
});
agentWebhookDispatchWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'agent-webhook-dispatch', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'agent-webhook-dispatch',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// §20 Wave 5 webhooks: dead-letter notifier, runs every 5 minutes.
const agentWebhookDlqWorker = new Worker<AgentWebhookDlqJobData>(
  'agent-webhook-dlq',
  async (job: Job<AgentWebhookDlqJobData>) => {
    await processAgentWebhookDlqJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
agentWebhookDlqWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'agent-webhook-dlq' }, 'Job completed');
});
agentWebhookDlqWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'agent-webhook-dlq', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'agent-webhook-dlq',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const agentWebhookDlqQueue = makeQueue('agent-webhook-dlq');
agentWebhookDlqQueue
  .upsertJobScheduler(
    'agent-webhook-dlq-tick',
    { pattern: '*/5 * * * *' }, // every 5 minutes
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register agent-webhook-dlq scheduler'));

// Helpdesk email notification worker.
const helpdeskEmailNotifyWorker = new Worker<HelpdeskEmailNotifyJobData>(
  'helpdesk-email-notify',
  async (job: Job<HelpdeskEmailNotifyJobData>) => {
    await processHelpdeskEmailNotifyJob(job, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
helpdeskEmailNotifyWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'helpdesk-email-notify' }, 'Job completed');
});
helpdeskEmailNotifyWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'helpdesk-email-notify', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'helpdesk-email-notify',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Slack -> Banter import worker. Long-running per job (seconds to hours
// for big workspaces); kept at concurrency 1 so a single archive doesn't
// monopolize the DB and so cancellation semantics stay simple.
const slackImportWorker = new Worker<SlackImportJobData>(
  'slack-import',
  async (job: Job<SlackImportJobData>) => {
    await processSlackImportJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
slackImportWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'slack-import' }, 'Job completed');
});
slackImportWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'slack-import', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'slack-import',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Phase 0 task Links — external-URL title fetch. Enqueue-driven only (no
// cron): the api enqueues one job per link saved without a user title.
const taskLinkTitleFetchWorker = new Worker<TaskLinkTitleFetchJobData>(
  'task-link-title-fetch',
  async (job: Job<TaskLinkTitleFetchJobData>) => {
    await processTaskLinkTitleFetchJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
taskLinkTitleFetchWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'task-link-title-fetch' }, 'Job completed');
});
taskLinkTitleFetchWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'task-link-title-fetch', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'task-link-title-fetch',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Issue #186: GitHub delivery spool. Enqueue-driven only; the api spools a verified webhook
// delivery here when it could not apply it inline, and this replays it through the api's
// internal route with the producer's exponential backoff.
const githubDeliveryRetryWorker = new Worker<GithubDeliveryRetryJobData>(
  GITHUB_DELIVERY_RETRY_QUEUE,
  async (job: Job<GithubDeliveryRetryJobData>) => {
    await processGithubDeliveryRetryJob(job, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
githubDeliveryRetryWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: GITHUB_DELIVERY_RETRY_QUEUE }, 'Job completed');
});
githubDeliveryRetryWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: GITHUB_DELIVERY_RETRY_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: GITHUB_DELIVERY_RETRY_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// §13 Bureau presence reaper — every 15s, sweep `bureau:sess:*` for keys
// whose TTL has lapsed and close the durable session row + broadcast
// room_leave / presence_delta. Concurrency 1: one reaper, one Redis SCAN.
const bureauPresenceReapWorker = new Worker<BureauPresenceReapJobData>(
  'bureau-presence-reap',
  async (job: Job<BureauPresenceReapJobData>) => {
    await processBureauPresenceReapJob(job, redis, logger);
  },
  { ...connection, concurrency: 1 },
);
bureauPresenceReapWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'bureau-presence-reap' }, 'Job completed');
});
bureauPresenceReapWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-presence-reap', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-presence-reap',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
// BullMQ's repeat scheduler does not accept a sub-minute cron pattern, so use
// `every` (milliseconds) for the 15s cadence per design doc §13.
const bureauPresenceReapQueue = makeQueue('bureau-presence-reap');
bureauPresenceReapQueue
  .upsertJobScheduler(
    'bureau-presence-reap-tick',
    { every: 15_000 },
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bureau-presence-reap scheduler'));

// Bureau room-chat expiry (0187): hourly hard-delete of expired chat
// messages + husk rooms. Reads already filter expired rows; this is disk
// hygiene only, so an occasional missed tick is harmless.
const bureauChatExpiryWorker = new Worker<BureauChatExpiryJobData>(
  'bureau-chat-expiry',
  async (job: Job<BureauChatExpiryJobData>) => {
    await processBureauChatExpiryJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bureauChatExpiryWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'bureau-chat-expiry' }, 'Job completed');
});
bureauChatExpiryWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-chat-expiry', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'bureau-chat-expiry',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const bureauChatExpiryQueue = makeQueue('bureau-chat-expiry');
bureauChatExpiryQueue
  .upsertJobScheduler(
    'bureau-chat-expiry-hourly',
    { pattern: '7 * * * *' }, // hh:07 — offset from other sweeps
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bureau-chat-expiry scheduler'));

// §10 Bureau summon fan-out — drains jobs enqueued by bureau-api when a
// summon has more than FANOUT_INLINE_LIMIT eligible recipients. Each job
// re-runs the access check, publishes summon_incoming + summon_progress
// frames, and emits the §14 Bolt event.
const bureauSummonFanoutWorker = new Worker<BureauSummonFanoutJobData>(
  'bureau-summon-fanout',
  async (job: Job<BureauSummonFanoutJobData>) => {
    await processBureauSummonFanoutJob(job, redis, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bureauSummonFanoutWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bureau-summon-fanout' }, 'Job completed');
});
bureauSummonFanoutWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-summon-fanout', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-summon-fanout',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// §4.3 Bureau knock-timeout worker — drains delayed knock_id jobs enqueued
// from bureau-api when a visitor creates a knock. Concurrency matches the
// shared default; a single timed-out knock is a one-shot UPDATE + publish.
const bureauKnockTimeoutWorker = new Worker<BureauKnockTimeoutJobData>(
  'bureau-knock-timeout',
  async (job: Job<BureauKnockTimeoutJobData>) => {
    await processBureauKnockTimeoutJob(job, redis, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bureauKnockTimeoutWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'bureau-knock-timeout' }, 'Job completed');
});
bureauKnockTimeoutWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-knock-timeout', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-knock-timeout',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Workstream 4 Bureau booking-activate worker — drains delayed jobs
// scheduled by bureau-api at booking-create time. Concurrency matches
// the shared default; each job is a single HSET + Bolt emit + publish.
const bureauBookingActivateWorker = new Worker<BureauBookingActivateJobData>(
  'bureau-booking-activate',
  async (job: Job<BureauBookingActivateJobData>) => {
    await processBureauBookingActivateJob(job, redis, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bureauBookingActivateWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bureau-booking-activate' }, 'Job completed');
});
bureauBookingActivateWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-booking-activate', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-booking-activate',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Workstream 4 Bureau booking-release worker — runs at the booking's
// ends_at to clear the privacy override (if it is still ours).
const bureauBookingReleaseWorker = new Worker<BureauBookingReleaseJobData>(
  'bureau-booking-release',
  async (job: Job<BureauBookingReleaseJobData>) => {
    await processBureauBookingReleaseJob(job, redis, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bureauBookingReleaseWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bureau-booking-release' }, 'Job completed');
});
bureauBookingReleaseWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-booking-release', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-booking-release',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Workstream 14 Bureau analytics rollup — daily cron at midnight UTC writes
// one row per floor per day to bureau_floor_analytics. Concurrency 1: this
// is a single per-org sweep, no benefit from parallelism, and it shares the
// midnight slot with bearing-snapshot (different tables, no contention).
const bureauAnalyticsRollupWorker = new Worker<BureauAnalyticsRollupJobData>(
  'bureau-analytics-rollup',
  async (job: Job<BureauAnalyticsRollupJobData>) => {
    await processBureauAnalyticsRollupJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bureauAnalyticsRollupWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bureau-analytics-rollup' }, 'Job completed');
});
bureauAnalyticsRollupWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bureau-analytics-rollup', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bureau-analytics-rollup',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const bureauAnalyticsRollupQueue = makeQueue('bureau-analytics-rollup');
bureauAnalyticsRollupQueue
  .upsertJobScheduler(
    'bureau-analytics-rollup-daily',
    { pattern: '0 0 * * *' }, // midnight UTC — rolls up the day that just ended
    withRetention({ name: 'daily', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bureau-analytics-rollup scheduler'));

// Book external-calendar sync sweep (every 15 minutes). Triggers the Book API
// internal sync engine for every connection due for a refresh. Offset to :09
// so it does not pile onto the on-the-hour / :00 / :05 jobs.
const bookCalendarSyncWorker = new Worker<BookCalendarSyncJobData>(
  'book-calendar-sync',
  async (job: Job<BookCalendarSyncJobData>) => {
    await processBookCalendarSyncJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bookCalendarSyncWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'book-calendar-sync' }, 'Job completed');
});
bookCalendarSyncWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'book-calendar-sync', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'book-calendar-sync',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const bookCalendarSyncQueue = makeQueue('book-calendar-sync');
bookCalendarSyncQueue
  .upsertJobScheduler(
    'book-calendar-sync-tick',
    { pattern: '9,24,39,54 * * * *' }, // every 15 minutes, offset to :09
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register book-calendar-sync scheduler'));

// Bin AV-scan sweep (every minute). It is the only scan trigger today, so it
// runs frequently to keep upload->servable latency low. Claims pending
// bin_assets, scans the active version's bytes, and writes the verdict back so
// serving is gated until clean/skipped (Bin master §9.3).
const binAvScanWorker = new Worker<BinAvScanJobData>(
  'bin-av-scan',
  async (job: Job<BinAvScanJobData>) => {
    await processBinAvScanJob(job, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
binAvScanWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'bin-av-scan' }, 'Job completed');
});
binAvScanWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bin-av-scan', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'bin-av-scan',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const binAvScanQueue = makeQueue('bin-av-scan');
binAvScanQueue
  .upsertJobScheduler(
    'bin-av-scan-tick',
    { pattern: '* * * * *' }, // every minute — sole scan trigger, keep latency low
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bin-av-scan scheduler'));

// Bin media transcode sweep — generates web-friendly proxies + posters for
// clean media versions (Bay player polish). ffmpeg is CPU-heavy, so concurrency
// is 1 and each sweep claims a small batch.
const binTranscodeWorker = new Worker<BinTranscodeJobData>(
  'bin-transcode',
  async (job: Job<BinTranscodeJobData>) => {
    await processBinTranscodeJob(job, env, logger);
  },
  { ...connection, concurrency: 1 },
);
binTranscodeWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bin-transcode' }, 'Job completed');
});
binTranscodeWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bin-transcode', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'bin-transcode',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const binTranscodeQueue = makeQueue('bin-transcode');
binTranscodeQueue
  .upsertJobScheduler(
    'bin-transcode-tick',
    { pattern: '* * * * *' }, // every minute — proxy lands shortly after the AV scan clears
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bin-transcode scheduler'));

// Bin model processing sweep — converts clean FBX/OBJ/STL/USD/... model assets
// to self-contained GLB proxies + probes them (Bay FBX 3D review). Conversion
// (assimpjs WASM + gltf-transform) is CPU/memory heavy, so concurrency is 1 and
// each sweep claims a small batch. Shares transcode_status with bin-transcode
// but claims disjoint rows by the model predicate.
const binModelProcessWorker = new Worker<BinModelProcessJobData>(
  'bin-model-process',
  async (job: Job<BinModelProcessJobData>) => {
    await processBinModelProcessJob(job, env, logger);
  },
  { ...connection, concurrency: 1 },
);
binModelProcessWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'bin-model-process' }, 'Job completed');
});
binModelProcessWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'bin-model-process', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'bin-model-process',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const binModelProcessQueue = makeQueue('bin-model-process');
binModelProcessQueue
  .upsertJobScheduler(
    'bin-model-process-tick',
    { pattern: '* * * * *' }, // every minute — GLB proxy lands shortly after the AV scan clears
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register bin-model-process scheduler'));

// ---------------------------------------------------------------------------
// Blip telemetry workers (§17). Seven handlers: an enqueue-driven durable-write
// fan-in, two scheduled sweeps (partition provision, retention), a 30s
// window-watch eval tick, and three on-demand jobs (field index, JSONL export,
// timelapse). Capture offload/thumbnailing uses sharp; timelapse uses ffmpeg
// (already in the worker image).
// ---------------------------------------------------------------------------

// Blip durable-write fan-in (drain + capture offload + catalog upsert + insert).
const blipIngestWorker = new Worker<BlipIngestJobData>(
  BLIP_INGEST_QUEUE,
  async (job: Job<BlipIngestJobData>) => {
    await processBlipIngestJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
blipIngestWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: BLIP_INGEST_QUEUE }, 'Job completed');
});
blipIngestWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BLIP_INGEST_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: BLIP_INGEST_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Blip partition provisioning (daily at 03:00 UTC — keeps the leading edge of
// monthly blip_entries partitions topped up).
const blipPartitionProvisionWorker = new Worker<BlipPartitionProvisionJobData>(
  'blip-partition-provision',
  async (job: Job<BlipPartitionProvisionJobData>) => {
    await processBlipPartitionProvisionJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
blipPartitionProvisionWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'blip-partition-provision' }, 'Job completed');
});
blipPartitionProvisionWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blip-partition-provision', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'blip-partition-provision',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const blipPartitionProvisionQueue = makeQueue('blip-partition-provision');
blipPartitionProvisionQueue
  .upsertJobScheduler(
    'blip-partition-provision-daily',
    { pattern: '0 3 * * *' }, // 03:00 UTC daily
    withRetention({ name: 'provision', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register blip-partition-provision scheduler'));

// Blip retention sweep (daily at 03:15 UTC — partition drops + ranged deletes +
// paired capture-object GC).
const blipRetentionSweepWorker = new Worker<BlipRetentionSweepJobData>(
  'blip-retention-sweep',
  async (job: Job<BlipRetentionSweepJobData>) => {
    await processBlipRetentionSweepJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
blipRetentionSweepWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'blip-retention-sweep' }, 'Job completed');
});
blipRetentionSweepWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blip-retention-sweep', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'blip-retention-sweep',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const blipRetentionSweepQueue = makeQueue('blip-retention-sweep');
blipRetentionSweepQueue
  .upsertJobScheduler(
    'blip-retention-sweep-daily',
    { pattern: '15 3 * * *' }, // 03:15 UTC daily — after partition provision
    withRetention({ name: 'sweep', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register blip-retention-sweep scheduler'));

// Blip window-watch eval tick (every 30s; cron can't express sub-minute, so use
// `every`).
const blipWatchEvalWorker = new Worker<BlipWatchEvalJobData>(
  'blip-watch-eval',
  async (job: Job<BlipWatchEvalJobData>) => {
    await processBlipWatchEvalJob(job, redis, logger);
  },
  { ...connection, concurrency: 1 },
);
blipWatchEvalWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'blip-watch-eval' }, 'Job completed');
});
blipWatchEvalWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'blip-watch-eval', err }, 'Job failed');
  void recordWorkerError({
    queueName: 'blip-watch-eval',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});
const blipWatchEvalQueue = makeQueue('blip-watch-eval');
blipWatchEvalQueue
  .upsertJobScheduler(
    'blip-watch-eval-tick',
    { every: 30_000 }, // every 30s per §12.1
    withRetention({ name: 'tick', data: {} }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register blip-watch-eval scheduler'));

// Blip field-index creation (on-demand; CONCURRENTLY expression index).
const blipFieldIndexWorker = new Worker<BlipFieldIndexJobData>(
  BLIP_FIELD_INDEX_QUEUE,
  async (job: Job<BlipFieldIndexJobData>) => {
    await processBlipFieldIndexJob(job, logger);
  },
  { ...connection, concurrency: 1 }, // serialize heavy index builds
);
blipFieldIndexWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BLIP_FIELD_INDEX_QUEUE }, 'Job completed');
});
blipFieldIndexWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BLIP_FIELD_INDEX_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: BLIP_FIELD_INDEX_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Blip JSONL export / freeze (on-demand).
const blipExportJsonlWorker = new Worker<BlipExportJobData>(
  BLIP_EXPORT_JSONL_QUEUE,
  async (job: Job<BlipExportJobData>) => {
    await processBlipExportJsonlJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
blipExportJsonlWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BLIP_EXPORT_JSONL_QUEUE }, 'Job completed');
});
blipExportJsonlWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BLIP_EXPORT_JSONL_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: BLIP_EXPORT_JSONL_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Blip timelapse compilation (on-demand; ffmpeg). Concurrency 1 — CPU-heavy.
const blipTimelapseWorker = new Worker<BlipTimelapseJobData>(
  BLIP_TIMELAPSE_QUEUE,
  async (job: Job<BlipTimelapseJobData>) => {
    await processBlipTimelapseJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
blipTimelapseWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BLIP_TIMELAPSE_QUEUE }, 'Job completed');
});
blipTimelapseWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BLIP_TIMELAPSE_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: BLIP_TIMELAPSE_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Analytics worker (placeholder — processes analytics aggregation jobs)
const analyticsWorker = new Worker(
  'analytics',
  async (job: Job) => {
    logger.info(
      { jobId: job.id, data: job.data },
      'Processing analytics job (placeholder)',
    );
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);

analyticsWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'analytics' }, 'Job completed');
});

analyticsWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'analytics', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'analytics',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// Banter Feed fan-in worker — enqueue-driven (no cron). banter-api (and, from
// Phase 5, other apps) enqueue one job per surfacing event; the worker resolves
// concerned users (can_access + subscription) and upserts banter_feed_entries.
const banterFeedFaninWorker = new Worker<BanterFeedFaninJobData>(
  'banter-feed-fanin',
  async (job: Job<BanterFeedFaninJobData>) => {
    await processBanterFeedFaninJob(job, env, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
banterFeedFaninWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id, queue: 'banter-feed-fanin' }, 'Job completed');
});
banterFeedFaninWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'banter-feed-fanin', err }, 'Job failed');
  // Mirror into system_errors so the SuperUser Log Analysis tab
  // surfaces this failure. Best-effort, never throws.
  void recordWorkerError({
    queueName: 'banter-feed-fanin',
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
});

// ─── Braid (identity resolution) engine ────────────────────────────────────
// Event-driven match-on-ingest consumer + three scheduled sweeps (Braid spec §4.6).
// The ingest queue is also produced to by braid-api's /internal/events route + resolve
// path (the live transport) and by the nightly rescan (the source-diff fallback).
const braidMatchQueue = makeQueue<BraidMatchOnIngestJobData>(BRAID_MATCH_ON_INGEST_QUEUE);

const braidMatchWorker = new Worker<BraidMatchOnIngestJobData>(
  BRAID_MATCH_ON_INGEST_QUEUE,
  async (job: Job<BraidMatchOnIngestJobData>) => {
    await processBraidMatchOnIngestJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
braidMatchWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BRAID_MATCH_ON_INGEST_QUEUE }, 'Job completed');
});
braidMatchWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BRAID_MATCH_ON_INGEST_QUEUE, err }, 'Job failed');
  void recordWorkerError({
    queueName: BRAID_MATCH_ON_INGEST_QUEUE,
    jobId: job?.id,
    jobName: job?.name,
    err: err as Error,
  });
  // DLQ on final give-up: flag needs_rescan so the nightly rescan re-processes (spec ST-r2-7).
  const maxAttempts = job?.opts?.attempts ?? 1;
  if (job && job.attemptsMade >= maxAttempts && job.data) {
    void braidIngestDlq(job.data, logger);
  }
});

const braidRescanWorker = new Worker<BraidRescanJobData>(
  'braid-rescan',
  async (job: Job<BraidRescanJobData>) => {
    await processBraidRescanJob(job, braidMatchQueue, logger);
  },
  { ...connection, concurrency: 1 },
);
braidRescanWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'braid-rescan' }, 'Job completed');
});
braidRescanWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'braid-rescan', err }, 'Job failed');
  void recordWorkerError({ queueName: 'braid-rescan', jobId: job?.id, jobName: job?.name, err: err as Error });
});
const braidRescanQueue = makeQueue('braid-rescan');
braidRescanQueue
  .upsertJobScheduler('braid-rescan-daily', { pattern: '20 3 * * *' }, withRetention({ name: 'rescan', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register braid-rescan scheduler'));

const braidProposalReconcileWorker = new Worker<BraidProposalReconcileJobData>(
  'braid-proposal-reconcile',
  async (job: Job<BraidProposalReconcileJobData>) => {
    await processBraidProposalReconcileJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
braidProposalReconcileWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'braid-proposal-reconcile' }, 'Job completed');
});
braidProposalReconcileWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'braid-proposal-reconcile', err }, 'Job failed');
  void recordWorkerError({ queueName: 'braid-proposal-reconcile', jobId: job?.id, jobName: job?.name, err: err as Error });
});
const braidProposalReconcileQueue = makeQueue('braid-proposal-reconcile');
braidProposalReconcileQueue
  .upsertJobScheduler('braid-proposal-reconcile-10min', { pattern: '*/10 * * * *' }, withRetention({ name: 'reconcile', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register braid-proposal-reconcile scheduler'));

const braidCandidateRetentionWorker = new Worker<BraidCandidateRetentionJobData>(
  'braid-candidate-retention',
  async (job: Job<BraidCandidateRetentionJobData>) => {
    await processBraidCandidateRetentionJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
braidCandidateRetentionWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'braid-candidate-retention' }, 'Job completed');
});
braidCandidateRetentionWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'braid-candidate-retention', err }, 'Job failed');
  void recordWorkerError({ queueName: 'braid-candidate-retention', jobId: job?.id, jobName: job?.name, err: err as Error });
});
const braidCandidateRetentionQueue = makeQueue('braid-candidate-retention');
braidCandidateRetentionQueue
  .upsertJobScheduler('braid-candidate-retention-daily', { pattern: '50 3 * * *' }, withRetention({ name: 'sweep', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register braid-candidate-retention scheduler'));

// ─── Bulwark (contract-obligation monitor) engine ──────────────────────────
// 2 event-driven consumers (extract, fire-on-event) + 5 scheduled sweeps (radar, state-
// reconcile, gate-reconcile, proposal-reconcile, retention). Each job is a thin HTTP caller
// that invokes the engine over bulwark-api's internal routes (Bulwark spec §4 / §9.2).

// Extraction: Bin bytes -> engine (checkpointed LLM extraction). Event-driven; DLQ logs.
const bulwarkExtractWorker = new Worker<BulwarkExtractObligationsJobData>(
  BULWARK_EXTRACT_OBLIGATIONS_QUEUE,
  async (job: Job<BulwarkExtractObligationsJobData>, token?: string) => {
    // The lock token lets the job defer itself (DelayedError) while bulwark-api is at its cap (#450).
    await processBulwarkExtractJob(job, logger, {}, token);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bulwarkExtractWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_EXTRACT_OBLIGATIONS_QUEUE }, 'Job completed');
});
bulwarkExtractWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_EXTRACT_OBLIGATIONS_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_EXTRACT_OBLIGATIONS_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

// Fire-on-event inbox drain. Event-driven; DLQ give-up logs (the radar pending-drain recovers).
const bulwarkFireWorker = new Worker<BulwarkFireOnEventJobData>(
  BULWARK_FIRE_ON_EVENT_QUEUE,
  async (job: Job<BulwarkFireOnEventJobData>) => {
    await processBulwarkFireOnEventJob(job, logger);
  },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bulwarkFireWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_FIRE_ON_EVENT_QUEUE }, 'Job completed');
});
bulwarkFireWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_FIRE_ON_EVENT_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_FIRE_ON_EVENT_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
  const maxAttempts = job?.opts?.attempts ?? 1;
  if (job && job.attemptsMade >= maxAttempts && job.data) bulwarkFireOnEventDlq(job.data, logger);
});

// Radar sweep: every 15 min.
const bulwarkRadarWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_RADAR_SWEEP_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkRadarSweepJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bulwarkRadarWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_RADAR_SWEEP_QUEUE }, 'Job completed');
});
bulwarkRadarWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_RADAR_SWEEP_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_RADAR_SWEEP_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkRadarQueue = makeQueue<BulwarkSweepJobData>(BULWARK_RADAR_SWEEP_QUEUE);
bulwarkRadarQueue
  .upsertJobScheduler('bulwark-radar-sweep-15min', { pattern: '*/15 * * * *' }, withRetention({ name: 'sweep', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-radar-sweep scheduler'));

// State-reconcile: every 30 min.
const bulwarkStateReconcileWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_STATE_RECONCILE_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkStateReconcileJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bulwarkStateReconcileWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_STATE_RECONCILE_QUEUE }, 'Job completed');
});
bulwarkStateReconcileWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_STATE_RECONCILE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_STATE_RECONCILE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkStateReconcileQueue = makeQueue<BulwarkSweepJobData>(BULWARK_STATE_RECONCILE_QUEUE);
bulwarkStateReconcileQueue
  .upsertJobScheduler('bulwark-state-reconcile-30min', { pattern: '*/30 * * * *' }, withRetention({ name: 'reconcile', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-state-reconcile scheduler'));

// Gate-reconcile: every 20 min (bulwark-api also rebuilds at boot).
const bulwarkGateReconcileWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_GATE_RECONCILE_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkGateReconcileJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bulwarkGateReconcileWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_GATE_RECONCILE_QUEUE }, 'Job completed');
});
bulwarkGateReconcileWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_GATE_RECONCILE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_GATE_RECONCILE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkGateReconcileQueue = makeQueue<BulwarkSweepJobData>(BULWARK_GATE_RECONCILE_QUEUE);
bulwarkGateReconcileQueue
  .upsertJobScheduler('bulwark-gate-reconcile-20min', { pattern: '*/20 * * * *' }, withRetention({ name: 'reconcile', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-gate-reconcile scheduler'));

// Proposal-reconcile: every 10 min.
const bulwarkProposalReconcileWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_PROPOSAL_RECONCILE_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkProposalReconcileJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bulwarkProposalReconcileWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_PROPOSAL_RECONCILE_QUEUE }, 'Job completed');
});
bulwarkProposalReconcileWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_PROPOSAL_RECONCILE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_PROPOSAL_RECONCILE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkProposalReconcileQueue = makeQueue<BulwarkSweepJobData>(BULWARK_PROPOSAL_RECONCILE_QUEUE);
bulwarkProposalReconcileQueue
  .upsertJobScheduler('bulwark-proposal-reconcile-10min', { pattern: '*/10 * * * *' }, withRetention({ name: 'reconcile', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-proposal-reconcile scheduler'));

// Retention: daily 04:50 (offset from braid-candidate-retention @ 03:50).
const bulwarkRetentionWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_RETENTION_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkRetentionJob(job, logger);
  },
  { ...connection, concurrency: 1 },
);
bulwarkRetentionWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_RETENTION_QUEUE }, 'Job completed');
});
bulwarkRetentionWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_RETENTION_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_RETENTION_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkRetentionQueue = makeQueue<BulwarkSweepJobData>(BULWARK_RETENTION_QUEUE);
bulwarkRetentionQueue
  .upsertJobScheduler('bulwark-retention-daily', { pattern: '50 4 * * *' }, withRetention({ name: 'sweep', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-retention scheduler'));

// Stale-extraction re-drive: every 5 min (#432). Re-enqueues extractions whose claim went stale
// because bulwark-api stopped mid-run, onto the extract queue.
const bulwarkExtractQueue = makeQueue<BulwarkExtractObligationsJobData>(BULWARK_EXTRACT_OBLIGATIONS_QUEUE);
const bulwarkExtractRedriveWorker = new Worker<BulwarkSweepJobData>(
  BULWARK_EXTRACT_REDRIVE_QUEUE,
  async (job: Job<BulwarkSweepJobData>) => {
    await processBulwarkExtractRedriveJob(job, logger, { post: postBulwark, queue: bulwarkExtractQueue });
  },
  { ...connection, concurrency: 1 },
);
bulwarkExtractRedriveWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: BULWARK_EXTRACT_REDRIVE_QUEUE }, 'Job completed');
});
bulwarkExtractRedriveWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BULWARK_EXTRACT_REDRIVE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BULWARK_EXTRACT_REDRIVE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const bulwarkExtractRedriveQueue = makeQueue<BulwarkSweepJobData>(BULWARK_EXTRACT_REDRIVE_QUEUE);
bulwarkExtractRedriveQueue
  .upsertJobScheduler('bulwark-extract-redrive-5min', { pattern: '*/5 * * * *' }, withRetention({ name: 'redrive', data: {} }))
  .catch((err) => logger.error({ err }, 'Failed to register bulwark-extract-redrive scheduler'));

// ─── Burn (contract-consumption monitor) engine ────────────────────────────
// 10 job families + the claim reaper = 11 queues (Burn spec §8.1). Each job is a thin HTTP caller
// to burn-api's internal engine routes. Locks live inside burn-api (per-org pg_advisory_xact_lock
// for the SQL sweeps); the two LLM families use row claims because no lock-holding transaction may
// contain an outbound HTTP call (spec 4.0 point 4).
const BURN_ATTRIBUTE_CONCURRENCY = Number(process.env.BURN_ATTRIBUTE_CONCURRENCY ?? 2);

// Shared retry/backoff/DLQ-retention options for every burn job (#99), mirroring how the
// braid and bulwark queues configure durability. Without these a transient failure (a brief
// burn-api restart, a DB blip) killed the job on the first attempt (BullMQ default attempts=1).
const BURN_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 30_000 },
  removeOnComplete: 500,
  removeOnFail: 1000,
};

function registerBurnSweep(
  queue: string,
  handler: (job: Job<BurnSweepJobData>, l: typeof logger) => Promise<void>,
  schedule: { id: string; pattern: string } | null,
  concurrency = 1,
) {
  const w = new Worker<BurnSweepJobData>(queue, async (job) => { await handler(job, logger); }, { ...connection, concurrency });
  w.on('completed', (job) => { logger.info({ jobId: job.id, queue }, 'Job completed'); });
  w.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, queue, err }, 'Job failed');
    void recordWorkerError({ queueName: queue, jobId: job?.id, jobName: job?.name, err: err as Error });
  });
  if (schedule) {
    const q = makeQueue<BurnSweepJobData>(queue);
    // Each fired scheduled job carries attempts + exponential backoff, so a transient failure
    // is retried within the tick rather than waiting a whole cron interval to run again.
    q.upsertJobScheduler(schedule.id, { pattern: schedule.pattern }, withRetention({ name: 'run', data: {}, opts: BURN_JOB_OPTS }))
      .catch((err) => logger.error({ err }, `Failed to register ${queue} scheduler`));
  }
}

// Extraction: Bin bytes -> engine (checkpointed LLM extraction). Event-driven; DLQ on give-up.
const burnExtractWorker = new Worker<BurnExtractDeliverablesJobData>(
  BURN_EXTRACT_DELIVERABLES_QUEUE,
  // The token lets a job whose SOW is still being virus-scanned put itself back without
  // spending an attempt (#500).
  async (job, token) => { await processBurnExtractDeliverablesJob(job, logger, token); },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
burnExtractWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BURN_EXTRACT_DELIVERABLES_QUEUE }, 'Job completed'); });
burnExtractWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BURN_EXTRACT_DELIVERABLES_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BURN_EXTRACT_DELIVERABLES_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
  // On final give-up, flip the extraction run off 'partial' so it never sticks forever, or record
  // why it never started (#500). The job is produced by burn-api (attempts:5 + backoff, see
  // burn-api lib/queue.ts).
  const maxAttempts = job?.opts?.attempts ?? 1;
  if (job && job.attemptsMade >= maxAttempts && job.data) {
    void burnExtractDeliverablesDlq(job.data, err as Error, logger);
  }
});

// Attribution drain: event-driven + every 2 min. Row claims + lease renewal are the correctness
// mechanism, so concurrency > 1 is SAFE (spec 4.2); the limiter bounds LLM burst.
const burnAttributeWorker = new Worker<BurnSweepJobData>(
  BURN_ATTRIBUTE_BATCH_QUEUE,
  async (job) => { await processBurnAttributeBatchJob(job, logger); },
  { ...connection, concurrency: BURN_ATTRIBUTE_CONCURRENCY, limiter: { max: 30, duration: 60000 } },
);
burnAttributeWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BURN_ATTRIBUTE_BATCH_QUEUE }, 'Job completed'); });
burnAttributeWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BURN_ATTRIBUTE_BATCH_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BURN_ATTRIBUTE_BATCH_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
const burnAttributeQueue = makeQueue<BurnSweepJobData>(BURN_ATTRIBUTE_BATCH_QUEUE);
burnAttributeQueue
  .upsertJobScheduler('burn-attribute-batch-2min', { pattern: '*/2 * * * *' }, withRetention({ name: 'drain', data: {}, opts: BURN_JOB_OPTS }))
  .catch((err) => logger.error({ err }, 'Failed to register burn-attribute-batch scheduler'));

// The SQL-only sweeps + reconcile + reaper (thin callers; locks live in burn-api).
registerBurnSweep(BURN_CLAIM_REAPER_QUEUE, processBurnClaimReaperJob, { id: 'burn-claim-reaper-5min', pattern: '*/5 * * * *' });
registerBurnSweep(BURN_VARIANCE_SWEEP_QUEUE, processBurnVarianceSweepJob, { id: 'burn-variance-sweep-30min', pattern: '*/30 * * * *' });
registerBurnSweep(BURN_REVALUE_QUEUE, processBurnRevalueJob, { id: 'burn-revalue-nightly', pattern: '15 2 * * *' });
registerBurnSweep(BURN_SILENT_DELIVERABLE_SWEEP_QUEUE, processBurnSilentDeliverableSweepJob, { id: 'burn-silent-deliverable-sweep-daily', pattern: '0 3 * * *' });
registerBurnSweep(BURN_ROLLUP_REFRESH_QUEUE, processBurnRollupRefreshJob, { id: 'burn-rollup-refresh-hourly', pattern: '10 * * * *' });
registerBurnSweep(BURN_CALIBRATION_RECOMPUTE_QUEUE, processBurnCalibrationRecomputeJob, { id: 'burn-calibration-recompute-daily', pattern: '0 4 * * *' });
registerBurnSweep(BURN_PROPOSAL_RECONCILE_QUEUE, processBurnProposalReconcileJob, { id: 'burn-proposal-reconcile-15min', pattern: '*/15 * * * *' });
registerBurnSweep(BURN_RETENTION_QUEUE, processBurnRetentionJob, { id: 'burn-retention-daily', pattern: '0 5 * * *' });
// Embed-sync: registered but scheduled OFF (behind embedding_enabled). Consumer exists so the
// queue is a stable contract; no upsertJobScheduler.
registerBurnSweep(BURN_EMBED_SYNC_QUEUE, processBurnEmbedSyncJob, null);

// ─── Bursar (contract intake / scope-derivation / leveling) engine ─────────
// 10 queues: 3 EVENT-DRIVEN consumers (derive-scope, parse-offer, level) enqueued by bursar-api,
// and 7 SCHEDULED sweeps that are thin HTTP callers to bursar-api's internal engine dispatcher
// (POST /v1/internal/engines/<name> with an empty body for a scheduled tick). Locks live inside
// bursar-api. Every Bursar queue explicitly sets removeOnComplete:100 / removeOnFail:500 (spec 15,
// Redis noeviction hygiene): the event queues' producer sets them at enqueue time in bursar-api;
// the scheduled queues set them here via BURSAR_JOB_OPTS on upsertJobScheduler.
const BURSAR_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 30_000 },
  removeOnComplete: 100,
  removeOnFail: 500,
};

// The 3 event-driven consumers. NO scheduler (bursar-api is the producer). Mirrors burnExtractWorker.
const bursarDeriveScopeWorker = new Worker<BursarDeriveScopeJobData>(
  BURSAR_DERIVE_SCOPE_QUEUE,
  async (job) => { await processBursarDeriveScopeJob(job, logger); },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bursarDeriveScopeWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BURSAR_DERIVE_SCOPE_QUEUE }, 'Job completed'); });
bursarDeriveScopeWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BURSAR_DERIVE_SCOPE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BURSAR_DERIVE_SCOPE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

const bursarParseOfferWorker = new Worker<BursarParseOfferJobData>(
  BURSAR_PARSE_OFFER_QUEUE,
  async (job) => { await processBursarParseOfferJob(job, logger); },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bursarParseOfferWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BURSAR_PARSE_OFFER_QUEUE }, 'Job completed'); });
bursarParseOfferWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BURSAR_PARSE_OFFER_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BURSAR_PARSE_OFFER_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

const bursarLevelWorker = new Worker<BursarLevelJobData>(
  BURSAR_LEVEL_QUEUE,
  async (job) => { await processBursarLevelJob(job, logger); },
  { ...connection, concurrency: env.WORKER_CONCURRENCY },
);
bursarLevelWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BURSAR_LEVEL_QUEUE }, 'Job completed'); });
bursarLevelWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BURSAR_LEVEL_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BURSAR_LEVEL_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

// The 7 scheduled sweeps. Mirrors registerBurnSweep, plus an optional BullMQ limiter for the
// bounded drift-sweep. Each scheduled queue passes opts: BURSAR_JOB_OPTS so removeOnComplete:100 /
// removeOnFail:500 apply to every fired job.
function registerBursarSweep(
  queue: string,
  handler: (job: Job<BursarSweepJobData>, l: typeof logger) => Promise<void>,
  schedule: { id: string; pattern: string },
  limiter?: { max: number; duration: number },
) {
  const w = new Worker<BursarSweepJobData>(
    queue,
    async (job) => { await handler(job, logger); },
    { ...connection, concurrency: 1, ...(limiter ? { limiter } : {}) },
  );
  w.on('completed', (job) => { logger.info({ jobId: job.id, queue }, 'Job completed'); });
  w.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, queue, err }, 'Job failed');
    void recordWorkerError({ queueName: queue, jobId: job?.id, jobName: job?.name, err: err as Error });
  });
  const q = makeQueue<BursarSweepJobData>(queue);
  q.upsertJobScheduler(schedule.id, { pattern: schedule.pattern }, withRetention({ name: 'run', data: {}, opts: BURSAR_JOB_OPTS }))
    .catch((err) => logger.error({ err }, `Failed to register ${queue} scheduler`));
}

// drift-sweep every 30 min, with a bounded BullMQ limiter (spec: bounded sweep) of 20/min.
registerBursarSweep(BURSAR_DRIFT_SWEEP_QUEUE, processBursarDriftSweepJob, { id: 'bursar-drift-sweep-30min', pattern: '*/30 * * * *' }, { max: 20, duration: 60000 });
registerBursarSweep(BURSAR_RENEWAL_RADAR_QUEUE, processBursarRenewalRadarJob, { id: 'bursar-renewal-radar-daily', pattern: '0 6 * * *' });
// mismatch-reconcile at :05 and :35 — offset so it runs AFTER the :00/:30 drift-sweep tick lands.
registerBursarSweep(BURSAR_MISMATCH_RECONCILE_QUEUE, processBursarMismatchReconcileJob, { id: 'bursar-mismatch-reconcile-hourly', pattern: '5,35 * * * *' });
registerBursarSweep(BURSAR_RUN_REAPER_QUEUE, processBursarRunReaperJob, { id: 'bursar-run-reaper-5min', pattern: '*/5 * * * *' });
registerBursarSweep(BURSAR_DRAFT_RECONCILE_QUEUE, processBursarDraftReconcileJob, { id: 'bursar-draft-reconcile-15min', pattern: '*/15 * * * *' });
registerBursarSweep(BURSAR_WEEKLY_DIGEST_QUEUE, processBursarWeeklyDigestJob, { id: 'bursar-weekly-digest-monday', pattern: '0 13 * * 1' });
registerBursarSweep(BURSAR_RETENTION_QUEUE, processBursarRetentionJob, { id: 'bursar-retention-daily', pattern: '20 5 * * *' });

// ─── Bastion (compliance evidence engine) ─────────────────────────────────────
// Spec 7: one event-driven queue (bastion-evaluate-run, produced by bastion-api and by the tick)
// and the scheduled sweeps of M4, each a thin caller into POST /v1/internal/engines/<name>.
// registerBastionSweep is registerBursarSweep plus tz 'UTC' and withRetention on every
// scheduler; every producer add passes a jobId and SCHEDULED_JOB_RETENTION
// (src/lib/bastion-jobs.test.ts scans for both).
// A scheduled sweep that fails retries a few times; the next scheduled tick is the real retry.
const BASTION_JOB_OPTS = { attempts: 3, backoff: { type: 'exponential' as const, delay: 30_000 } };
const bastionEvaluateRunQueue = makeQueue<BastionEvaluateRunJobData>(BASTION_EVALUATE_RUN_QUEUE);
const bastionRecordError = (message: string, details: Record<string, unknown>) => {
  logger.error(details, message);
  void recordWorkerError({ queueName: BASTION_OUTBOX_DRAIN_QUEUE, jobId: undefined, jobName: 'outbox-drain', err: new Error(message) });
};

const bastionEvaluateRunWorker = new Worker<BastionEvaluateRunJobData>(
  BASTION_EVALUATE_RUN_QUEUE,
  async (job) => {
    await processBastionEvaluateRunJob(job, logger, { post: postBastion, queue: bastionEvaluateRunQueue });
  },
  { ...connection, concurrency: 4 },
);
bastionEvaluateRunWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BASTION_EVALUATE_RUN_QUEUE }, 'Job completed'); });
bastionEvaluateRunWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BASTION_EVALUATE_RUN_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BASTION_EVALUATE_RUN_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

function registerBastionSweep(
  queue: string,
  handler: (job: Job<BastionSweepJobData>, l: typeof logger) => Promise<unknown>,
  schedule: { id: string; pattern: string },
) {
  const w = new Worker<BastionSweepJobData>(
    queue,
    async (job) => { await handler(job, logger); },
    { ...connection, concurrency: 1 },
  );
  w.on('completed', (job) => { logger.info({ jobId: job.id, queue }, 'Job completed'); });
  w.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, queue, err }, 'Job failed');
    void recordWorkerError({ queueName: queue, jobId: job?.id, jobName: job?.name, err: err as Error });
  });
  const q = makeQueue<BastionSweepJobData>(queue);
  q.upsertJobScheduler(schedule.id, { pattern: schedule.pattern, tz: 'UTC' }, withRetention({ name: 'run', data: {}, opts: BASTION_JOB_OPTS }))
    .catch((err) => logger.error({ err }, `Failed to register ${queue} scheduler`));
}

// M7: the AI-tailored compile (event; produced by bastion-api and re-enqueued by the tick). The
// job only polls; bastion-api's leased permits (3 service-wide, 1 per org) bound the AI calls.
const bastionCompileQueue = makeQueue<BastionCompileJobData>(BASTION_COMPILE_QUEUE);
const bastionCompileWorker = new Worker<BastionCompileJobData>(
  BASTION_COMPILE_QUEUE,
  async (job) => {
    await processBastionCompileJob(job, logger, { post: postBastion, queue: bastionCompileQueue });
  },
  { ...connection, concurrency: 2 },
);
bastionCompileWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BASTION_COMPILE_QUEUE }, 'Job completed'); });
bastionCompileWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BASTION_COMPILE_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BASTION_COMPILE_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

// M8: questionnaire autofill (event; produced by bastion-api and re-enqueued by the tick). Same
// shape as the compile: the job only polls; bastion-api's leased permits bound the AI calls.
const bastionAutofillQueue = makeQueue<BastionQuestionnaireJobData>(BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE);
const bastionAutofillWorker = new Worker<BastionQuestionnaireJobData>(
  BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE,
  async (job) => {
    await processBastionQuestionnaireAutofillJob(job, logger, { post: postBastion, queue: bastionAutofillQueue });
  },
  { ...connection, concurrency: 2 },
);
bastionAutofillWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE }, 'Job completed'); });
bastionAutofillWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BASTION_QUESTIONNAIRE_AUTOFILL_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});

const bastionEngineDeps = { post: postBastion, recordError: bastionRecordError };
registerBastionSweep(
  BASTION_EVALUATE_TICK_QUEUE,
  (job, l) =>
    processBastionEvaluateTickJob(job, l, { ...bastionEngineDeps, queue: bastionEvaluateRunQueue, compileQueue: bastionCompileQueue, autofillQueue: bastionAutofillQueue }),
  { id: 'bastion-evaluate-tick-5min', pattern: '*/5 * * * *' },
);
registerBastionSweep(BASTION_OUTBOX_DRAIN_QUEUE, makeBastionEngineJob('outbox-drain', bastionEngineDeps), { id: 'bastion-outbox-drain-1min', pattern: '* * * * *' });
registerBastionSweep(BASTION_LEDGER_SEAL_QUEUE, makeBastionEngineJob('ledger-seal', bastionEngineDeps), { id: 'bastion-ledger-seal-daily', pattern: '55 23 * * *' });
registerBastionSweep(BASTION_LEDGER_VERIFY_QUEUE, makeBastionEngineJob('ledger-verify', bastionEngineDeps), { id: 'bastion-ledger-verify-weekly', pattern: '40 4 * * 0' });
registerBastionSweep(BASTION_RUN_REAPER_QUEUE, makeBastionEngineJob('run-reaper', bastionEngineDeps), { id: 'bastion-run-reaper-5min', pattern: '*/5 * * * *' });
registerBastionSweep(BASTION_EVALUATION_MISSED_QUEUE, makeBastionEngineJob('evaluation-missed', bastionEngineDeps), { id: 'bastion-evaluation-missed-hourly', pattern: '0 * * * *' });
registerBastionSweep(BASTION_WEEKLY_READINESS_QUEUE, makeBastionEngineJob('weekly-readiness', bastionEngineDeps), { id: 'bastion-weekly-readiness-monday', pattern: '0 13 * * 1' });
registerBastionSweep(BASTION_RETENTION_QUEUE, makeBastionEngineJob('retention', bastionEngineDeps), { id: 'bastion-retention-daily', pattern: '20 5 * * *' });
// M5: pending-scan retries and Bolt-event feeds (event, produced by bastion-api after an upload
// waiting on its scan, plus this 10-minute sweep); expiring and expired evidence daily.
registerBastionSweep(BASTION_EVIDENCE_INGEST_QUEUE, makeBastionEngineJob('evidence-ingest', bastionEngineDeps), { id: 'bastion-evidence-ingest-10min', pattern: '*/10 * * * *' });
registerBastionSweep(BASTION_EVIDENCE_EXPIRY_QUEUE, makeBastionEngineJob('evidence-expiry', bastionEngineDeps), { id: 'bastion-evidence-expiry-daily', pattern: '10 6 * * *' });
// M6: stored gap ranking (also called by bastion-evaluate-run after each run) and the proposal
// reconcile that re-reads agent_proposals (never the pruned inbox rows).
registerBastionSweep(BASTION_GAP_RANK_QUEUE, makeBastionEngineJob('gap-rank', bastionEngineDeps), { id: 'bastion-gap-rank-daily', pattern: '30 6 * * *' });
registerBastionSweep(BASTION_PROPOSAL_RECONCILE_QUEUE, makeBastionEngineJob('proposal-reconcile', bastionEngineDeps), { id: 'bastion-proposal-reconcile-15min', pattern: '*/15 * * * *' });
// M7: one attestation.overdue per person still due on a policy, once per cadence period.
registerBastionSweep(BASTION_ATTESTATION_NUDGE_QUEUE, makeBastionEngineJob('attestation-nudge', bastionEngineDeps), { id: 'bastion-attestation-nudge-daily', pattern: '0 14 * * *' });
// M9: the object sweep (intents older than 24 h; paused for an org with an open restore).
registerBastionSweep(BASTION_OBJECT_SWEEP_QUEUE, makeBastionEngineJob('object-sweep', bastionEngineDeps), { id: 'bastion-object-sweep-daily', pattern: '15 4 * * *' });
// M9: the off-site evidence copy, enqueued by the backup-database job AFTER the backup recorded
// `completed` (jobId = backup id; spec 9.7). Enqueued only when Bastion is deployed.
const bastionObjectBackupQueue = makeQueue<BastionObjectBackupJobData>(BASTION_OBJECT_BACKUP_QUEUE);
const enqueueBastionMirror = (process.env.BASTION_API_INTERNAL_URL ?? '').trim()
  ? async (backupId: string) => {
      await bastionObjectBackupQueue.add('mirror', { backup_id: backupId }, { jobId: backupId, ...SCHEDULED_JOB_RETENTION });
    }
  : undefined;
const bastionObjectBackupWorker = new Worker<BastionObjectBackupJobData>(
  BASTION_OBJECT_BACKUP_QUEUE,
  async (job) => {
    await processBastionObjectBackupJob(job, logger, {
      post: postBastion,
      // Only the mirror columns: the backup's own status is never touched (spec 9.7).
      recordMirrorFailure: async (backupId) => {
        await getDb().execute(drizzleSql`UPDATE platform_backups SET bastion_mirror_status = 'failed' WHERE id = ${backupId}`);
      },
    });
  },
  { ...connection, concurrency: 1 },
);
bastionObjectBackupWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BASTION_OBJECT_BACKUP_QUEUE }, 'Job completed'); });
bastionObjectBackupWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BASTION_OBJECT_BACKUP_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BASTION_OBJECT_BACKUP_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
// M9: the audit packet (event; produced by bastion-api's POST /exports, jobId = packet). The only
// worker job that touches the Bastion bucket, through BASTION_S3_BUCKET (spec 7).
const bastionPacketStorage = createBastionPacketStorage(env);
const bastionExportPacketWorker = new Worker<BastionExportPacketJobData>(
  BASTION_EXPORT_PACKET_QUEUE,
  async (job, token) => {
    // No S3 credentials (issue #176): fail the packet closed rather than build it nowhere.
    if (!bastionPacketStorage) throw new StorageNotConfiguredError();
    // A packet held by another live attempt moves this job to delayed (DelayedError), #326.
    await processBastionExportPacketJob(job, logger, { post: postBastion, storage: bastionPacketStorage }, token);
  },
  { ...connection, concurrency: 1 },
);
bastionExportPacketWorker.on('completed', (job) => { logger.info({ jobId: job.id, queue: BASTION_EXPORT_PACKET_QUEUE }, 'Job completed'); });
bastionExportPacketWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: BASTION_EXPORT_PACKET_QUEUE, err }, 'Job failed');
  void recordWorkerError({ queueName: BASTION_EXPORT_PACKET_QUEUE, jobId: job?.id, jobName: job?.name, err: err as Error });
});
// END Bastion jobs (src/lib/bastion-jobs.test.ts scans up to this line).

// §1 Wave 5 banter subs — pattern-match consumer.
// Subscribes to the banter:events Redis channel (the same fan-out used by
// the browser realtime bus), filters message.created events, evaluates
// every active subscription for the channel, and publishes
// banter.message.matched Bolt events on hits. Uses a SEPARATE Redis
// client because ioredis puts a client into subscriber mode exclusively.
// The rate-limiter continues to share the main `redis` client.
const banterPatternMatchSubscriber = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
});
const banterPatternMatchConsumer = await startBanterPatternMatchConsumer(
  banterPatternMatchSubscriber,
  redis,
  logger,
  {
    apiInternalUrl: env.BBB_API_INTERNAL_URL,
    internalServiceSecret: env.INTERNAL_SERVICE_SECRET,
  },
);

// §13 Wave 4 scheduled banter — startup reconciler.
// Re-enqueue any pending scheduled-message rows whose BullMQ job may have been
// lost (e.g. Redis was flushed). Safe to call because BullMQ dedups by jobId.
const banterScheduledPostQueue = makeQueue('banter-scheduled-post');
reconcileScheduledPosts(
  async (jobId, data, delayMs) => {
    await banterScheduledPostQueue.add('scheduled-post', data, {
      jobId,
      delay: delayMs,
      removeOnComplete: 500,
      removeOnFail: 1000,
    });
  },
  logger,
).catch((err) => {
  logger.error({ err }, 'banter-scheduled-post: startup reconciler failed');
});

// ── Database backup / restore (Backup app, Platform scope) ──────────────
// Nightly scheduled pg_dump plus on-demand backups the api enqueues, and the
// destructive restore the api enqueues after a SuperUser confirmation phrase.
const backupQueue = new Queue('backup-database', { connection: redis });
backupQueue
  .upsertJobScheduler(
    'nightly-database-backup',
    { pattern: env.BACKUP_SCHEDULE_CRON },
    withRetention({ name: 'scheduled-backup', data: { kind: 'scheduled' } }),
  )
  .catch((err) => logger.error({ err }, 'Failed to register nightly database backup scheduler'));

const backupWorker = new Worker<BackupJobData>(
  'backup-database',
  async (job: Job<BackupJobData>) => {
    await processBackupJob(job, logger, env, { enqueueBastionMirror });
  },
  { ...connection, concurrency: 1 }, // never run two dumps at once
);

backupWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'backup-database' }, 'Job completed');
});

backupWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'backup-database', err }, 'Job failed');
  void recordWorkerError({ queueName: 'backup-database', jobId: job?.id, jobName: job?.name, err: err as Error });
});

const restoreWorker = new Worker<RestoreJobData>(
  'restore-database',
  async (job: Job<RestoreJobData>) => {
    await processRestoreJob(job, logger, env);
  },
  { ...connection, concurrency: 1 }, // one restore at a time; it is destructive
);

restoreWorker.on('completed', (job) => {
  logger.info({ jobId: job.id, queue: 'restore-database' }, 'Job completed');
});

restoreWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, queue: 'restore-database', err }, 'Job failed');
  void recordWorkerError({ queueName: 'restore-database', jobId: job?.id, jobName: job?.name, err: err as Error });
});

// Graceful shutdown closes every Worker this process built: each one records itself in
// workerRegistry at construction (#315), so there is no hand-kept list to drift.

logger.info(
  {
    queues: [
      'email',
      'notifications',
      'sprint-close',
      'export',
      'banter-notifications',
      'banter-retention',
      'banter-upload-sweep',
      'banter-transcription',
      'banter-scheduled-post',
      'helpdesk-task-create',
      'beacon-vector-sync',
      'beacon-expiry-sweep',
      'bearing-snapshot',
      'bearing-recompute',
      'bearing-digest',
      'bearing-watcher-notify',
      'bolt-execute',
      'bolt-schedule',
      'blast-send',
      'bond-stale-deals',
      'bam-task-overdue-sweep',
      'bill-pdf-generate',
      'bill-email-send',
      'bill-overdue-reminder',
      'blank-confirmation-email',
      'blank-file-process',
      'bench-report-deliver',
      'bench-mv-refresh',
      'brief-embed',
      'brief-snapshot',
      'brief-export',
      'brief-cleanup',
      'helpdesk-sla-monitor',
      'board-thumbnail',
      'bolt-execution-cleanup',
      'bond-bulk-score',
      'helpdesk-email-notify',
      // §20 Wave 5 webhooks
      'agent-webhook-dispatch',
      'agent-webhook-dlq',
      'slack-import',
      // Phase 0 task Links title fetch
      'task-link-title-fetch',
      GITHUB_DELIVERY_RETRY_QUEUE,
      // §13 Bureau presence reaper
      'bureau-presence-reap',
      // §10 Bureau summon fan-out
      'bureau-summon-fanout',
      // §4.3 Bureau knock timeout
      'bureau-knock-timeout',
      // Workstream 4 Bureau booking lifecycle
      'bureau-booking-activate',
      'bureau-booking-release',
      // Workstream 14 Bureau analytics rollup
      'bureau-analytics-rollup',
      // Book task #63 external-calendar sync sweep
      'book-calendar-sync',
      // Banter Feed fan-in
      'banter-feed-fanin',
      // Bin AV-scan sweep
      'bin-av-scan',
      // Bin media transcode
      'bin-transcode',
      // Bin model processing (Bay FBX 3D review)
      'bin-model-process',
      // Blip telemetry (§17)
      BLIP_INGEST_QUEUE,
      'blip-partition-provision',
      'blip-retention-sweep',
      'blip-watch-eval',
      BLIP_FIELD_INDEX_QUEUE,
      BLIP_EXPORT_JSONL_QUEUE,
      BLIP_TIMELAPSE_QUEUE,
      'analytics',
      // LiveKit advertised-address drift watchdog (hourly)
      'livekit-ip-drift',
      // TURN-TLS certificate expiry watchdog (daily)
      'turn-cert-expiry',
      // Braid identity resolution (§4.6)
      BRAID_MATCH_ON_INGEST_QUEUE,
      'braid-rescan',
      'braid-proposal-reconcile',
      'braid-candidate-retention',
    ],
  },
  'All workers started',
);

// Graceful shutdown
async function shutdown(signal: string) {
  logger.info({ signal }, 'Received shutdown signal, closing workers...');

  // §1 Wave 5 banter subs - stop the pattern-match consumer first so no new
  // matches fire during the queue drain.
  try {
    await banterPatternMatchConsumer.stop();
    banterPatternMatchSubscriber.disconnect();
  } catch (err) {
    logger.warn({ err }, 'banter-pattern-match: shutdown stop failed');
  }

  // #315: every worker (the registry, not a hand-kept list), bounded below the stop grace period;
  // the DB pool and Redis close only after every worker has stopped.
  const deadlineMs = env.WORKER_SHUTDOWN_DEADLINE_MS;
  logger.info({ workers: workerRegistry.all().length, deadline_ms: deadlineMs }, `Closing ${workerRegistry.all().length} workers (waiting up to ${deadlineMs} ms for active jobs)...`);
  const closed = await workerRegistry.closeAll(deadlineMs);
  if (closed.forced > 0) {
    logger.warn(closed, `${closed.forced} workers still had active jobs at the shutdown deadline and were force-closed; BullMQ re-runs those jobs as stalled`);
  }
  await closeDb();
  redis.disconnect();

  logger.info('All workers closed. Exiting.');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
