import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock the database module
// ---------------------------------------------------------------------------

const mockSelect = vi.fn();
const mockInsert = vi.fn();
const mockDelete = vi.fn();
const mockExecute = vi.fn();

vi.mock('../src/db/index.js', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    delete: mockDelete,
    execute: mockExecute,
  },
  connection: { end: vi.fn() },
}));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    PORT: 4013,
    HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'info',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    BBB_API_INTERNAL_URL: 'http://api:4000',
    COOKIE_SECURE: false,
    PUBLIC_FORM_RATE_LIMIT: 10,
    PUBLIC_FORM_RATE_WINDOW_MS: 3600000,
  },
}));

function chainable(result: unknown[]) {
  const obj: any = {};
  obj.then = (resolve: Function, reject?: Function) =>
    Promise.resolve(result).then(resolve as any, reject as any);
  obj.limit = vi.fn().mockResolvedValue(result);
  obj.returning = vi.fn().mockResolvedValue(result);
  obj.from = vi.fn().mockReturnValue(obj);
  obj.where = vi.fn().mockReturnValue(obj);
  obj.orderBy = vi.fn().mockReturnValue(obj);
  obj.set = vi.fn().mockReturnValue(obj);
  obj.values = vi.fn().mockReturnValue(obj);
  obj.groupBy = vi.fn().mockReturnValue(obj);
  obj.innerJoin = vi.fn().mockReturnValue(obj);
  return obj;
}

const FORM_ID = '00000000-0000-0000-0000-000000000700';
const ORG_ID = '00000000-0000-0000-0000-000000000001';
const SUB_ID = '00000000-0000-0000-0000-000000000900';

describe('Submission Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getSubmission', () => {
    it('returns a submission', async () => {
      const sub = {
        id: SUB_ID,
        form_id: FORM_ID,
        response_data: { name: 'Alice', rating: 5 },
        submitted_at: new Date().toISOString(),
      };
      mockSelect.mockReturnValue(chainable([sub]));

      const { getSubmission } = await import('../src/services/submission.service.js');
      const result = await getSubmission(SUB_ID, ORG_ID);

      expect(result.id).toBe(SUB_ID);
      expect((result.response_data as Record<string, unknown>).name).toBe('Alice');
    });

    it('throws not found for missing submission', async () => {
      mockSelect.mockReturnValue(chainable([]));

      const { getSubmission } = await import('../src/services/submission.service.js');
      await expect(getSubmission('nonexistent', ORG_ID)).rejects.toThrow('Submission not found');
    });
  });

  describe('createSubmission', () => {
    it('creates a submission', async () => {
      const form = {
        id: FORM_ID,
        organization_id: ORG_ID,
        name: 'Customer Feedback',
        slug: 'customer-feedback',
        one_per_email: false,
        max_responses: null,
      };
      const newSub = {
        id: SUB_ID,
        form_id: FORM_ID,
        organization_id: ORG_ID,
        response_data: { name: 'Bob' },
        submitted_at: new Date().toISOString(),
      };

      // createSubmission makes two db.select() calls:
      //   1. Load the form to confirm it exists
      //   2. Load the field definitions for validation
      let callCount = 0;
      mockSelect.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return chainable([form]);
        return chainable([]);
      });

      const insertChain = chainable([newSub]);
      mockInsert.mockReturnValue({ values: vi.fn().mockReturnValue(insertChain) });

      const { createSubmission } = await import('../src/services/submission.service.js');
      const result = await createSubmission(FORM_ID, ORG_ID, {
        response_data: { name: 'Bob' },
      });

      expect(result.id).toBe(SUB_ID);
      expect(mockInsert).toHaveBeenCalled();
    });

    it("records attachments uploaded to the form and refuses any other key", async () => {
      const form = { id: FORM_ID, organization_id: ORG_ID, one_per_email: false, max_responses: null };
      const newSub = { id: SUB_ID, form_id: FORM_ID, organization_id: ORG_ID };
      mockSelect.mockImplementation(() => chainable([form]));
      mockInsert.mockReset();
      mockInsert.mockReturnValue({ values: vi.fn().mockReturnValue(chainable([newSub])) });
      // The form row doubles as the (empty) field list in this mock.
      mockSelect.mockImplementationOnce(() => chainable([form])).mockImplementation(() => chainable([]));

      const { createSubmission } = await import('../src/services/submission.service.js');
      const ok = await createSubmission(FORM_ID, ORG_ID, {
        response_data: {},
        attachments: [{ filename: 'a.pdf', storage_key: `blank/${ORG_ID}/${FORM_ID}/1-a.pdf` }],
      });
      expect(ok.id).toBe(SUB_ID);

      mockInsert.mockClear();
      mockSelect.mockImplementationOnce(() => chainable([form])).mockImplementation(() => chainable([]));
      await expect(
        createSubmission(FORM_ID, ORG_ID, {
          response_data: {},
          attachments: [{ filename: 'a.dump', storage_key: 'backups/platform/x.dump' }],
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  describe('deleteSubmission', () => {
    const FORM_OWNER = '00000000-0000-0000-0000-000000000010';
    const OTHER_USER = '00000000-0000-0000-0000-000000000011';

    beforeEach(() => {
      mockSelect.mockReset();
      mockDelete.mockReset();
    });

    it('lets the form creator delete a submission', async () => {
      mockSelect.mockReturnValue(chainable([{ form_created_by: FORM_OWNER }]));
      mockDelete.mockReturnValue(chainable([{ id: SUB_ID }]));

      const { deleteSubmission } = await import('../src/services/submission.service.js');
      const result = await deleteSubmission(SUB_ID, ORG_ID, { id: FORM_OWNER, canDeleteAny: false });

      expect(result.id).toBe(SUB_ID);
    });

    it('lets an org admin delete a submission on anyone\'s form', async () => {
      mockSelect.mockReturnValue(chainable([{ form_created_by: FORM_OWNER }]));
      mockDelete.mockReturnValue(chainable([{ id: SUB_ID }]));

      const { deleteSubmission } = await import('../src/services/submission.service.js');
      const result = await deleteSubmission(SUB_ID, ORG_ID, { id: OTHER_USER, canDeleteAny: true });

      expect(result.id).toBe(SUB_ID);
    });

    it('refuses another member deleting a submission on someone else\'s form', async () => {
      mockSelect.mockReturnValue(chainable([{ form_created_by: FORM_OWNER }]));

      const { deleteSubmission } = await import('../src/services/submission.service.js');
      await expect(
        deleteSubmission(SUB_ID, ORG_ID, { id: OTHER_USER, canDeleteAny: false }),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(mockDelete).not.toHaveBeenCalled();
    });
  });
});
