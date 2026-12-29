import nodemailer from 'nodemailer';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { smtpOrgIdForEmailJob } from '@bigbluebam/smtp-resolver';
import type { Env } from '../env.js';
import { getDb } from '../utils/db.js';
import {
  getSmtpConfig,
  getSmtpConfigForOrg,
  orgSendTransportKey,
  orgSendTransportOptions,
  type OrgSendSmtpConfig,
  type ResolvedSmtpConfig,
} from '../utils/smtp-config.js';

export interface EmailJobData {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /**
   * Optional originating org. When set, the worker resolves the SMTP relay
   * org-first (org override → platform → env) so transactional mail an org
   * triggered (e.g. a member invitation) rides that org's own relay if it
   * configured one. Platform-level mail with no org context (system alerts,
   * the first-org bootstrap invite) omits this and uses the platform relay.
   */
  org_id?: string;
}

// Cached transports keyed by a fingerprint of the resolved config. When the
// operator updates SMTP settings in the UI, the resolver cache (30s TTL)
// drops first, then the next call produces a new fingerprint and we build
// a fresh transport. Old transports are gc'd naturally. We keep one slot
// per fingerprint so different orgs' relays don't thrash a single slot.
const transportCache = new Map<string, nodemailer.Transporter>();

/**
 * Platform-level jobs have no connect address of their own; treat the
 * configured host as the connect host so both kinds of job share one
 * transport builder. Org-scoped jobs carry the checked connect address
 * from getSmtpConfigForOrg.
 */
function asSendConfig(cfg: ResolvedSmtpConfig | OrgSendSmtpConfig): OrgSendSmtpConfig {
  if ('connectHost' in cfg) return cfg;
  return { ...cfg, layer: cfg.source === 'env' ? 'env' : 'platform', connectHost: cfg.host, tlsServername: undefined };
}

function transportFor(cfg: OrgSendSmtpConfig): nodemailer.Transporter {
  const key = orgSendTransportKey(cfg);
  const existing = transportCache.get(key);
  if (existing) return existing;
  const transport = nodemailer.createTransport(orgSendTransportOptions(cfg));
  transportCache.set(key, transport);
  return transport;
}

export async function processEmailJob(
  job: Job<EmailJobData>,
  env: Env,
  logger: Logger,
): Promise<void> {
  const { to, subject, html, text } = job.data;
  // Account-security jobs (password reset, onboarding, email verification,
  // email change notice) always use the platform relay, even when a
  // producer attached an org: an org's own relay must never carry mail that
  // controls an account which may also belong to other orgs.
  const org_id = smtpOrgIdForEmailJob(job.name, job.data.org_id);

  logger.info({ jobId: job.id, to, subject, org_id }, 'Processing email job');

  // Org-scoped jobs resolve org → platform → env; platform-level jobs use
  // the platform → env resolver. Both share the same env fallback.
  // getSmtpConfigForOrg throws OrgSmtpRelayRefusedError (not retried) or
  // OrgSmtpRelayUnresolvedError when the org's own relay cannot be used;
  // the job fails and the queue's failed listener records it.
  const resolved = org_id
    ? await getSmtpConfigForOrg(getDb(), org_id, env)
    : await getSmtpConfig(getDb(), env);
  const cfg = resolved ? asSendConfig(resolved) : null;
  const transport = cfg ? transportFor(cfg) : null;

  if (!transport || !cfg) {
    logger.warn(
      { to, subject, html: html.substring(0, 200), text: text?.substring(0, 200) },
      'SMTP not configured (neither system_settings nor env vars) — logging email instead of sending',
    );
    return;
  }

  try {
    const info = await transport.sendMail({
      from: cfg.from,
      to,
      subject,
      html,
      text: text ?? undefined,
    });
    logger.info({ jobId: job.id, messageId: info.messageId }, 'Email sent successfully');
  } catch (err) {
    // Attach the resolved SMTP context so the SuperUser Log Analysis
    // tab can show "tried to send via foo:465 (TLS on)" instead of
    // making the operator guess which config the failure came from.
    (err as Error & { smtp_context?: unknown }).smtp_context = {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      source: cfg.source,
      layer: cfg.layer,
    };
    throw err;
  }
}
