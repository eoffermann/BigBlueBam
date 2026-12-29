import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Every service resolves a web or device user's org in the same order as
// apps/api: X-Org-Id, then sessions.active_org_id (Bam's switch-org), then
// the default membership (#518). The behaviour is tested per auth-plugin
// template (apps/<service>/test/session-org.test.ts); this guards the rest:
// each satellite's cookie path and device-token path hand the session's org
// to the resolver, and every satellite copy of resolveOrgContext and
// buildAuthUser is the same code, so a new service or an edited copy cannot
// drop or change the order.

const appsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const norm = (s: string) => s.replace(/\r\n/g, '\n');

const services = readdirSync(appsDir)
  .filter((d) => d.endsWith('-api') && d !== 'api')
  .map((d) => ({ name: d, auth: join(appsDir, d, 'src', 'plugins', 'auth.ts') }))
  .filter((s) => existsSync(s.auth))
  .map((s) => ({ ...s, src: norm(readFileSync(s.auth, 'utf8')) }))
  .filter((s) => s.src.includes("startsWith('Bearer ')"));

// banter-api is the reference implementation and deliberately differs: its
// resolveOrgContext honours a SuperUser's non-member X-Org-Id and session
// org (as apps/api does). The satellites deliberately do not.
const satellites = services.filter((s) => s.name !== 'banter-api');

// The cookie path passes the session's org straight into buildAuthUser
// (banter-api passes it through a local first).
const COOKIE_CALL =
  /buildAuthUser\(\s*row\.user,\s*null,\s*request,\s*(?:row\.session\.active_org_id\b|sessionActiveOrgId\b)/;
const BANTER_LOCAL = /const sessionActiveOrgId = row\.session\.active_org_id\b/;
const DEVICE_CALL =
  /buildAuthUser\(\s*\{\s*\.\.\.device\.user,\s*is_superuser:\s*false\s*\},\s*null,\s*request,\s*device\.activeOrgId\s*\)/;

/** The text of `function <name>(` up to its closing brace at column 0. */
function functionSource(src: string, name: string): string | null {
  const start = src.search(new RegExp(`(?:export\\s+)?async\\s+function\\s+${name}\\(`));
  if (start < 0) return null;
  const end = src.indexOf('\n}\n', start);
  return end < 0 ? null : src.slice(start, end + 2);
}

/** Code only: no comments, no `export`, no whitespace. */
function normalised(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\bexport\s+/g, '')
    .replace(/\s+/g, '');
}

describe('session active org coverage across services', () => {
  it('finds the Bearer-accepting satellites', () => {
    expect(services.length).toBeGreaterThanOrEqual(17);
    expect(satellites.length).toBeGreaterThanOrEqual(16);
  });

  it.each(services.map((s) => [s.name, s]))('%s passes the session org on cookie and device paths', (_name, s) => {
    expect({ cookie: COOKIE_CALL.test(s.src) }).toEqual({ cookie: true });
    if (!/row\.session\.active_org_id\b/.test(s.src.match(COOKIE_CALL)?.[0] ?? '')) {
      expect({ local: BANTER_LOCAL.test(s.src) }).toEqual({ local: true });
    }
    expect({ device: DEVICE_CALL.test(s.src) }).toEqual({ device: true });
  });

  it.each(['resolveOrgContext', 'buildAuthUser'])('every satellite copy of %s is the same code', (fn) => {
    const copies = satellites.map((s) => ({ name: s.name, code: functionSource(s.src, fn) }));
    for (const c of copies) expect({ name: c.name, found: c.code !== null }).toEqual({ name: c.name, found: true });
    const reference = normalised(copies[0]?.code ?? '');
    expect(reference).toContain('sessionActiveOrgId');
    for (const c of copies) {
      expect({ name: c.name, same: normalised(c.code ?? '') === reference }).toEqual({ name: c.name, same: true });
    }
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
    expect(src).toMatch(/if \(request\.ws\) \{\s*request\.wsRefusal = \{ code: WS_CLOSE\.NOT_A_MEMBER, reason: WS_REASON_NOT_A_MEMBER \};\s*return;/);
    expect(src).toMatch(/if \(request\.ws\) \{\s*request\.wsRefusal = \{ code: WS_CLOSE\.RATE_LIMITED, reason: 'RATE_LIMITED' \};\s*return;/);
    expect(src).toMatch(/request\.deviceExpiresAt = device\.expiresAt;\s*request\.deviceToken = token;/);
  });
});
