import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// POST /v1/visibility/can_access: naming another user as asker only
// narrows. A caller other than the asker gets allowed only when both it
// and the asker can see the entity, and an entity the caller cannot see is
// not_found whatever the asker could see. The real-database version of
// these cases is visibility-route-asker-narrows.db.test.ts.

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const MEMBER = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const AGENT = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const OWNER_ONLY = 'e0000000-0000-4000-8000-000000000001';
const AGENT_ONLY = 'e0000000-0000-4000-8000-000000000002';
const MEMBER_ONLY = 'e0000000-0000-4000-8000-000000000003';
const SHARED = 'e0000000-0000-4000-8000-000000000004';

// Who can see which project.
const SEES: Record<string, string[]> = {
  [OWNER]: [OWNER_ONLY, AGENT_ONLY, MEMBER_ONLY, SHARED],
  [MEMBER]: [MEMBER_ONLY, SHARED],
  [AGENT]: [AGENT_ONLY, SHARED],
};

const { preflight, logActivity } = vi.hoisted(() => ({ preflight: vi.fn(), logActivity: vi.fn() }));

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: 'p-1' }] }) }) }) },
  connection: { end: vi.fn() },
}));
vi.mock('../src/services/activity.service.js', () => ({ logActivity }));
vi.mock('../src/services/visibility.service.js', () => ({
  preflightAccess: preflight,
  SUPPORTED_ENTITY_TYPES: ['bam.project'],
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async () => {},
  requireScope: () => async () => {},
}));
vi.mock('../src/middleware/dual-read.js', () => ({ shadowOnly: () => async () => {} }));

import visibilityRoutes from '../src/routes/visibility.routes.js';

let callerId = MEMBER;
let app: FastifyInstance;

beforeEach(async () => {
  preflight.mockReset();
  logActivity.mockReset();
  preflight.mockImplementation(async (asker: string, entityType: string, entityId: string) => {
    if (entityType !== 'bam.project') return { allowed: false, reason: 'unsupported_entity_type' };
    return SEES[asker]?.includes(entityId)
      ? { allowed: true, reason: 'ok', entity_org_id: ORG }
      : { allowed: false, reason: 'not_project_member', entity_org_id: ORG };
  });
  app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: unknown }).user = { id: callerId, active_org_id: ORG };
  });
  await app.register(visibilityRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

async function ask(caller: string, asker: string, entityId: string, entityType = 'bam.project') {
  callerId = caller;
  const res = await app.inject({
    method: 'POST',
    url: '/v1/visibility/can_access',
    payload: { asker_user_id: asker, entity_type: entityType, entity_id: entityId },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data as Record<string, unknown>;
}

describe('POST /v1/visibility/can_access with another user as asker', () => {
  it('denies a member asking about an owner-only project with asker=owner, as not_found', async () => {
    const data = await ask(MEMBER, OWNER, OWNER_ONLY);
    expect(data).toEqual({ allowed: false, reason: 'not_found' });
  });

  it('answers the asker own call as before', async () => {
    expect(await ask(OWNER, OWNER, OWNER_ONLY)).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    expect(await ask(MEMBER, MEMBER, OWNER_ONLY)).toEqual({
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: ORG,
    });
    expect(preflight).toHaveBeenCalledTimes(2);
  });

  it('gives an agent acting for a member the intersection of both views', async () => {
    expect(await ask(AGENT, MEMBER, SHARED)).toMatchObject({ allowed: true, reason: 'ok' });
    // The agent sees it, the member does not: the member's reason.
    expect(await ask(AGENT, MEMBER, AGENT_ONLY)).toEqual({
      allowed: false,
      reason: 'not_project_member',
      entity_org_id: ORG,
    });
    // The member sees it, the agent does not: not_found.
    expect(await ask(AGENT, MEMBER, MEMBER_ONLY)).toEqual({ allowed: false, reason: 'not_found' });
  });

  it('keeps the unsupported type hint when the caller asks for someone else', async () => {
    const data = await ask(MEMBER, OWNER, OWNER_ONLY, 'nope.nope');
    expect(data).toMatchObject({ allowed: false, reason: 'unsupported_entity_type' });
    expect(data.supported_entity_types).toEqual(['bam.project']);
  });

  it('still audits a denial made on behalf of another user', async () => {
    await ask(MEMBER, OWNER, OWNER_ONLY);
    expect(logActivity).toHaveBeenCalledTimes(1);
    expect(logActivity.mock.calls[0]![2]).toBe('visibility.preflight_denied');
    expect(logActivity.mock.calls[0]![4]).toMatchObject({ asker_user_id: OWNER, reason: 'not_found' });
  });
});
