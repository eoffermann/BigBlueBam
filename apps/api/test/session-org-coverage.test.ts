import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Every service resolves a web or device user's org in the same order as
// apps/api: X-Org-Id, then sessions.active_org_id (Bam's switch-org), then
// the default membership (#518). The behaviour is tested per auth-plugin
// template (apps/<service>/test/session-org.test.ts); this guards the rest:
// each satellite's cookie path and device-token path hand the session's org
// to the resolver, so a new service or an edited copy cannot drop it.

const appsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const norm = (s: string) => s.replace(/\r\n/g, '\n');

const services = readdirSync(appsDir)
  .filter((d) => d.endsWith('-api') && d !== 'api')
  .map((d) => ({ name: d, auth: join(appsDir, d, 'src', 'plugins', 'auth.ts') }))
  .filter((s) => existsSync(s.auth))
  .map((s) => ({ ...s, src: norm(readFileSync(s.auth, 'utf8')) }))
  .filter((s) => s.src.includes("startsWith('Bearer ')"));

describe('session active org coverage across services', () => {
  it('finds the Bearer-accepting satellites', () => {
    expect(services.length).toBeGreaterThanOrEqual(17);
  });

  it.each(services.map((s) => [s.name, s]))('%s passes the session org on cookie and device paths', (_name, s) => {
    expect({ cookie: s.src.includes('row.session.active_org_id') }).toEqual({ cookie: true });
    expect({ device: s.src.includes('device.activeOrgId') }).toEqual({ device: true });
  });

  // Sockets that resolve their own identity share lib/socket-identity.ts.
  const socketServices = ['beacon-api', 'board-api', 'brief-api', 'bureau-api'];

  it('every copy of lib/socket-identity.ts is identical', () => {
    const copies = socketServices.map((name) => ({
      name,
      src: norm(readFileSync(join(appsDir, name, 'src', 'lib', 'socket-identity.ts'), 'utf8')),
    }));
    const reference = copies[0]?.src;
    for (const c of copies) {
      expect({ name: c.name, same: c.src === reference }).toEqual({ name: c.name, same: true });
    }
  });

  it.each(socketServices)('%s auth plugin leaves socket refusals to the handler', (name) => {
    const src = services.find((s) => s.name === name)?.src ?? '';
    expect(src).toContain('request.wsRefusal = { code: WS_CLOSE.NOT_A_MEMBER');
    expect(src).toContain('request.deviceToken = token;');
  });
});
