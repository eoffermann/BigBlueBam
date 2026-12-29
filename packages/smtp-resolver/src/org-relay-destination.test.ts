import { describe, expect, it, vi } from 'vitest';
import {
  ORG_SMTP_ALLOWED_PORTS,
  checkOrgSmtpDestination,
  checkOrgSmtpRelay,
  isPublicSmtpAddress,
} from './index.js';

describe('org relay destination policy (synchronous part)', () => {
  it.each([
    'smtp.gmail.com',
    'smtp.org-relay.example',
    'mail.example.co.uk',
    'SMTP.Example.COM.',
    '93.184.216.34',
    '8.8.8.8',
    '2a00:1450:4001:80b::200e',
    '[2606:4700::6810:84e5]',
  ])('accepts the public destination %s on port 587', (host) => {
    expect(checkOrgSmtpDestination(host, 587)).toEqual({ ok: true });
  });

  it.each([
    'postgres',
    'redis',
    'voice-agent',
    'localhost',
    'api.localhost',
    'printer.local',
    'mail.corp.internal',
    'nas.lan',
    'router.home.arpa',
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.5',
    '172.17.0.2',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '012.0.0.1',
    '127.1',
    '0x7f.1',
    '2130706433',
    '::1',
    '[::1]',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '64:ff9b::a00:1',
    'smtp_relay.example.com',
    'mail..example.com',
    '-bad.example.com',
    '',
    '   ',
  ])('refuses the host %j', (host) => {
    const r = checkOrgSmtpDestination(host, 587);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.field).toBe('host');
  });

  it('allows only the mail ports', () => {
    for (const port of ORG_SMTP_ALLOWED_PORTS) {
      expect(checkOrgSmtpDestination('smtp.example.com', port)).toEqual({ ok: true });
    }
    for (const port of [22, 80, 443, 1025, 3001, 4003, 5432, 6379, 8080, 65535]) {
      const r = checkOrgSmtpDestination('smtp.example.com', port);
      expect(r.ok, String(port)).toBe(false);
      if (!r.ok) expect(r.field).toBe('port');
    }
  });

  it('classifies addresses', () => {
    expect(isPublicSmtpAddress('93.184.216.34')).toBe(true);
    expect(isPublicSmtpAddress('10.20.30.40')).toBe(false);
    expect(isPublicSmtpAddress('fd00::1')).toBe(false);
    expect(isPublicSmtpAddress('not-an-ip')).toBe(false);
  });
});

describe('org relay destination policy (with DNS)', () => {
  const lookupOf = (table: Record<string, string[]>) =>
    vi.fn(async (h: string) => {
      const addrs = table[h];
      if (!addrs) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return addrs.map((address) => ({ address }));
    });

  it('returns the first resolved address when every record is public', async () => {
    const lookup = lookupOf({ 'smtp.example.com': ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'] });
    await expect(checkOrgSmtpRelay('smtp.example.com', 587, lookup)).resolves.toEqual({
      ok: true,
      address: '93.184.216.34',
    });
  });

  it('refuses a name with any private record', async () => {
    const lookup = lookupOf({ 'relay.example.com': ['93.184.216.34', '10.0.0.9'] });
    const r = await checkOrgSmtpRelay('relay.example.com', 587, lookup);
    expect(r.ok).toBe(false);
  });

  it('reports a name that does not resolve with a null address', async () => {
    const lookup = lookupOf({});
    await expect(checkOrgSmtpRelay('smtp.not-live.example', 587, lookup)).resolves.toEqual({
      ok: true,
      address: null,
    });
  });

  it('does not look up IP literals or names refused by the synchronous policy', async () => {
    const lookup = lookupOf({});
    await expect(checkOrgSmtpRelay('93.184.216.34', 25, lookup)).resolves.toEqual({
      ok: true,
      address: '93.184.216.34',
    });
    expect((await checkOrgSmtpRelay('postgres', 5432, lookup)).ok).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });
});
