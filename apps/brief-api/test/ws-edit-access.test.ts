// The Brief WebSocket edit flag (checkDocumentAccessForWs -> client.canEdit)
// follows the same rule as the REST edit guard requireDocumentEditAccess:
// SuperUser, org admin/owner, the creator, or a collaborator with 'edit'.
// Visibility ('organization' / 'project') grants read only, so viewers,
// guests and plain members without an edit grant join read-only.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000b2';
const DOC_ID = '77777777-7777-4777-8777-777777777777';
const CREATOR = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '88888888-8888-4888-8888-888888888888';

const h = vi.hoisted(() => ({ limitQueue: [] as unknown[][] }));

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 'x'.repeat(32),
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));

vi.mock('../src/db/index.js', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'innerJoin', 'where', 'orderBy']) {
    chain[m] = () => chain;
  }
  chain.limit = async () => h.limitQueue.shift() ?? [];
  return { db: chain, connection: { end: async () => {} } };
});

import { checkDocumentAccessForWs } from '../src/ws/auth.js';

function doc(visibility: string, extra: Record<string, unknown> = {}) {
  return {
    id: DOC_ID,
    org_id: ORG,
    project_id: visibility === 'project' ? PROJECT : null,
    visibility,
    created_by: CREATOR,
    archived_at: null,
    ...extra,
  };
}

beforeEach(() => {
  h.limitQueue.length = 0;
});

describe('Brief WS canEdit matches the REST edit rule', () => {
  it('a viewer on an organization-visible document joins read-only', async () => {
    h.limitQueue.push([doc('organization')], []);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'viewer', false);
    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(false);
  });

  it('a guest on an organization-visible document joins read-only', async () => {
    h.limitQueue.push([doc('organization')], []);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'guest', false);
    expect(access.canEdit).toBe(false);
  });

  it('a member with no edit grant on an organization document joins read-only', async () => {
    h.limitQueue.push([doc('organization')], []);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'member', false);
    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(false);
  });

  it('a project member with no collaborator row is read-only on a project document', async () => {
    h.limitQueue.push([doc('project')], [], [{ id: 'membership-1' }]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'member', false);
    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(false);
  });

  it('a view collaborator on an organization document is read-only', async () => {
    h.limitQueue.push([doc('organization')], [{ permission: 'view' }]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'member', false);
    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(false);
  });

  it('a user outside the org is refused', async () => {
    h.limitQueue.push([doc('organization')]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, OTHER_ORG, 'owner', false);
    expect(access.hasAccess).toBe(false);
    expect(access.canEdit).toBe(false);
  });

  // Allowed paths: the roles REST lets edit keep editing over the socket.
  it('an edit collaborator can edit', async () => {
    h.limitQueue.push([doc('private')], [{ permission: 'edit' }]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'member', false);
    expect(access.hasAccess).toBe(true);
    expect(access.canEdit).toBe(true);
  });

  it('the creator can edit', async () => {
    h.limitQueue.push([doc('private')]);
    const access = await checkDocumentAccessForWs(DOC_ID, CREATOR, ORG, 'member', false);
    expect(access.canEdit).toBe(true);
  });

  it('an org admin can edit', async () => {
    h.limitQueue.push([doc('organization')]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'admin', false);
    expect(access.canEdit).toBe(true);
  });

  it('a SuperUser can edit', async () => {
    h.limitQueue.push([doc('private')]);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, OTHER_ORG, 'member', true);
    expect(access.canEdit).toBe(true);
  });

  it('a private document with no grant is refused', async () => {
    h.limitQueue.push([doc('private')], []);
    const access = await checkDocumentAccessForWs(DOC_ID, USER, ORG, 'member', false);
    expect(access.hasAccess).toBe(false);
  });
});
