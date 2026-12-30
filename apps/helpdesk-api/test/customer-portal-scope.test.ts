import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

// Rule (lib/customer-portal.ts): a helpdesk customer acts only in the portal
// org they registered with (helpdesk_users.org_id). Tickets, and the Bam
// tasks made from them, go only into that org, only when it has Helpdesk
// enabled, and only into one of its open (not archived) projects. A request
// naming another org's portal (X-Org-Slug) is refused before anything is
// written.

vi.hoisted(() => {
  process.env.REQUIRE_EMAIL_VERIFICATION = 'true';
});

vi.mock('../src/env.js', () => ({
  env: {
    PORT: 4001,
    DATABASE_URL: 'postgres://test:test@localhost/test',
    REDIS_URL: 'redis://localhost:6379',
    SESSION_SECRET: 'a'.repeat(32),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SESSION_TTL_SECONDS: 604800,
    INTERNAL_HELPDESK_SECRET: 's'.repeat(40),
  },
}));

vi.mock('../src/db/index.js', async () => {
  const m = await import('./support/drizzle-chain-mock.js');
  return { db: m.db, connection: { end: vi.fn() } };
});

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
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // Helpdesk never enabled
const ORGS = [
  { id: ORG_A, slug: 'org-a', name: 'Org A' },
  { id: ORG_B, slug: 'org-b', name: 'Org B' },
  { id: ORG_C, slug: 'org-c', name: 'Org C' },
];
const PROJECTS = [
  { id: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', slug: 'support', org_id: ORG_A, is_archived: false },
  { id: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2', slug: 'old-launch', org_id: ORG_A, is_archived: true },
  { id: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', slug: 'private-project', org_id: ORG_B, is_archived: false },
  { id: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1', slug: 'internal', org_id: ORG_C, is_archived: false },
];
const SETTINGS: Record<string, Record<string, unknown>> = {
  [ORG_A]: { id: 'hs-a', org_id: ORG_A, require_email_verification: false, default_project_id: null, default_phase_id: null },
  [ORG_B]: { id: 'hs-b', org_id: ORG_B, require_email_verification: true, default_project_id: null, default_phase_id: null },
};

interface Customer {
  id: string;
  email: string;
  display_name: string;
  email_verified: boolean;
  is_active: boolean;
  org_id?: string | null;
}
let customer: Customer;

function resolver(call: DbCall): unknown {
  const text = call.whereText ?? '';
  if (call.op === 'select' && call.table === 'organizations') {
    const org = ORGS.find((o) => text.includes(`"${o.slug}"`));
    return org ? [org] : [];
  }
  if (call.op === 'select' && call.table === 'helpdesk_settings') {
    const orgId = Object.keys(SETTINGS).find((id) => text.includes(id));
    return orgId ? [SETTINGS[orgId]] : [];
  }
  if (call.op === 'select' && call.table === 'projects') {
    const openOnly = text.includes('is_archived');
    return PROJECTS.filter(
      (p) =>
        (text.includes(`"${p.slug}"`) || text.includes(p.id) || !PROJECTS.some((q) => text.includes(`"${q.slug}"`) || text.includes(q.id))) &&
        text.includes(p.org_id) &&
        (!openOnly || !p.is_archived),
    ).map((p) => ({ id: p.id, name: p.slug, slug: p.slug, org_id: p.org_id }));
  }
  if (call.op === 'select' && call.table === 'tickets') return [];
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
  app.decorateRequest('helpdeskUser', null);
  app.decorateRequest('helpdeskSessionId', null);
  app.addHook('preHandler', async (request) => {
    (request as any).helpdeskUser = customer;
    (request as any).helpdeskSessionId = 'session-1';
  });
  await app.register(ticketRoutes);
  await app.ready();
  return app;
}

function createTicket(headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: '/helpdesk/tickets',
    headers,
    payload: { subject: 'Invoice question', description: 'Where is my invoice?' },
  });
}

function ticketInsert(): DbCall | undefined {
  return state.calls.find((c) => c.op === 'insert' && c.table === 'tickets');
}

let app: FastifyInstance;

beforeEach(async () => {
  createTaskFromTicket.mockClear();
  customer = {
    id: 'c0000000-0000-4000-8000-00000000000a',
    email: 'customer@org-a.example',
    display_name: 'Customer A',
    email_verified: true,
    is_active: true,
    org_id: ORG_A,
  };
  reset(resolver);
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
});

describe('customer tickets stay in the customer portal org', () => {
  it('refuses a ticket aimed at another org and project, writing no ticket and no Bam task', async () => {
    const res = await createTicket({ 'x-org-slug': 'org-b', 'x-project-slug': 'private-project' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('WRONG_HELPDESK_PORTAL');
    expect(ticketInsert()).toBeUndefined();
    expect(createTaskFromTicket).not.toHaveBeenCalled();
  });

  it('refuses a customer with no portal org (unverified too), writing nothing', async () => {
    customer = { ...customer, org_id: undefined, email_verified: false };
    const res = await createTicket({ 'x-org-slug': 'org-b', 'x-project-slug': 'private-project' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('CUSTOMER_ORG_REQUIRED');
    expect(ticketInsert()).toBeUndefined();
    expect(createTaskFromTicket).not.toHaveBeenCalled();
  });

  it('refuses a customer with a null org even without a portal header', async () => {
    customer = { ...customer, org_id: null };
    const res = await createTicket();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('CUSTOMER_ORG_REQUIRED');
    expect(ticketInsert()).toBeUndefined();
  });

  it('files a ticket and task into an open project of the customer own portal', async () => {
    const res = await createTicket({ 'x-org-slug': 'org-a', 'x-project-slug': 'support' });
    expect(res.statusCode).toBe(201);
    expect((ticketInsert()?.values as { project_id: string }).project_id).toBe(PROJECTS[0]!.id);
    expect(createTaskFromTicket.mock.calls[0]![0]).toMatchObject({ project_id: PROJECTS[0]!.id });
  });

  it('uses the customer own org when no portal header is sent', async () => {
    const res = await createTicket();
    expect(res.statusCode).toBe(201);
    const projectId = (ticketInsert()?.values as { project_id: string }).project_id;
    expect(PROJECTS.find((p) => p.id === projectId)?.org_id).toBe(ORG_A);
    // Never the oldest project of some other org.
    const projectReads = state.calls.filter((c) => c.op === 'select' && c.table === 'projects');
    for (const c of projectReads) {
      expect(c.whereText).not.toContain(ORG_B);
      expect(c.whereText).not.toContain(ORG_C);
    }
  });

  it('does not resolve an archived project slug of the customer own portal', async () => {
    const res = await createTicket({ 'x-org-slug': 'org-a', 'x-project-slug': 'old-launch' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('UNKNOWN_PROJECT_SLUG');
    expect(ticketInsert()).toBeUndefined();
  });

  it('refuses a ticket when the customer org never enabled Helpdesk', async () => {
    customer = { ...customer, org_id: ORG_C };
    const res = await createTicket({ 'x-org-slug': 'org-c' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('HELPDESK_NOT_CONFIGURED');
    expect(ticketInsert()).toBeUndefined();
    expect(createTaskFromTicket).not.toHaveBeenCalled();
  });

  it('requires a verified email when the portal requires verification', async () => {
    customer = { ...customer, org_id: ORG_B, email_verified: false };
    const res = await createTicket({ 'x-org-slug': 'org-b' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(ticketInsert()).toBeUndefined();
  });

  it('lets a verified customer of that portal file a ticket', async () => {
    customer = { ...customer, org_id: ORG_B, email_verified: true };
    const res = await createTicket({ 'x-org-slug': 'org-b', 'x-project-slug': 'private-project' });
    expect(res.statusCode).toBe(201);
    expect((ticketInsert()?.values as { project_id: string }).project_id).toBe(PROJECTS[2]!.id);
  });

  it('refuses other customer routes on another org portal', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/tickets',
      headers: { 'x-org-slug': 'org-b' },
    });
    expect(res.statusCode).toBe(403);
    expect(state.calls.some((c) => c.op === 'select' && c.table === 'tickets')).toBe(false);
  });

  it('serves other customer routes on the customer own portal', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/helpdesk/tickets',
      headers: { 'x-org-slug': 'org-a' },
    });
    expect(res.statusCode).toBe(200);
  });
});
