import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Rule checked here at the point of use: a helpdesk_settings row's default
// project is a project of the row's own org. Ticket creation only files a
// ticket (and its Bam task) into the stored default project when it is.

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://test:test@localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
  },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./support/drizzle-chain-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

const CUSTOMER = {
  id: 'cb000000-0000-4000-8000-00000000000b',
  email: 'customer@org-b.example',
  display_name: 'Customer B',
  email_verified: true,
  is_active: true,
  // A customer of org B's portal (the org the tests file into).
  org_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};

vi.mock('../src/plugins/auth.js', () => ({
  requireHelpdeskAuth: vi.fn(async (request: { helpdeskUser: unknown }) => {
    request.helpdeskUser = CUSTOMER;
  }),
}));

const { createTaskFromTicket } = vi.hoisted(() => ({
  createTaskFromTicket: vi.fn(async () => ({ id: 'task-1' })),
}));
vi.mock('../src/lib/bbb-client.js', () => ({ bbbClient: { createTaskFromTicket } }));
vi.mock('../src/lib/broadcast.js', () => ({
  broadcastTaskCreated: vi.fn(async () => {}),
  broadcastTicketStatusChanged: vi.fn(async () => {}),
}));
vi.mock('../src/lib/task-sync.js', () => ({
  mirrorTicketMessageToTask: vi.fn(async () => {}),
  mirrorTicketClosedToTask: vi.fn(async () => {}),
}));
vi.mock('../src/lib/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => {}) }));
vi.mock('../src/lib/ticket-activity.js', () => ({ logTicketActivity: vi.fn(async () => {}) }));
vi.mock('../src/services/realtime.js', () => ({
  broadcastTicketMessage: vi.fn(async () => {}),
  broadcastTicketStatusChanged: vi.fn(async () => {}),
  broadcastTicketUpdated: vi.fn(async () => {}),
}));

import { reset, state, type DbCall } from './support/drizzle-chain-mock.js';
import resolveTenantPlugin from '../src/middleware/resolve-tenant.js';
import ticketRoutes from '../src/routes/ticket.routes.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORGS = [
  { id: ORG_A, slug: 'org-a', name: 'Org A' },
  { id: ORG_B, slug: 'org-b', name: 'Org B' },
];
const PROJECT_A = 'ad000000-0000-4000-8000-00000000000a';
const PROJECT_B = 'bd000000-0000-4000-8000-00000000000b';
// An archived project of org B: never a target for new tickets.
const PROJECT_B_ARCHIVED = 'be000000-0000-4000-8000-00000000000e';
const PROJECTS = [
  { id: PROJECT_A, org_id: ORG_A, is_archived: false },
  { id: PROJECT_B, org_id: ORG_B, is_archived: false },
  { id: PROJECT_B_ARCHIVED, org_id: ORG_B, is_archived: true },
];

let settingsB: Record<string, unknown>;

function resolver(call: DbCall): unknown {
  const text = call.whereText ?? '';
  if (call.op === 'select' && call.table === 'organizations') {
    const org = ORGS.find((o) => text.includes(`"${o.slug}"`));
    return org ? [org] : [];
  }
  if (call.op === 'select' && call.table === 'helpdesk_settings') {
    return text.includes(ORG_B) ? [settingsB] : [];
  }
  if (call.op === 'select' && call.table === 'projects') {
    const namesProject = PROJECTS.some((p) => text.includes(p.id));
    const namesOrg = ORGS.some((o) => text.includes(o.id));
    const openOnly = text.includes('is_archived');
    return PROJECTS.filter(
      (p) =>
        (!namesProject || text.includes(p.id)) &&
        (!namesOrg || text.includes(p.org_id)) &&
        (!openOnly || !p.is_archived),
    ).map((p) => ({ id: p.id, org_id: p.org_id }));
  }
  if (call.op === 'insert' && call.table === 'tickets') {
    return [
      {
        id: 'ticket-1',
        ticket_number: 1,
        status: 'open',
        task_id: null,
        created_at: new Date(),
        updated_at: new Date(),
        ...(call.values as object),
      },
    ];
  }
  return [];
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(resolveTenantPlugin);
  await app.register(ticketRoutes);
  await app.ready();
  return app;
}

function createTicket() {
  return app.inject({
    method: 'POST',
    url: '/helpdesk/tickets',
    headers: { 'x-org-slug': 'org-b' },
    payload: { subject: 'Printer jam', description: 'The printer is jammed again.' },
  });
}

function ticketInsert(): DbCall | undefined {
  return state.calls.find((c) => c.op === 'insert' && c.table === 'tickets');
}

let app: FastifyInstance;

beforeEach(async () => {
  createTaskFromTicket.mockClear();
  settingsB = {
    id: 'hs-b',
    org_id: ORG_B,
    default_project_id: PROJECT_B,
    default_phase_id: null,
  };
  reset(resolver);
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
});

describe('ticket creation uses the default project of the settings org', () => {
  it('files the ticket and its task into the stored default project of the same org', async () => {
    const res = await createTicket();
    expect(res.statusCode).toBe(201);
    expect((ticketInsert()?.values as { project_id: string }).project_id).toBe(PROJECT_B);
    expect(createTaskFromTicket).toHaveBeenCalledTimes(1);
    expect(createTaskFromTicket.mock.calls[0]![0]).toMatchObject({ project_id: PROJECT_B });
  });

  it('treats a stored default project of another org as unset and uses a project of its own org', async () => {
    settingsB = { ...settingsB, default_project_id: PROJECT_A };
    const res = await createTicket();
    expect(res.statusCode).toBe(201);
    expect((ticketInsert()?.values as { project_id: string }).project_id).toBe(PROJECT_B);
    for (const call of createTaskFromTicket.mock.calls) {
      expect((call as unknown[])[0]).not.toMatchObject({ project_id: PROJECT_A });
    }
    expect(createTaskFromTicket.mock.calls[0]![0]).toMatchObject({ project_id: PROJECT_B });
    // The settings row is re-pointed at a project of its own org.
    const fix = state.calls.find((c) => c.op === 'update' && c.table === 'helpdesk_settings');
    expect(fix?.set).toMatchObject({ default_project_id: PROJECT_B });
  });

  it('skips an archived stored default project and files into the oldest open project', async () => {
    settingsB = { ...settingsB, default_project_id: PROJECT_B_ARCHIVED };
    const res = await createTicket();
    expect(res.statusCode).toBe(201);
    expect((ticketInsert()?.values as { project_id: string }).project_id).toBe(PROJECT_B);
    expect(createTaskFromTicket).toHaveBeenCalledTimes(1);
    expect(createTaskFromTicket.mock.calls[0]![0]).toMatchObject({ project_id: PROJECT_B });
    // The admin's choice is kept, so unarchiving the project restores it.
    const repoint = state.calls.find((c) => c.op === 'update' && c.table === 'helpdesk_settings');
    expect(repoint).toBeUndefined();
  });
});
