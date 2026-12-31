import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// The Bureau summon preflight (POST /internal/can-read) answers the
// question GET /boards/:id answers: the user must be an org viewer or
// higher in every enforcement mode, and (in 'on') the role must hold
// board.board.get, before the board's visibility is considered. A guest is
// refused an organization-visible board here too, in 'warn' as in 'on',
// instead of being summoned to a canvas that answers 403.

const ORG = '31313131-3131-4313-8313-313131313131';
const GUEST = '32323232-3232-4323-8323-323232323232';
const MEMBER = '33333333-3333-4333-8333-333333333331';
const UNGRANTED = '46464646-4646-4464-8464-464646464646';
const AUTHOR = '34343434-3434-4343-8343-343434343434';
const BOARD = '35353535-3535-4353-8353-353535353535';

const h = vi.hoisted(() => ({ queue: [] as unknown[][], asked: [] as string[], mode: 'on' as 'on' | 'warn' }));

function chain() {
  const obj: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy', 'limit']) obj[m] = () => obj;
  obj.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(h.queue.shift() ?? []).then(res, rej);
  return obj;
}

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BBB_API_INTERNAL_URL: 'http://api:4000',
    BBB_PERMISSIONS_ENFORCE: 'on',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
  },
}));
vi.mock('../src/db/index.js', () => ({ db: { select: () => chain() }, connection: { end: vi.fn() } }));
vi.mock('../src/plugins/permissions.js', () => ({
  resolverConfig: () => ({ mode: h.mode, apiInternalUrl: 'http://api:4000', internalSecret: 'x'.repeat(32) }),
}));
vi.mock('@bigbluebam/db-stubs', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isOrgMember: vi.fn(async () => true),
}));

import internalRoutes from '../src/routes/internal.routes.js';

describe.each(['on', 'warn'] as const)('Board summon preflight checks the read permission (BBB_PERMISSIONS_ENFORCE=%s)', (mode) => {
  let app: FastifyInstance;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { user_id: string; permission_id: string };
      h.asked.push(body.permission_id);
      return new Response(JSON.stringify({ data: { decision: body.user_id === GUEST || body.user_id === UNGRANTED ? 'deny' : 'allow' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    app = Fastify({ logger: false });
    await app.register(internalRoutes);
    await app.ready();
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await app.close();
  });
  beforeEach(() => {
    h.asked.length = 0;
    h.mode = mode;
  });

  function load(userId: string, role: string) {
    h.queue = [
      [{ id: userId, org_id: ORG, is_active: true, is_superuser: false }],
      [{ id: BOARD, organization_id: ORG, project_id: null, visibility: 'organization', created_by: AUTHOR }],
      [{ legacy_role: role }],
      [], // no collaborator row
    ];
  }

  const ask = (userId: string) =>
    app.inject({
      method: 'POST',
      url: '/internal/can-read',
      headers: { 'x-internal-service-secret': 's'.repeat(32) },
      payload: { user_id: userId, org_id: ORG, target_url: `/board/${BOARD}` },
    });

  it('a guest is refused an organization-visible board', async () => {
    load(GUEST, 'guest');
    const res = await ask(GUEST);
    expect(res.json()).toMatchObject({ allowed: false, reason: 'permission_denied' });
    expect(h.asked).toEqual([]);
  });

  it('a member is allowed the same board', async () => {
    load(MEMBER, 'member');
    const res = await ask(MEMBER);
    expect(res.json()).toMatchObject({ allowed: true });
    expect(h.asked).toEqual(['board.board.get']);
  });
  it("a viewer whose role lacks board.board.get is refused in 'on' and allowed in 'warn'", async () => {
    load(UNGRANTED, 'viewer');
    const res = await ask(UNGRANTED);
    expect(res.json()).toMatchObject(mode === 'on' ? { allowed: false, reason: 'permission_denied' } : { allowed: true });
    expect(h.asked).toEqual(['board.board.get']);
  });
});
