import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';

// Org-scoped sends connect to the exact address that passed the org relay
// destination check, with TLS verified against the relay name, so the mail
// library never resolves the relay name a second time. An org relay name that
// does not resolve is not sent to. A Blast campaign whose org relay is refused
// leaves the 'sending' state and the job is not retried.

const { lookup, createTransport, publishBoltEvent } = vi.hoisted(() => ({
  lookup: vi.fn(async (hostname: string) => {
    const table: Record<string, string[]> = {
      'smtp.org-relay.example': ['93.184.216.34'],
      'smtp.dual-stack.example': ['2a00:1450:4001:80b::200e', '142.250.102.108'],
      'relay.points-inside.example': ['172.18.0.4'],
    };
    const addrs = table[hostname];
    if (!addrs) throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  }),
  createTransport: vi.fn((_opts: Record<string, unknown>) => ({
    sendMail: vi.fn(async () => ({ messageId: 'm-1' })),
  })),
  publishBoltEvent: vi.fn(async () => undefined),
}));

vi.mock('node:dns/promises', () => ({ default: { lookup }, lookup }));
vi.mock('nodemailer', () => ({ default: { createTransport } }));
vi.mock('../src/utils/bolt-events.js', () => ({ publishBoltEvent }));

const dbState = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../src/utils/db.js', () => ({ getDb: () => dbState.current }));

import { processEmailJob, type EmailJobData } from '../src/jobs/email.job.js';
import { processBlastSendJob, type BlastSendJobData } from '../src/jobs/blast-send.job.js';
import {
  OrgSmtpRelayRefusedError,
  OrgSmtpRelayUnresolvedError,
  clearOrgSmtpConfigCache,
  getSmtpConfigForOrg,
} from '../src/utils/smtp-config.js';
import type { Env } from '../src/env.js';

const ENV = {
  SMTP_HOST: 'relay.platform.example',
  SMTP_PORT: 587,
  SMTP_USER: 'platform-user',
  SMTP_PASS: 'platform-pass',
  EMAIL_FROM: 'noreply@platform.example',
  TRACKING_BASE_URL: 'http://localhost',
} as unknown as Env;

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

/** A db whose raw execute() answers the org relay row; select/update serve the Blast job. */
function fakeDb(smtp: Record<string, unknown> | null, campaign?: Record<string, unknown>) {
  const updates: Array<Record<string, unknown>> = [];
  let selects = 0;
  const db = {
    execute: vi.fn(async () => (smtp ? [{ smtp }] : [])),
    select: () => ({
      from: () => ({
        where: () => {
          selects += 1;
          const rows = selects === 1 && campaign ? [campaign] : [];
          return Object.assign(Promise.resolve(rows), { limit: async () => rows });
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return Object.assign(Promise.resolve([]), {
          where: () => Object.assign(Promise.resolve([]), { returning: async () => [] }),
        });
      },
    }),
  };
  return { db, updates };
}

/** Options passed to the first createTransport call (empty when it was not called). */
const firstTransportOpts = (): Record<string, unknown> => createTransport.mock.calls[0]?.[0] ?? {};

const emailJob = (org_id?: string) =>
  ({ id: 'j-1', data: { to: 'person@example.com', subject: 'Hi', html: '<p>Hi</p>', org_id } }) as Job<EmailJobData>;

describe('org-scoped worker sends connect to the checked relay address', () => {
  beforeEach(() => {
    clearOrgSmtpConfigCache();
    createTransport.mockClear();
    lookup.mockClear();
  });

  it('returns the checked address and the relay name for the org layer', async () => {
    dbState.current = fakeDb({ host: 'smtp.org-relay.example', port: 587 }).db;
    const cfg = await getSmtpConfigForOrg(dbState.current as never, 'org-a', ENV);
    expect(cfg).toMatchObject({
      layer: 'org',
      host: 'smtp.org-relay.example',
      connectHost: '93.184.216.34',
      tlsServername: 'smtp.org-relay.example',
    });
  });

  it('builds the email transport with the checked IP and TLS pinned to the relay name', async () => {
    dbState.current = fakeDb({ host: 'smtp.org-relay.example', port: 465, secure: true, user: 'u', password: 'p' }).db;
    await processEmailJob(emailJob('org-b'), ENV, logger);
    expect(createTransport).toHaveBeenCalledTimes(1);
    const opts = firstTransportOpts();
    expect(opts.host).toBe('93.184.216.34');
    expect(opts.tls).toEqual({ servername: 'smtp.org-relay.example' });
    expect(opts.auth).toEqual({ user: 'u', pass: 'p' });
  });

  it('prefers the IPv4 record of a dual-stack org relay', async () => {
    dbState.current = fakeDb({ host: 'smtp.dual-stack.example', port: 587 }).db;
    await processEmailJob(emailJob('org-c'), ENV, logger);
    expect(firstTransportOpts().host).toBe('142.250.102.108');
  });

  it('does not send when the org relay name does not resolve', async () => {
    dbState.current = fakeDb({ host: 'smtp.not-live.example', port: 587 }).db;
    await expect(processEmailJob(emailJob('org-d'), ENV, logger)).rejects.toBeInstanceOf(
      OrgSmtpRelayUnresolvedError,
    );
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('refuses a private org relay without a retry and records the reason code', async () => {
    dbState.current = fakeDb({ host: 'relay.points-inside.example', port: 587 }).db;
    const err = await processEmailJob(emailJob('org-e'), ENV, logger).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgSmtpRelayRefusedError);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err).toMatchObject({
      code: 'ORG_SMTP_RELAY_REFUSED',
      smtp_context: { org_id: 'org-e', host: 'relay.points-inside.example', port: 587 },
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('keeps using the platform relay by name for platform-level mail', async () => {
    dbState.current = fakeDb(null).db;
    await processEmailJob(emailJob(), ENV, logger);
    const opts = firstTransportOpts();
    expect(opts.host).toBe('relay.platform.example');
    expect(opts.tls).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('Blast campaign with an org relay that cannot be used', () => {
  const campaign = {
    id: 'c-1',
    organization_id: 'org-f',
    status: 'sending',
    segment_id: null,
    subject: 'S',
    html_body: '<p>x</p>',
  };
  const blastJob = { id: 'b-1', data: { campaign_id: 'c-1', org_id: 'org-f' }, updateProgress: vi.fn() } as unknown as Job<BlastSendJobData>;

  beforeEach(() => {
    clearOrgSmtpConfigCache();
    createTransport.mockClear();
  });

  it('moves the campaign out of sending and fails without a retry when the relay is refused', async () => {
    const { db, updates } = fakeDb({ host: 'relay.points-inside.example', port: 587 }, campaign);
    dbState.current = db;
    const err = await processBlastSendJob(blastJob, ENV, logger).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(updates).toContainEqual(expect.objectContaining({ status: 'paused' }));
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('moves the campaign out of sending and fails without a retry when the relay does not resolve', async () => {
    const { db, updates } = fakeDb({ host: 'smtp.not-live.example', port: 587 }, campaign);
    dbState.current = db;
    const err = await processBlastSendJob(blastJob, ENV, logger).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err).toMatchObject({ code: 'ORG_SMTP_RELAY_UNRESOLVED' });
    expect(updates).toContainEqual(expect.objectContaining({ status: 'paused' }));
  });

  it('builds the Blast transport with the checked IP and TLS pinned to the relay name', async () => {
    const { db } = fakeDb({ host: 'smtp.org-relay.example', port: 587 }, campaign);
    dbState.current = db;
    await processBlastSendJob(blastJob, ENV, logger);
    const opts = firstTransportOpts();
    expect(opts.host).toBe('93.184.216.34');
    expect(opts.tls).toEqual({ servername: 'smtp.org-relay.example' });
  });
});
