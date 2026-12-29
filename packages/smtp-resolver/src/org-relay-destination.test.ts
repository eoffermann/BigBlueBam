import { describe, expect, it, vi } from 'vitest';
import {
  ORG_SMTP_ALLOWED_PORTS,
  checkOrgSmtpDestination,
  checkOrgSmtpRelay,
  isPublicSmtpAddress,
  resolveOrgSmtpConnection,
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

  it('accepts the Amazon SES alternate ports', () => {
    expect(ORG_SMTP_ALLOWED_PORTS).toEqual(expect.arrayContaining([2465, 2587]));
    expect(checkOrgSmtpDestination('email-smtp.us-east-1.amazonaws.com', 2587)).toEqual({ ok: true });
    expect(checkOrgSmtpDestination('email-smtp.us-east-1.amazonaws.com', 2465)).toEqual({ ok: true });
  });

  it.each([
    '2a00:1450:4001:080b:0000:0000:0000:200e',
    '2a00:1450:4001:80b:0:0:0:200e',
    '2606:4700:0::6810:84e5',
  ])('judges an uncompressed or zero-padded public IPv6 spelling as public: %s', (ip) => {
    expect(isPublicSmtpAddress(ip)).toBe(true);
  });

  it.each([
    ['::ffff:93.184.216.34', 'IPv4-mapped'],
    ['0:0:0:0:0:ffff:5db8:d822', 'IPv4-mapped, uncompressed'],
    ['::a00:1', 'IPv4-compatible'],
    ['0064:ff9b:0000:0000:0000:0000:0a00:0001', 'NAT64, zero-padded'],
    ['64:ff9b:1::a00:1', 'local-use NAT64'],
    ['0100:0:0:0:0:0:0:1', 'discard-only'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo'],
    ['2001:db8::1', 'documentation'],
    ['2001:0DB8:0:0:0:0:0:1', 'documentation, uncompressed upper case'],
    ['3fff::1', 'documentation (3fff::/20)'],
    ['2002:a00:1::1', '6to4'],
    ['FE80:0:0:0:0:0:0:1', 'link-local, uncompressed'],
    ['fd00:0000:0000:0000:0000:0000:0000:0001', 'unique local, zero-padded'],
    ['1:2:3:4:5:6:7:8:9', 'too many groups'],
    ['1::2::3', 'two compressions'],
  ])('refuses %s (%s)', (ip) => {
    expect(isPublicSmtpAddress(ip)).toBe(false);
    expect(checkOrgSmtpDestination(ip, 587).ok).toBe(false);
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

  it('prefers an IPv4 record when the name answers AAAA first', async () => {
    const lookup = lookupOf({ 'smtp.example.com': ['2a00:1450:4001:80b::200e', '142.250.102.108'] });
    await expect(checkOrgSmtpRelay('smtp.example.com', 587, lookup)).resolves.toEqual({
      ok: true,
      address: '142.250.102.108',
    });
  });

  it('uses the first record when every record is IPv6', async () => {
    const lookup = lookupOf({ 'smtp.example.com': ['2a00:1450:4001:80b::200e', '2a00:1450:4001:80b::200f'] });
    await expect(checkOrgSmtpRelay('smtp.example.com', 587, lookup)).resolves.toEqual({
      ok: true,
      address: '2a00:1450:4001:80b::200e',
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

describe('org relay connection target', () => {
  const lookupOf = (table: Record<string, string[]>) =>
    vi.fn(async (h: string) => {
      const addrs = table[h];
      if (!addrs) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return addrs.map((address) => ({ address }));
    });

  it('connects to the checked address and verifies TLS against the relay name', async () => {
    const lookup = lookupOf({ 'smtp.example.com': ['93.184.216.34'] });
    await expect(resolveOrgSmtpConnection('SMTP.Example.com.', 587, lookup)).resolves.toEqual({
      ok: true,
      connectHost: '93.184.216.34',
      tlsServername: 'smtp.example.com',
    });
  });

  it('connects to an IP literal directly with no TLS name override', async () => {
    const lookup = lookupOf({});
    await expect(resolveOrgSmtpConnection('[2606:4700::6810:84e5]', 465, lookup)).resolves.toEqual({
      ok: true,
      connectHost: '2606:4700::6810:84e5',
      tlsServername: undefined,
    });
  });

  it('refuses a name that does not resolve instead of letting the mail library resolve it', async () => {
    const r = await resolveOrgSmtpConnection('smtp.not-live.example', 587, lookupOf({}));
    expect(r).toMatchObject({ ok: false, code: 'dns', field: 'host' });
  });

  it('refuses a name that resolves to a private address', async () => {
    const r = await resolveOrgSmtpConnection('relay.example.com', 587, lookupOf({ 'relay.example.com': ['10.0.0.7'] }));
    expect(r).toMatchObject({ ok: false, code: 'destination', field: 'host' });
  });

  it('refuses a non-mail port', async () => {
    const r = await resolveOrgSmtpConnection('smtp.example.com', 22, lookupOf({ 'smtp.example.com': ['93.184.216.34'] }));
    expect(r).toMatchObject({ ok: false, code: 'destination', field: 'port' });
  });
});
