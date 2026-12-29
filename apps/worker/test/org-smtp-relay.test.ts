import { describe, it, expect, vi, beforeEach } from 'vitest';

// Org-scoped worker sends resolve the org's own relay with only the org's own
// credentials, and refuse an org relay that is not a public mail server on a
// mail port (checked on every send, so a stored hostname whose DNS now points
// at a private address is refused too). With no org relay, the platform relay
// and its credentials are used.

const { lookup } = vi.hoisted(() => ({
  lookup: vi.fn(async (hostname: string) => {
    const table: Record<string, string[]> = {
      'smtp.org-relay.example': ['93.184.216.34'],
      'relay.points-inside.example': ['172.18.0.4'],
    };
    const addrs = table[hostname];
    if (!addrs) throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    return addrs.map((address) => ({ address, family: 4 }));
  }),
}));
vi.mock('node:dns/promises', () => ({ default: { lookup }, lookup }));

import {
  OrgSmtpRelayRefusedError,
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
} as unknown as Env;

// One row shape serves both loaders: the org loader reads `smtp`, the
// platform loader reads `key` / `value` (no platform rows here).
function dbWithOrgRelay(smtp: Record<string, unknown> | null) {
  return { execute: vi.fn(async () => (smtp ? [{ smtp }] : [])) };
}

describe('worker org SMTP relay resolution', () => {
  beforeEach(() => {
    clearOrgSmtpConfigCache();
    lookup.mockClear();
  });

  it('uses the org relay with no credentials when the org set none', async () => {
    const db = dbWithOrgRelay({ host: 'smtp.org-relay.example', port: 587, user: '', password: '' });
    const cfg = await getSmtpConfigForOrg(db as never, 'org-1', ENV);
    expect(cfg).toMatchObject({ layer: 'org', host: 'smtp.org-relay.example', user: null, pass: null });
  });

  it('uses the org relay with the org credentials when set', async () => {
    const db = dbWithOrgRelay({ host: 'smtp.org-relay.example', port: 465, user: 'org-user', password: 'org-pass' });
    const cfg = await getSmtpConfigForOrg(db as never, 'org-2', ENV);
    expect(cfg).toMatchObject({ layer: 'org', user: 'org-user', pass: 'org-pass', port: 465 });
  });

  it('refuses an org relay on a container service name', async () => {
    const db = dbWithOrgRelay({ host: 'redis', port: 6379 });
    await expect(getSmtpConfigForOrg(db as never, 'org-3', ENV)).rejects.toBeInstanceOf(OrgSmtpRelayRefusedError);
  });

  it('refuses an org relay whose hostname resolves to a private address', async () => {
    const db = dbWithOrgRelay({ host: 'relay.points-inside.example', port: 587 });
    await expect(getSmtpConfigForOrg(db as never, 'org-4', ENV)).rejects.toBeInstanceOf(OrgSmtpRelayRefusedError);
  });

  it('uses the platform relay and its credentials when the org has no relay', async () => {
    const db = dbWithOrgRelay(null);
    const cfg = await getSmtpConfigForOrg(db as never, 'org-5', ENV);
    expect(cfg).toMatchObject({
      layer: 'env',
      host: 'relay.platform.example',
      user: 'platform-user',
      pass: 'platform-pass',
    });
    expect(lookup).not.toHaveBeenCalled();
  });
});
