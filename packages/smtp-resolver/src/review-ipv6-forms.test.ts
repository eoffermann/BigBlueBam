import { describe, it, expect } from 'vitest';
import { checkOrgSmtpDestination, checkOrgSmtpRelay, isPublicSmtpAddress } from './index.js';

// Review: non-canonical (uncompressed / zero-padded) spellings of loopback,
// IPv4-mapped and private IPv6 addresses must be judged the same as their
// canonical spellings.
describe('review: IPv6 literal spellings', () => {
  const internal = [
    '0:0:0:0:0:0:0:1', // ::1 loopback
    '0::1', // ::1 loopback
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '0:0:0:0:0:ffff:7f00:1', // ::ffff:127.0.0.1
    '0:0:0:0:0:ffff:a00:1', // ::ffff:10.0.0.1
    '0::ffff:ac11:2', // ::ffff:172.17.0.2
    '0:0:0:0:0:0:0:0', // ::
  ];
  for (const ip of internal) {
    it(`isPublicSmtpAddress(${ip}) is false`, () => {
      expect(isPublicSmtpAddress(ip)).toBe(false);
    });
    it(`checkOrgSmtpDestination(${ip}, 25) refuses`, () => {
      expect(checkOrgSmtpDestination(ip, 25).ok).toBe(false);
    });
    it(`checkOrgSmtpRelay(${ip}, 25) refuses`, async () => {
      const r = await checkOrgSmtpRelay(ip, 25, async () => []);
      expect(r.ok).toBe(false);
    });
  }
});
