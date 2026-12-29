import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// requireScope('admin') limits API keys only: every signed-in session passes
// it, whatever the caller's org role. So a route that asks for an admin-scope
// key must also check the caller's role, with requireOrgAdmin (or a
// SuperUser guard) in the same preHandler list. The few routes that are
// deliberately open to some non-admins check the role in the handler and
// are listed below with the reason.

const ROUTES_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../src/routes');

const ROLE_GUARDS = ['requireOrgAdmin', 'requireSuperuser', 'requirePlatformSuperuser', 'requireServiceAuth'];

/** Routes that take requireScope('admin') without an admin-only guard, and why. */
const HANDLER_CHECKED: Record<string, string> = {
  'POST /org/members/invite':
    'members may invite when members_can_invite_members is on; ensureCallerMayInvite checks the role',
  'POST /org/members/invite/bulk':
    'members may invite when members_can_invite_members is on; ensureCallerMayInvite checks the role',
  // Account security for the caller's own account: any role may use them
  // from a web session; an API key needs admin scope.
  'POST /auth/api-keys': "the caller's own keys; the handler applies members_can_create_api_keys and scope caps",
  'POST /auth/api-keys/:id/rotate': "the caller's own key",
  'DELETE /auth/api-keys/:id': "the caller's own key",
  'POST /auth/change-password': "the caller's own password",
  'POST /auth/me/email': "the caller's own sign-in address",
  'POST /auth/service-accounts':
    'members may create service accounts; the handler checks the role, the account role and the org settings',
  'POST /auth/service-accounts/:id/rotate':
    'the creator or an org admin; the handler checks the role and the create limits',
  'DELETE /auth/service-accounts/:id': 'the creator or an org admin; the handler checks the role',
};

interface RouteGate {
  file: string;
  key: string;
  preHandler: string;
}

function routesWithAdminScope(): RouteGate[] {
  const out: RouteGate[] = [];
  const routeRe =
    /fastify\.(get|post|patch|put|delete)\s*(?:<[^>]*(?:<[^>]*>[^>]*)*>)?\s*\(\s*['"`]([^'"`]+)['"`]/g;
  for (const file of readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(join(ROUTES_DIR, file), 'utf8');
    for (const m of src.matchAll(routeRe)) {
      const after = src.slice(m.index! + m[0].length, m.index! + m[0].length + 1200);
      const ph = /preHandler:\s*\[([\s\S]*?)\]\s*[,}]/.exec(after);
      if (!ph) continue;
      if (!ph[1]!.includes("requireScope('admin')")) continue;
      out.push({ file, key: `${m[1]!.toUpperCase()} ${m[2]}`, preHandler: ph[1]! });
    }
  }
  return out;
}

describe("routes that take requireScope('admin') also check the caller role", () => {
  const routes = routesWithAdminScope();

  it('finds the admin-scope routes', () => {
    expect(routes.length).toBeGreaterThan(20);
  });

  it('every one carries an admin-only guard or is listed with its reason', () => {
    const missing = routes
      .filter((r) => !ROLE_GUARDS.some((g) => r.preHandler.includes(g)))
      .filter((r) => !(r.key in HANDLER_CHECKED))
      .map((r) => `${r.file}: ${r.key}`);
    expect(missing).toEqual([]);
  });

  it('the listed exceptions still exist', () => {
    const keys = new Set(routes.map((r) => r.key));
    for (const key of Object.keys(HANDLER_CHECKED)) expect(keys.has(key)).toBe(true);
  });
});
