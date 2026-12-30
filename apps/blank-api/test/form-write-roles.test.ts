import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// Viewers and guests are read-only in Blank: they cannot create, edit,
// publish, close, duplicate or delete forms, or change their fields.
// Deleting a form also deletes every submission it has, so it follows the
// same rule as deleting one submission: the form's creator, or an org admin
// or owner.

const ORG = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';
const CALLER = 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2';
const FORM = 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3';
const FIELD = 'e4e4e4e4-e4e4-4e4e-8e4e-e4e4e4e4e4e4';
const OTHER = 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5';

const { formSvc, fieldSvc, mockSelect, mockDelete } = vi.hoisted(() => {
  const form = { id: 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3', name: 'F', slug: 'f', form_type: 'public' };
  return {
    formSvc: {
      createForm: vi.fn(async () => form),
      updateForm: vi.fn(async () => form),
      deleteForm: vi.fn(async () => ({ id: form.id })),
      publishForm: vi.fn(async () => form),
      closeForm: vi.fn(async () => form),
      duplicateForm: vi.fn(async () => form),
    },
    fieldSvc: {
      addField: vi.fn(async () => ({ id: 'f' })),
      updateField: vi.fn(async () => ({ id: 'f' })),
      deleteField: vi.fn(async () => undefined),
      reorderFields: vi.fn(async () => []),
    },
    mockSelect: vi.fn(),
    mockDelete: vi.fn(),
  };
});

vi.mock('../src/env.js', () => ({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } }));
vi.mock('../src/db/index.js', () => ({
  db: { select: mockSelect, delete: mockDelete },
  connection: { end: vi.fn() },
}));
vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn() }));
vi.mock('../src/lib/bolt-enrich.js', () => ({
  enrichForm: vi.fn(async () => null),
  loadActor: vi.fn(async () => null),
  loadOrg: vi.fn(async () => null),
}));

describe('Blank form and field writes check the org role', () => {
  let app: FastifyInstance;
  let currentRole = 'viewer';

  beforeAll(async () => {
    vi.doMock('../src/services/form.service.js', () => formSvc);
    vi.doMock('../src/services/field.service.js', () => fieldSvc);
    const formRoutes = (await import('../src/routes/forms.routes.js')).default;
    const fieldRoutes = (await import('../src/routes/fields.routes.js')).default;
    app = Fastify({ logger: false });
    app.decorate('requireCan', () => async () => {});
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (req) => {
      (req as any).user = {
        id: CALLER,
        org_id: ORG,
        active_org_id: ORG,
        role: currentRole,
        is_superuser: false,
        api_key_scope: null,
      };
    });
    await app.register(formRoutes);
    await app.register(fieldRoutes);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    vi.doUnmock('../src/services/form.service.js');
    vi.doUnmock('../src/services/field.service.js');
  });
  beforeEach(() => vi.clearAllMocks());

  const steps: Array<{
    method: 'POST' | 'PATCH' | 'DELETE';
    url: string;
    body?: Record<string, unknown>;
    fn: ReturnType<typeof vi.fn>;
  }> = [
    { method: 'POST', url: '/forms', body: { name: 'Intake', slug: 'intake' }, fn: formSvc.createForm },
    { method: 'PATCH', url: `/forms/${FORM}`, body: { name: 'Renamed' }, fn: formSvc.updateForm },
    { method: 'DELETE', url: `/forms/${FORM}`, fn: formSvc.deleteForm },
    { method: 'POST', url: `/forms/${FORM}/publish`, fn: formSvc.publishForm },
    { method: 'POST', url: `/forms/${FORM}/close`, fn: formSvc.closeForm },
    { method: 'POST', url: `/forms/${FORM}/duplicate`, fn: formSvc.duplicateForm },
    {
      method: 'POST',
      url: `/forms/${FORM}/fields`,
      body: { field_key: 'email', label: 'Email', field_type: 'email' },
      fn: fieldSvc.addField,
    },
    { method: 'PATCH', url: `/fields/${FIELD}`, body: { label: 'E-mail' }, fn: fieldSvc.updateField },
    { method: 'DELETE', url: `/fields/${FIELD}`, fn: fieldSvc.deleteField },
    {
      method: 'POST',
      url: `/forms/${FORM}/fields/reorder`,
      body: { fields: [{ id: FIELD, sort_order: 1 }] },
      fn: fieldSvc.reorderFields,
    },
  ];

  for (const step of steps) {
    const label = `${step.method} ${step.url.replace(FORM, ':id').replace(FIELD, ':id')}`;
    for (const role of ['viewer', 'guest']) {
      it(`${label} by an org ${role} is refused`, async () => {
        currentRole = role;
        const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
        expect(res.statusCode).toBe(403);
        expect(step.fn).not.toHaveBeenCalled();
      });
    }
    it(`${label} by an org member goes through`, async () => {
      currentRole = 'member';
      const res = await app.inject({ method: step.method, url: step.url, ...(step.body ? { payload: step.body } : {}) });
      expect(res.statusCode).toBeLessThan(300);
      expect(step.fn).toHaveBeenCalledTimes(1);
    });
  }

  it('DELETE /forms/:id passes a member to the service as limited to their own forms', async () => {
    currentRole = 'member';
    await app.inject({ method: 'DELETE', url: `/forms/${FORM}` });
    expect(formSvc.deleteForm).toHaveBeenCalledWith(FORM, ORG, { id: CALLER, canDeleteAny: false });
  });

  it('DELETE /forms/:id passes an org admin to the service as able to delete any', async () => {
    currentRole = 'admin';
    await app.inject({ method: 'DELETE', url: `/forms/${FORM}` });
    expect(formSvc.deleteForm).toHaveBeenCalledWith(FORM, ORG, { id: CALLER, canDeleteAny: true });
  });
});

describe('deleteForm', () => {
  function selectChain(rows: unknown[]) {
    const obj: any = {};
    for (const m of ['from', 'where']) obj[m] = vi.fn(() => obj);
    obj.limit = vi.fn(async () => rows);
    return obj;
  }
  function deleteChain(rows: unknown[]) {
    const obj: any = {};
    obj.where = vi.fn(() => obj);
    obj.returning = vi.fn(async () => rows);
    return obj;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDelete.mockImplementation(() => deleteChain([{ id: FORM }]));
  });

  it('refuses a member who did not create the form, and deletes nothing', async () => {
    mockSelect.mockImplementation(() => selectChain([{ created_by: OTHER }]));
    const { deleteForm } = await vi.importActual<typeof import('../src/services/form.service.js')>(
      '../src/services/form.service.js',
    );
    await expect(deleteForm(FORM, ORG, { id: CALLER, canDeleteAny: false })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("lets the form's creator delete it", async () => {
    mockSelect.mockImplementation(() => selectChain([{ created_by: CALLER }]));
    const { deleteForm } = await vi.importActual<typeof import('../src/services/form.service.js')>(
      '../src/services/form.service.js',
    );
    await expect(deleteForm(FORM, ORG, { id: CALLER, canDeleteAny: false })).resolves.toEqual({ id: FORM });
  });

  it('lets an org admin delete any form', async () => {
    mockSelect.mockImplementation(() => selectChain([{ created_by: OTHER }]));
    const { deleteForm } = await vi.importActual<typeof import('../src/services/form.service.js')>(
      '../src/services/form.service.js',
    );
    await expect(deleteForm(FORM, ORG, { id: CALLER, canDeleteAny: true })).resolves.toEqual({ id: FORM });
  });

  it('answers not found for a form outside the org', async () => {
    mockSelect.mockImplementation(() => selectChain([]));
    const { deleteForm } = await vi.importActual<typeof import('../src/services/form.service.js')>(
      '../src/services/form.service.js',
    );
    await expect(deleteForm(FORM, ORG, { id: CALLER, canDeleteAny: true })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
