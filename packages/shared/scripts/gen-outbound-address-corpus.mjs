// Generates test/fixtures/outbound-address-corpus.json: a few hundred IP
// address strings around every boundary of the outbound guard's address
// rules, each with the answer isBlockedAddress (src/outbound-url.ts) gives.
//
// The corpus is the shared truth for two implementations of the same rule:
//   - test/outbound-url.test.ts checks the TypeScript implementation against it;
//   - apps/voice-agent/tests/test_recording_source.py checks the voice
//     agent's Python port (apps/voice-agent/src/recording_source.py).
// A change to either implementation that alters any answer fails its test.
// After an intended rule change, rebuild the package and rerun:
//   pnpm --filter @bigbluebam/shared build
//   node packages/shared/scripts/gen-outbound-address-corpus.mjs
// then port the same change to the Python module.

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBlockedAddress } from '../dist/outbound-url.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../test/fixtures/outbound-address-corpus.json');

console.log('Generating the outbound address corpus...');

const v4ToInt = (ip) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
const intToV4 = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
const hex4 = (n) => n.toString(16);

// IPv4 ranges the guard refuses, plus a few public neighbours.
const V4_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const v4 = new Set(['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.100.100.200', '169.254.169.254']);
for (const [base, bits] of V4_CIDRS) {
  const start = v4ToInt(base);
  const size = 2 ** (32 - bits);
  for (const n of [start - 1, start, start + 1, start + size - 1, start + size]) {
    if (n >= 0 && n <= 0xffffffff) v4.add(intToV4(n));
  }
}

const addresses = new Set(v4);
// Every IPv6 form that embeds an IPv4 address.
for (const ip of v4) {
  const n = v4ToInt(ip);
  const hi = hex4((n >>> 16) & 0xffff);
  const lo = hex4(n & 0xffff);
  addresses.add(`::ffff:${ip}`);
  addresses.add(`::ffff:${hi}:${lo}`);
  addresses.add(`::${ip}`);
  addresses.add(`::ffff:0:${ip}`);
  addresses.add(`64:ff9b::${hi}:${lo}`);
  addresses.add(`2002:${hi}:${lo}::1`);
}

// IPv6 ranges and their neighbours.
for (const ip of [
  '::',
  '::1',
  '::2',
  '::ffff:0:0',
  '64:ff9b::',
  '64:ff9b:1::',
  '64:ff9b:1::1',
  '64:ff9b:2::1',
  '64:ff9a::1',
  '100::',
  '100::1',
  '100:0:0:1::1',
  '101::1',
  'ff::1',
  '2001::',
  '2001::1',
  '2001:1ff:ffff::1',
  '2001:200::1',
  '2001:db7:ffff::1',
  '2001:db8::1',
  '2001:db8:ffff::1',
  '2001:db9::1',
  '2001:4860:4860::8888',
  '2002::',
  '2003::1',
  'fbff:ffff::1',
  'fc00::',
  'fc00::1',
  'fd00::1',
  'fdff:ffff::1',
  'fe00::1',
  'fe7f:ffff::1',
  'fe80::',
  'fe80::1',
  'febf:ffff::1',
  'fec0::1',
  'feff:ffff::1',
  'ff00::',
  'ff02::1',
  'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  '2606:4700::1111',
  '[::1]',
  '[2606:4700::1111]',
  'fe80::1%eth0',
  '::1%lo',
]) {
  addresses.add(ip);
}

// Things that are not IP literals at all.
for (const s of [
  'not-an-ip',
  '',
  'localhost',
  '1.2.3',
  '1.2.3.4.5',
  '256.0.0.1',
  '1.2.3.4%eth0',
  ':::1',
  '12345::1',
]) {
  addresses.add(s);
}

const corpus = [...addresses].map((address) => ({ address, blocked: isBlockedAddress(address) }));
writeFileSync(out, `${JSON.stringify(corpus, null, 2)}\n`);
console.log(`Wrote ${corpus.length} entries to ${out}`);
