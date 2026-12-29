import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';

// Account-security mail (password reset, onboarding, email verification,
// email change notice) must go through the platform relay even when the job
// names an org. Ordinary org mail still uses the org's own relay.

const { sendMail, getSmtpConfig, getSmtpConfigForOrg } = vi.hoisted(() => {
  const relay = (host: string) => ({
    host,
    port: 587,
    secure: false,
    from: 'noreply@example.test',
    source: 'db',
  });
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: 'm-1' }),
    getSmtpConfig: vi.fn(async () => relay('platform-relay')),
    getSmtpConfigForOrg: vi.fn(async () => ({
      ...relay('org-relay'),
      layer: 'org',
      connectHost: '203.0.113.10',
      tlsServername: 'org-relay',
    })),
  };
});
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail })) },
}));
vi.mock('../src/utils/db.js', () => ({ getDb: vi.fn(() => ({ execute: vi.fn() })) }));
// Only the two resolvers are replaced; the transport helpers stay real.
vi.mock('../src/utils/smtp-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/smtp-config.js')>()),
  getSmtpConfig,
  getSmtpConfigForOrg,
}));

import { processEmailJob, type EmailJobData } from '../src/jobs/email.job.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const env = {} as never;

function job(name: string, data: EmailJobData): Job<EmailJobData> {
  return { id: `job-${name}`, name, data } as unknown as Job<EmailJobData>;
}

const message = { to: 'person@example.test', subject: 's', html: '<p>x</p>' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('email relay selection', () => {
  it.each(['password-reset', 'member-onboarding', 'email-verification', 'email-change-notice'])(
    '%s uses the platform relay even when an org is attached',
    async (name) => {
      await processEmailJob(job(name, { ...message, org_id: 'org-1' }), env, logger);
      expect(getSmtpConfigForOrg).not.toHaveBeenCalled();
      expect(getSmtpConfig).toHaveBeenCalledTimes(1);
      expect(sendMail).toHaveBeenCalledTimes(1);
    },
  );

  it('an ordinary org invitation still uses the org relay', async () => {
    await processEmailJob(job('member-invitation', { ...message, org_id: 'org-1' }), env, logger);
    expect(getSmtpConfigForOrg).toHaveBeenCalledWith(expect.anything(), 'org-1', env);
    expect(getSmtpConfig).not.toHaveBeenCalled();
  });
});
