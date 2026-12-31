// POST /v1/expertise/for-topic: answers are built only from what the
// effective asker can see. Bam task signals come from the asker's projects
// (SuperUsers excepted); Beacon, Brief and Bond signals pass the asker's
// can_access rule before they count toward a score or appear as evidence.
// Only agents, service accounts and SuperUsers may name another asker.
//
// The route and the expertise service run for real; the database and the
// visibility service are mocked. The tasks query is answered the way
// Postgres would answer it: when it carries a project_memberships clause for
// a user, only tasks in that user's projects come back.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { mockExecute, mockSelect, mockLoadView, mockIsOrgMember } = vi.hoisted(() => ({
  mockExecute: vi.fn(),
  mockSelect: vi.fn(),
  mockLoadView: vi.fn(),
  mockIsOrgMember: vi.fn(),
}));

vi.mock('../src/env.js', () => ({
  env: {
    SESSION_TTL_SECONDS: 604800,
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    NODE_ENV: 'test',
    PORT: 4000,
    HOST: '0.0.0.0',
    SESSION_SECRET: 'a'.repeat(32),
    REDIS_URL: 'redis://localhost:6379',
    CORS_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX: 100,
    RATE_LIMIT_WINDOW_MS: 60000,
    UPLOAD_MAX_FILE_SIZE: 10485760,
    UPLOAD_ALLOWED_TYPES: 'image/*',
    COOKIE_SECURE: false,
  },
}));

vi.mock('../src/db/index.js', () => ({
  db: { execute: mockExecute, select: mockSelect },
  connection: { end: vi.fn() },
}));

vi.mock('../src/plugins/auth.js', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!request.user) return reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
  },
  requireScope: () => async () => {},
}));

vi.mock('../src/middleware/dual-read.js', () => ({
  shadowOnly: () => async () => {},
}));

vi.mock('../src/services/org-membership.js', () => ({
  isOrgMember: mockIsOrgMember,
}));

vi.mock('../src/services/visibility.service.js', () => ({
  loadAskerVisibility: mockLoadView,
  SUPPORTED_ENTITY_TYPES: [],
}));

import expertiseRoutes from '../src/routes/expertise.routes.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const MEMBER = '22222222-2222-4222-8222-222222222222'; // member of project A only
const OWNER = '33333333-3333-4333-8333-333333333333'; // org owner, member of A and B
const BOB = '44444444-4444-4444-8444-444444444444'; // member of B only
const AGENT = '55555555-5555-4555-8555-555555555555';
const SERVICE = '66666666-6666-4666-8666-666666666666';
const SUPER = '77777777-7777-4777-8777-777777777777'; // SuperUser, no project memberships

const CALLERS = {
  member: { id: MEMBER, role: 'member', is_superuser: false, kind: 'human' },
  agent: { id: AGENT, role: 'member', is_superuser: false, kind: 'agent' },
  service: { id: SERVICE, role: 'member', is_superuser: false, kind: 'service' },
  superuser: { id: SUPER, role: 'owner', is_superuser: true, kind: 'human' },
} as const;
type Caller = keyof typeof CALLERS;

const PROJECT_MEMBERS: Record<string, string[]> = {
  [MEMBER]: [PROJECT_A],
  [OWNER]: [PROJECT_A, PROJECT_B],
  [BOB]: [PROJECT_B],
};

const RECENT = new Date(Date.now() - 24 * 60 * 60 * 1000);

const TASKS = [
  { id: 'task-a', title: 'Coconut radio wiring', assignee_id: MEMBER, project_id: PROJECT_A, updated_at: RECENT },
  { id: 'task-b', title: 'Coconut radio budget', assignee_id: BOB, project_id: PROJECT_B, updated_at: RECENT },
];
const BEACON = [
  { id: 'entry-org', title: 'Coconut radio guide', owned_by: MEMBER, updated_at: RECENT },
  { id: 'entry-private', title: 'Coconut radio private notes', owned_by: OWNER, updated_at: RECENT },
];
const BRIEF = [
  { id: 'doc-private', title: 'Coconut radio draft', created_by: OWNER, updated_at: RECENT },
];
const DEALS = [
  { id: 'deal-owner', title: 'Coconut radio supply', owner_id: OWNER, updated_at: RECENT },
];

/** Which non-Bam entities each asker may see (stands in for can_access). */
const VISIBLE: Record<string, Set<string>> = {
  [MEMBER]: new Set(['entry-org']),
  [OWNER]: new Set(['entry-org', 'entry-private', 'doc-private', 'deal-owner']),
  [SUPER]: new Set(['entry-org', 'entry-private', 'doc-private', 'deal-owner']),
};

const USER_ROWS = [MEMBER, OWNER, BOB, AGENT, SERVICE, SUPER].map((id) => ({
  id,
  email: `${id.slice(0, 4)}@gilligantravel.example`,
  display_name: `User ${id.slice(0, 4)}`,
}));

/** Flatten a drizzle sql`` object into text (interpolated values appear inline). */
function sqlText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(sqlText).join('');
  if (typeof node === 'object') {
    const o = node as { queryChunks?: unknown[]; value?: unknown; encoder?: unknown };
    if (Array.isArray(o.queryChunks)) return o.queryChunks.map(sqlText).join('');
    if (Array.isArray(o.value) && o.encoder === undefined) return (o.value as unknown[]).map(sqlText).join('');
    if ('value' in o) return `$(${String(o.value)})`;
  }
  return `$(${String(node)})`;
}

function answer(query: unknown): unknown[] {
  const text = sqlText(query);
  if (text.includes('FROM tasks')) {
    const m = text.match(/pm\.user_id = \$?\(?([0-9a-f-]{36})\)?::uuid/);
    if (!m) return TASKS;
    const projects = PROJECT_MEMBERS[m[1]!] ?? [];
    return TASKS.filter((t) => projects.includes(t.project_id));
  }
  if (text.includes('FROM beacon_entries')) return BEACON;
  if (text.includes('FROM brief_documents')) return BRIEF;
  if (text.includes('FROM bond_deals')) return DEALS;
  return [];
}

function tasksQuery(): string {
  const call = mockExecute.mock.calls.find((c) => sqlText(c[0]).includes('FROM tasks'));
  return call ? sqlText(call[0]) : '';
}

function chainSelect(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn().mockReturnValue(chain);
  chain.where = vi.fn().mockResolvedValue(rows);
  chain.limit = vi.fn().mockReturnValue(chain);
  return chain;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    const who = request.headers['x-test-user'] as Caller | undefined;
    if (who) (request as any).user = { ...CALLERS[who], org_id: ORG, active_org_id: ORG };
  });
  await app.register(expertiseRoutes);
  return app;
}

async function ask(app: FastifyInstance, who: Caller, asker?: string) {
  return app.inject({
    method: 'POST',
    url: '/v1/expertise/for-topic',
    headers: { 'x-test-user': who },
    payload: { topic_query: 'coconut radio', ...(asker ? { asker_user_id: asker } : {}) },
  });
}

function experts(res: { json: () => any }): Array<{ user_id: string; signals: Array<{ evidence: Array<{ entity_id: string }> }> }> {
  return res.json().data.experts;
}

function evidenceIds(res: { json: () => any }): string[] {
  return experts(res).flatMap((e) => e.signals.flatMap((s) => s.evidence.map((ev) => ev.entity_id)));
}

function scoredUsers(res: { json: () => any }): string[] {
  return experts(res).map((e) => e.user_id).sort();
}

describe('POST /v1/expertise/for-topic answers only from what the asker can see', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockExecute.mockImplementation(async (q: unknown) => answer(q));
    mockSelect.mockImplementation(() => chainSelect(USER_ROWS));
    mockIsOrgMember.mockResolvedValue(true);
    mockLoadView.mockImplementation(async (askerId: string) => ({
      asker_user_id: askerId,
      is_superuser: askerId === SUPER,
      checkMany: async (items: Array<{ entity_type: string; entity_id: string }>) =>
        items.map((it) => {
          const allowed = VISIBLE[askerId]?.has(it.entity_id) ?? false;
          return { allowed, reason: allowed ? 'ok' : 'not_found' };
        }),
    }));
    app = await buildApp();
  });

  it('a member of project A gets no score or evidence from tasks in project B', async () => {
    const res = await ask(app, 'member');
    expect(res.statusCode).toBe(200);
    expect(scoredUsers(res)).not.toContain(BOB);
    expect(evidenceIds(res)).not.toContain('task-b');
    expect(evidenceIds(res)).toContain('task-a');
    expect(tasksQuery()).toMatch(new RegExp(`pm\\.user_id = ${MEMBER}::uuid`));
  });

  it('a member gets no score from Beacon, Brief or Bond items they cannot see', async () => {
    const res = await ask(app, 'member');
    expect(res.statusCode).toBe(200);
    // Every item OWNER would score on is hidden from the member.
    expect(scoredUsers(res)).toEqual([MEMBER]);
    expect(evidenceIds(res).sort()).toEqual(['entry-org', 'task-a']);
  });

  it('a plain member naming another user as asker is refused', async () => {
    const res = await ask(app, 'member', OWNER);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockLoadView).not.toHaveBeenCalled();
  });

  it('a plain member may still name themselves as asker', async () => {
    const res = await ask(app, 'member', MEMBER);
    expect(res.statusCode).toBe(200);
    expect(mockLoadView).toHaveBeenCalledWith(MEMBER, ORG);
  });

  it('an agent naming a member gets that member\'s view', async () => {
    const res = await ask(app, 'agent', MEMBER);
    expect(res.statusCode).toBe(200);
    expect(mockLoadView).toHaveBeenCalledWith(MEMBER, ORG);
    expect(scoredUsers(res)).toEqual([MEMBER]);
    expect(evidenceIds(res).sort()).toEqual(['entry-org', 'task-a']);
    expect(tasksQuery()).toMatch(new RegExp(`pm\\.user_id = ${MEMBER}::uuid`));
  });

  it('a service account naming a member gets that member\'s view', async () => {
    const res = await ask(app, 'service', MEMBER);
    expect(res.statusCode).toBe(200);
    expect(mockLoadView).toHaveBeenCalledWith(MEMBER, ORG);
    expect(scoredUsers(res)).toEqual([MEMBER]);
    expect(evidenceIds(res)).not.toContain('task-b');
  });

  it('an agent or service account naming a user outside the org gets 404', async () => {
    mockIsOrgMember.mockResolvedValue(false);
    const res = await ask(app, 'agent', OWNER);
    expect(res.statusCode).toBe(404);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('a SuperUser sees Bam tasks org-wide where a member of project A does not', async () => {
    const su = await ask(app, 'superuser');
    expect(su.statusCode).toBe(200);
    expect(tasksQuery()).not.toContain('project_memberships');
    expect(scoredUsers(su)).toEqual([MEMBER, OWNER, BOB].sort());
    expect(evidenceIds(su)).toContain('task-b');

    mockExecute.mockClear();
    const member = await ask(app, 'member');
    expect(scoredUsers(member)).not.toContain(BOB);
    expect(tasksQuery()).toContain('project_memberships');
  });

  it('a SuperUser may name another member and gets that member\'s view', async () => {
    const res = await ask(app, 'superuser', MEMBER);
    expect(res.statusCode).toBe(200);
    expect(mockLoadView).toHaveBeenCalledWith(MEMBER, ORG);
    expect(scoredUsers(res)).toEqual([MEMBER]);
  });

  it('an asker who cannot act in the org gets an empty answer', async () => {
    mockLoadView.mockResolvedValue(null);
    const res = await ask(app, 'member');
    expect(res.statusCode).toBe(200);
    expect(experts(res)).toEqual([]);
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
