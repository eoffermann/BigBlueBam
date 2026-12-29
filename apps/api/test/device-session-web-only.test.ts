import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Device (bbs_) sessions are for the mobile apps: they must not mint other
// credentials (web-only, like POST /auth/api-keys), and their permission
// matrix must not be shared with the same account's web sessions.

vi.mock('../src/db/index.js', () => ({ db: {}, connection: { end: vi.fn() } }));

const routesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/routes');
const read = (f: string) => readFileSync(join(routesDir, f), 'utf8').replace(/\r\n/g, '\n');

/** The preHandler list of `fastify.post('<path>', { preHandler: [...] })`. */
function postPreHandlers(file: string, path: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `fastify\\.post(?:<[^>]*>)?\\(\\s*'${escaped}',\\s*\\{[\\s\\S]*?preHandler:\\s*\\[([\\s\\S]*?)\\]`,
  );
  const m = read(file).match(re);
  if (!m?.[1]) throw new Error(`POST ${path} not found in ${file}`);
  return m[1];
}

describe('credential-minting routes are web-session only', () => {
  it.each([
    ['api-key.routes.ts', '/auth/api-keys'],
    ['api-key.routes.ts', '/auth/api-keys/:id/rotate'],
    ['org.routes.ts', '/org/members/:userId/api-keys'],
    ['org.routes.ts', '/org/members/:userId/reset-password'],
    ['service-account.routes.ts', '/auth/service-accounts'],
    ['service-account.routes.ts', '/auth/service-accounts/:id/rotate'],
  ])('%s POST %s has requireWebSession', (file, path) => {
    expect(postPreHandlers(file, path)).toContain('requireWebSession');
  });
});

describe('permission matrix cache', () => {
  const store = new Map<string, string>();
  const gets: string[] = [];
  const dels: string[] = [];
  const fakeRedis = {
    get: async (k: string) => {
      gets.push(k);
      return store.get(k) ?? null;
    },
    set: async (k: string, v: string) => {
      store.set(k, v);
    },
    del: async (keys: readonly string[]) => {
      dels.push(...keys);
    },
  };

  beforeEach(() => {
    store.clear();
    gets.length = 0;
    dels.length = 0;
  });

  it("keys the matrix by the request's effective SuperUser flag", async () => {
    const svc = await import('../src/services/permissions.service.js');
    svc.bindPermissionsCache(fakeRedis as never);
    // A SuperUser's web-session matrix is cached...
    store.set(svc.matrixCacheKey('u1', 'o1', 'su'), JSON.stringify({ 'bam.any': true }));
    const web = await svc.computePermissionMatrix({
      user: { id: 'u1', active_org_id: 'o1', is_superuser: true },
    } as never);
    expect(web).toEqual({ 'bam.any': true });
    // ...and the same account on a device session (SuperUser stripped) looks
    // under a different key, so it never receives that matrix.
    store.set(svc.matrixCacheKey('u1', 'o1', 'std'), JSON.stringify({ 'bam.any': false }));
    const device = await svc.computePermissionMatrix({
      user: { id: 'u1', active_org_id: 'o1', is_superuser: false },
    } as never);
    expect(device).toEqual({ 'bam.any': false });
    expect(gets).toEqual(['perms:matrix:u1:o1:su', 'perms:matrix:u1:o1:std']);
  });

  it('invalidation clears both variants', async () => {
    const svc = await import('../src/services/permissions.service.js');
    svc.bindPermissionsCache(fakeRedis as never);
    await svc.invalidatePermissionsForUser('u1', 'o1');
    expect(dels).toEqual(expect.arrayContaining(['perms:matrix:u1:o1:su', 'perms:matrix:u1:o1:std']));
  });
});
