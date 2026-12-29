import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Device (bbs_) tokens must work on every service that accepts Bearer
// credentials. Each satellite carries an identical lib/device-auth.ts; this
// guards both facts so a new service or an edited copy cannot drift.

const appsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const norm = (s: string) => s.replace(/\r\n/g, '\n');

const services = readdirSync(appsDir)
  .filter((d) => d.endsWith('-api') && d !== 'api')
  .map((d) => ({ name: d, auth: join(appsDir, d, 'src', 'plugins', 'auth.ts') }))
  .filter((s) => existsSync(s.auth))
  .map((s) => ({ ...s, src: norm(readFileSync(s.auth, 'utf8')) }))
  .filter((s) => s.src.includes("startsWith('Bearer ')"));

describe('device-token coverage across services', () => {
  it('finds the Bearer-accepting satellites', () => {
    expect(services.length).toBeGreaterThanOrEqual(17);
  });

  it.each(services.map((s) => [s.name, s]))('%s accepts device tokens', (_name, s) => {
    expect(s.src).toContain('isDeviceToken(token)');
    expect(s.src).toContain('deviceAuthErrorBody(request.deviceAuthError');
  });

  it('every satellite copy of lib/device-auth.ts is identical', () => {
    const copies = services.map((s) => ({
      name: s.name,
      src: norm(readFileSync(join(appsDir, s.name, 'src', 'lib', 'device-auth.ts'), 'utf8')),
    }));
    const reference = copies[0]?.src;
    for (const c of copies) {
      expect({ name: c.name, same: c.src === reference }).toEqual({ name: c.name, same: true });
    }
  });
});
