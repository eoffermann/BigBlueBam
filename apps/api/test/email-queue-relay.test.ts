import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mail that carries a credential or controls how an account is reached is
// enqueued WITHOUT an org, so it rides the platform relay, never an org's
// own SMTP override. Ordinary org mail keeps the org.

const { add } = vi.hoisted(() => ({ add: vi.fn(async () => ({ id: 'job-1' })) }));
vi.mock('bullmq', () => ({ Queue: vi.fn(() => ({ add })) }));
vi.mock('ioredis', () => ({ default: vi.fn(() => ({})) }));
vi.mock('../src/env.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379', SMTP_HOST: 'smtp.example.test', EMAIL_FROM: 'n@example.test' },
}));
vi.mock('../src/lib/urls.js', () => ({ spaBase: () => 'https://app.example.test/b3' }));
vi.mock('../src/db/index.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }),
  },
}));

import {
  sendMemberInvitationEmail,
  sendPasswordResetEmail,
  sendEmailVerificationEmail,
} from '../src/lib/email-queue.js';

const ORG = '11111111-1111-4111-8111-111111111111';

function lastJob() {
  const call = add.mock.calls.at(-1) as unknown as [string, Record<string, unknown>];
  return { name: call[0], data: call[1] };
}

beforeEach(() => {
  add.mockClear();
});

describe('email relay for account-security mail', () => {
  it('password reset carries no org', async () => {
    await sendPasswordResetEmail({
      to: 'a@example.test',
      token: 'raw-token',
      userName: 'A',
      expiresInMinutes: 30,
      // An older caller passing an org must not route the mail through it.
      ...({ orgId: ORG } as object),
    } as Parameters<typeof sendPasswordResetEmail>[0]);
    expect(lastJob().name).toBe('password-reset');
    expect(lastJob().data).not.toHaveProperty('org_id');
  });

  it('a new-account invitation with an onboarding link carries no org', async () => {
    await sendMemberInvitationEmail({
      to: 'new@example.test',
      orgName: 'Org',
      inviterName: 'Admin',
      invitedUserName: 'New',
      isNewUser: true,
      onboardingToken: 'onboarding-token',
      onboardingExpiresInMinutes: 60,
      orgId: ORG,
    });
    expect(lastJob().name).toBe('member-onboarding');
    expect(lastJob().data).not.toHaveProperty('org_id');
  });

  it('email verification carries no org', async () => {
    await sendEmailVerificationEmail({ to: 'a@example.test', token: 't', userName: 'A' });
    expect(lastJob().data).not.toHaveProperty('org_id');
  });

  it('an invitation for an existing account keeps the org and links to the invitations page', async () => {
    await sendMemberInvitationEmail({
      to: 'existing@example.test',
      orgName: 'Org',
      inviterName: 'Admin',
      invitedUserName: 'Existing',
      isNewUser: false,
      orgId: ORG,
    });
    const job = lastJob();
    expect(job.name).toBe('member-invitation');
    expect(job.data.org_id).toBe(ORG);
    expect(String(job.data.text)).toContain('https://app.example.test/b3/invitations');
    expect(String(job.data.text)).toContain('accept');
    expect(String(job.data.html)).not.toContain('password-reset?token=');
  });
});
