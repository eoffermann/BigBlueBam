import { z } from 'zod';

// Object storage (shared with bin-api), read through @bigbluebam/storage: the
// backup/restore jobs, Bin, Blip, Blank, Brief export, Slack import and the
// extract jobs. No default credentials (issue #176): without S3_ACCESS_KEY /
// S3_SECRET_KEY storage is "not configured". Exported on its own so
// utils/storage.ts parses the same rule without needing the whole worker env.
const s3EnvShape = {
  S3_ENDPOINT: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('http://minio:9000')),
  S3_ACCESS_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  S3_SECRET_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  S3_BUCKET: z.string().default('bigbluebam-uploads'),
  S3_REGION: z.string().default('us-east-1'),
};
export const s3EnvSchema = z.object(s3EnvShape);
export type S3Env = z.infer<typeof s3EnvSchema>;

/** WORKER_DOCUMENT_MAX_BYTES when it is not set: 50 MiB (#507). */
export const DEFAULT_WORKER_DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;

// The largest Bin document the extraction jobs (Bulwark, Burn, Bursar) read into memory (#507).
// They feed a document's text to an LLM, so they hold it whole; a larger file is refused before it
// is read and the job ends with a reason the person sees. Kept well below the Bin upload limit (5
// GiB), which bounds what can be stored, not what one worker can hold. Exported on its own so
// utils/document-read.ts parses the same rule without needing the whole worker env.
const documentReadEnvShape = {
  WORKER_DOCUMENT_MAX_BYTES: z.coerce.number().int().positive().default(DEFAULT_WORKER_DOCUMENT_MAX_BYTES),
};
export const documentReadEnvSchema = z.object(documentReadEnvShape);

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().email().default('noreply@bigbluebam.com'),
  TRACKING_BASE_URL: z.string().default('http://localhost'),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  // #315: how long SIGTERM waits for active jobs before force-closing every worker and only then
  // closing the DB pool and Redis. Keep it below the container's stop grace period (compose's
  // default is 10 s).
  WORKER_SHUTDOWN_DEADLINE_MS: z.coerce.number().int().positive().default(8_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  BOLT_API_INTERNAL_URL: z.string().url().default('http://bolt-api:4006'),
  INTERNAL_SERVICE_SECRET: z.string().default(''),
  // banter-api on the private network (#303): the transcription callback the voice agent posts
  // to. One name (BANTER_API_URL) across api, bureau-api, worker and mcp-server.
  BANTER_API_URL: z.string().url().default('http://banter-api:4002'),
  // Board / Brief can-read preflights for the Bureau summon fan-out (#300), the same names
  // bureau-api reads. The preflight fails closed, so an unprovisioned URL denies recipients.
  BOARD_INTERNAL_URL: z.string().url().default('http://board-api:4008'),
  BRIEF_INTERNAL_URL: z.string().url().default('http://brief-api:4005'),

  // BBB_API_INTERNAL_URL is the worker's ONE name for the api's private base (#192): the
  // platform llm-provider (Braid, Basis explain), the can_access preflights (Banter pattern
  // subscriptions and feed fan-in, Bureau summons) and the GitHub delivery retry all read it.
  // It is the name the worker's deploy catalog entry lists, so Railway computes it.
  // Braid engine (spec §9.2): QDRANT_URL is the soft embedding-recall dependency (blocking degrades to
  // key+trigram when absent); BRAID_API_INTERNAL_URL is where braid-proposal-reconcile drives
  // approved/rejected proposals through braid-api's single merge executor.
  BBB_API_INTERNAL_URL: z.string().url().default('http://api:4000'),
  BRAID_API_INTERNAL_URL: z.string().url().default('http://braid-api:4020'),
  // Bulwark engine (spec §9.2). The 7 bulwark-* jobs are thin HTTP callers that invoke the
  // engine over bulwark-api's internal routes, so all engine logic stays in one place.
  BULWARK_API_INTERNAL_URL: z.string().url().default('http://bulwark-api:4021'),
  QDRANT_URL: z.string().url().optional(),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),

  // Bin AV-scan (Bin master §9.3). 'eicar' (default) does a dependency-free
  // signature scan — it flags the standard EICAR test string as infected and
  // otherwise marks the object clean, so the serving pipeline is autonomous on
  // a bare stack. 'clamav' streams bytes to a clamd at CLAMAV_HOST:CLAMAV_PORT
  // (INSTREAM). 'off' marks every object 'skipped' (no inspection performed).
  BIN_AV_SCAN_MODE: z.enum(['eicar', 'clamav', 'off']).default('eicar'),
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  // The largest Bin object the AV scan reads (#505). The scan streams, so this bounds scan time,
  // not memory; a larger object is not read and ends `error` (unservable) with a plain reason.
  // Keep it at least bin-api's BIN_PRESIGNED_MAX_FILE_SIZE_BYTES (both default 5 GiB).
  BIN_AV_SCAN_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024 * 1024),
  ...documentReadEnvShape,

  ...s3EnvShape,
  // Bastion's own bucket (Bastion spec 7, 9.1). Only bastion-export-packet touches it, with the
  // shared S3_* credentials above and THIS bucket name, never S3_BUCKET.
  BASTION_S3_BUCKET: z.string().min(3).default('bigbluebam-bastion'),

  // Database backup (Backup app, Platform scope).
  //  - BACKUP_SCHEDULE_CRON: when the nightly automatic backup runs (UTC).
  //  - BACKUP_RETENTION_COUNT: how many scheduled backups to keep (0 = keep all).
  //  - BACKUP_KEY_PREFIX: object-key prefix for dump archives in S3_BUCKET.
  BACKUP_SCHEDULE_CRON: z.string().default('0 3 * * *'), // 3 AM UTC daily
  BACKUP_RETENTION_COUNT: z.coerce.number().int().nonnegative().default(14),
  BACKUP_KEY_PREFIX: z.string().default('backups/platform'),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:', result.error.flatten().fieldErrors);
    throw new Error('Invalid environment variables');
  }
  return result.data;
}
