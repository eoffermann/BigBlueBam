import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// POST /internal/visibility/can-access with entity_type 'org' answers
// whether a user may act in an org at all. bolt-api asks it before it
// delivers any event to an automation or agent runner, including events
// that name no entity, so a service account whose creator is no longer a
// member or above gets nothing.

const SECRET = 's'.repeat(32);

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    INTERNAL_SERVICE_SECRET: 's'.repeat(32),
    LOG_LEVEL: 'silent',
  },
}));

const { askerCanActInOrg, askerIsOrgAdmin, askerPassesOrgReadGate, preflightAccess } = vi.hoisted(() => ({
  askerCanActInOrg: vi.fn(),
  askerIsOrgAdmin: vi.fn(),
  askerPassesOrgReadGate: vi.fn(),
  preflightAccess: vi.fn(),
}));
vi.mock('../src/services/visibility.service.js', () => ({
  askerCanActInOrg,
  askerIsOrgAdmin,
  askerPassesOrgReadGate,
  preflightAccess,
}));
// The real service, for the membership test below, reads through the table
// mock instead of a database.
vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/services/permissions.service.js', () => ({
  loadPermissionContextForUser: vi.fn(),
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

async function buildApp() {
  const app = Fastify();
  const { default: routes } = await import('../src/routes/internal-can-read.routes.js');
  await app.register(routes);
  await app.ready();
  return app;
}

function ask(app: Awaited<ReturnType<typeof buildApp>>, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/internal/visibility/can-access',
    headers: { 'x-internal-secret': SECRET },
    payload: body,
  });
}

beforeEach(() => {
  askerCanActInOrg.mockReset();
  askerIsOrgAdmin.mockReset();
  askerPassesOrgReadGate.mockReset();
  preflightAccess.mockReset();
});

// entity_type 'org.read_gate': bolt-api asks it for events that name no
// entity of their own, with the read gate the app's REST read enforces.
describe("entity_type 'org.read_gate'", () => {
  const gated = (read_gate: unknown, entity_id = ORG) => ({
    asker_user_id: USER,
    entity_type: 'org.read_gate',
    entity_id,
    org_id: ORG,
    ...(read_gate === undefined ? {} : { read_gate }),
  });

  it('checks the named gate in the org', async () => {
    askerPassesOrgReadGate.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const app = await buildApp();
    const body = gated({ permission: 'blast.campaign.get', viewer_floor: true });
    expect((await ask(app, body)).json()).toEqual({ allowed: false, reason: 'role_lacks_read_permission' });
    expect((await ask(app, body)).json()).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    expect(askerPassesOrgReadGate).toHaveBeenCalledWith(USER, ORG, {
      permission: 'blast.campaign.get',
      viewerFloor: true,
    });
    await app.close();
  });

  it('refuses without a gate, with a permission outside the catalog or not a read, or another org', async () => {
    askerPassesOrgReadGate.mockResolvedValue(true);
    const app = await buildApp();
    for (const body of [
      gated(undefined),
      gated({ permission: 'blast.nothing.get', viewer_floor: false }),
      gated({ permission: 'blast.campaign.delete', viewer_floor: false }),
      gated({ permission: 'blast.campaign.get', viewer_floor: true }, OTHER_ORG),
    ]) {
      expect((await ask(app, body)).json().allowed).toBe(false);
    }
    expect(askerPassesOrgReadGate).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuses a non-member a gate with no viewer floor (bearing.period.list)', async () => {
    // The real askerPassesOrgReadGate: with no floor and permissions not
    // enforced, org membership is the only thing that refuses USER.
    const real = await vi.importActual<typeof import('../src/services/visibility.service.js')>(
      '../src/services/visibility.service.js',
    );
    const { resetMockDb, setRows } = await import('./helpers/table-mock-db.js');
    resetMockDb();
    setRows('users', [{ id: USER, org_id: OTHER_ORG, is_superuser: false, kind: 'human', created_by: null }]);
    setRows('organization_memberships', []);
    setRows('account_group_memberships', []);
    askerPassesOrgReadGate.mockImplementation(real.askerPassesOrgReadGate);
    const app = await buildApp();
    const res = await ask(app, gated({ permission: 'bearing.period.list', viewer_floor: false }));
    expect(res.json()).toEqual({ allowed: false, reason: 'role_lacks_read_permission' });
    expect(askerPassesOrgReadGate).toHaveBeenCalledWith(USER, ORG, {
      permission: 'bearing.period.list',
      viewerFloor: false,
    });
    await app.close();
  });
});

describe("entity_type 'org.admin'", () => {
  it('answers whether the asker is an org admin', async () => {
    askerIsOrgAdmin.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const app = await buildApp();
    const body = { asker_user_id: USER, entity_type: 'org.admin', entity_id: ORG, org_id: ORG };
    expect((await ask(app, body)).json().allowed).toBe(false);
    expect((await ask(app, body)).json().allowed).toBe(true);
    expect(askerIsOrgAdmin).toHaveBeenCalledWith(USER, ORG);
    expect(askerCanActInOrg).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("entity_type 'org'", () => {
  it('says no when the user may not act in the org', async () => {
    askerCanActInOrg.mockResolvedValue(false);
    const app = await buildApp();
    const res = await ask(app, { asker_user_id: USER, entity_type: 'org', entity_id: ORG, org_id: ORG });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ allowed: false, reason: 'not_found' });
    expect(askerCanActInOrg).toHaveBeenCalledWith(USER, ORG);
    expect(preflightAccess).not.toHaveBeenCalled();
    await app.close();
  });

  it('says yes when the user may act in the org', async () => {
    askerCanActInOrg.mockResolvedValue(true);
    const app = await buildApp();
    const res = await ask(app, { asker_user_id: USER, entity_type: 'org', entity_id: ORG, org_id: ORG });
    expect(res.json()).toEqual({ allowed: true, reason: 'ok', entity_org_id: ORG });
    await app.close();
  });

  it('says no when the org asked about is not the org in context', async () => {
    askerCanActInOrg.mockResolvedValue(true);
    const app = await buildApp();
    const res = await ask(app, {
      asker_user_id: USER,
      entity_type: 'org',
      entity_id: OTHER_ORG,
      org_id: ORG,
    });
    expect(res.json().allowed).toBe(false);
    expect(askerCanActInOrg).not.toHaveBeenCalled();
    await app.close();
  });

  it('other entity types still go through the preflight', async () => {
    preflightAccess.mockResolvedValue({ allowed: true, reason: 'ok', entity_org_id: ORG });
    const app = await buildApp();
    const res = await ask(app, {
      asker_user_id: USER,
      entity_type: 'bam.project',
      entity_id: '44444444-4444-4444-8444-444444444444',
      org_id: ORG,
    });
    expect(res.json().allowed).toBe(true);
    expect(askerCanActInOrg).not.toHaveBeenCalled();
    await app.close();
  });
});
