/**
 * alertSuperusers: email every active human SuperUser about a platform
 * condition that needs an operator.
 *
 * A system_errors row alone is passive: it shows on the SuperUser Logs
 * page and nowhere else, so a warning nobody goes looking for is never
 * seen (the TURN certificate expired in production that way). Callers
 * use this for conditions that stop a feature outright, and should call
 * it once per state change, not on every run.
 *
 * Mail goes through the normal `email` queue with no org_id, so it rides
 * the platform SMTP relay. When SMTP is not configured the email job logs
 * the message instead of sending it, which is the same behavior as every
 * other platform mail.
 */
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { getDb } from './db.js';
import type { EmailJobData } from '../jobs/email.job.js';

export interface SuperuserAlert {
  subject: string;
  /** Plain text body. It is HTML-escaped for the html part. */
  text: string;
}

export interface AlertQueueLike {
  add(name: string, data: EmailJobData, opts?: Record<string, unknown>): Promise<unknown>;
}

let cachedQueue: Queue | null = null;
function getEmailQueue(): AlertQueueLike {
  if (!cachedQueue) {
    const conn = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: null,
    });
    cachedQueue = new Queue('email', { connection: conn });
  }
  return cachedQueue as unknown as AlertQueueLike;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Returns the number of SuperUsers the alert was queued for. */
export async function alertSuperusers(
  alert: SuperuserAlert,
  logger: Logger,
  queue: AlertQueueLike = getEmailQueue(),
): Promise<number> {
  // Sentinel and service accounts use *.internal addresses and are not
  // people; skip them along with deactivated accounts.
  const rows = (await getDb().execute(sql`
    SELECT email
    FROM users
    WHERE is_superuser = true
      AND is_active = true
      AND kind = 'human'
      AND email NOT LIKE '%.internal'
  `)) as unknown as Array<{ email: string }>;

  const recipients = [...new Set(rows.map((r) => r.email).filter(Boolean))];
  if (recipients.length === 0) {
    logger.warn({ subject: alert.subject }, 'alertSuperusers: no active human SuperUser to alert');
    return 0;
  }

  const html = `<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(alert.text)}</pre>`;
  for (const to of recipients) {
    await queue.add(
      'system-alert',
      { to, subject: alert.subject, html, text: alert.text },
      { attempts: 3, backoff: { type: 'exponential', delay: 60_000 } },
    );
  }
  logger.warn({ subject: alert.subject, recipients: recipients.length }, 'alertSuperusers: alert queued');
  return recipients.length;
}
