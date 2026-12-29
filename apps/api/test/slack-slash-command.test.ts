// The Slack slash command (POST /webhooks/slack/command) answers only
// requests that carry the slash-command token of an enabled Slack
// integration, verifies Slack's request signature when the integration has
// a signing secret, and looks tasks up only inside the projects of the
// integrations that matched.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';

vi.mock('../src/db/index.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { db: m.mockDb, connection: { end: vi.fn() } };
});
vi.mock('../src/env.js', async () => {
  const m = await import('./helpers/route-table-mock-db.js');
  return { env: m.testEnv };
});

import { calls, resetMockDb, setRows, type Call } from './helpers/route-table-mock-db.js';
import slackWebhookRoutes from '../src/routes/slack-webhook.routes.js';

const PROJECT_A = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const PROJECT_B = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const TOKEN_A = 'token-for-project-a';
const SIGNING_SECRET = 'signing-secret-for-project-a';

const TASK_A = {
  id: 'task-a',
  human_id: 'ACME-1',
  title: 'Ship the onboarding flow',
  assignee_id: 'user-a',
  phase_id: null,
  state_id: 'state-a',
  project_id: PROJECT_A,
};
const TASK_B = {
  id: 'task-b',
  human_id: 'ACME-1',
  title: 'Quarterly budget review',
  assignee_id: 'user-b',
  phase_id: null,
  state_id: 'state-b',
  project_id: PROJECT_B,
};

type Integration = {
  id: string;
  project_id: string;
  slash_command_token: string | null;
  signing_secret: string | null;
  enabled: boolean;
};

let integrations: Integration[] = [];

/** Answer by WHERE shape: keep only rows whose value appears in the filter. */
function filterBy<T extends Record<string, unknown>>(rows: T[], key: keyof T) {
  return (call: Call) => rows.filter((r) => call.whereText.includes(JSON.stringify(r[key])));
}

function seed() {
  setRows('slack_integrations', (call) =>
    integrations.filter(
      (i) =>
        i.slash_command_token !== null &&
        call.whereText.includes(JSON.stringify(i.slash_command_token)) &&
        (!call.whereText.includes('enabled') || i.enabled),
    ),
  );
  setRows('tasks', (call) => {
    const all = [TASK_A, TASK_B].filter((t) => call.whereText.includes(JSON.stringify(t.human_id)));
    const scoped = all.filter((t) => call.whereText.includes(JSON.stringify(t.project_id)));
    const mentionsProject = [PROJECT_A, PROJECT_B].some((p) => call.whereText.includes(JSON.stringify(p)));
    return mentionsProject ? scoped : all;
  });
  setRows('task_states', filterBy([{ id: 'state-a', name: 'In Review' }, { id: 'state-b', name: 'Blocked' }], 'id'));
  setRows('users', filterBy([{ id: 'user-a', display_name: 'Ada' }, { id: 'user-b', display_name: 'Brook' }], 'id'));
}

const app: FastifyInstance = Fastify({ logger: false });
await app.register(slackWebhookRoutes);
await app.ready();

afterAll(async () => {
  await app.close();
});

function form(fields: Record<string, string>) {
  return new URLSearchParams(fields).toString();
}

function sign(body: string, secret: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig };
}

async function post(body: string, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: '/webhooks/slack/command',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    payload: body,
  });
}

/**
 * An unverified request gets HTTP 200 (so Slack shows the text instead of a
 * generic error) with only the "could not be verified" guidance.
 */
function expectNotVerified(res: { statusCode: number; json: () => any; body: string }) {
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.response_type).toBe('ephemeral');
  expect(body.text).toMatch(/could not be verified/);
  expect(body.attachments).toBeUndefined();
  expect(res.body).not.toContain(TASK_A.title);
  expect(res.body).not.toContain(TASK_B.title);
}

beforeEach(() => {
  resetMockDb();
  integrations = [
    { id: 'si-a', project_id: PROJECT_A, slash_command_token: TOKEN_A, signing_secret: null, enabled: true },
    { id: 'si-b', project_id: PROJECT_B, slash_command_token: null, signing_secret: null, enabled: true },
  ];
  seed();
});

describe('Slack slash command verification', () => {
  it('a request without a token is refused and reads no task', async () => {
    const res = await post(form({ text: 'ACME-1' }));
    expectNotVerified(res);
    expect(res.body).not.toContain(TASK_A.title);
    expect(res.body).not.toContain(TASK_B.title);
    expect(res.body).not.toContain('Brook');
    expect(calls.some((c) => c.table === 'tasks')).toBe(false);
  });

  it('a request with a token no integration uses is refused', async () => {
    const res = await post(form({ text: 'ACME-1', token: 'not-a-configured-token' }));
    expectNotVerified(res);
    expect(res.body).not.toContain(TASK_A.title);
    expect(calls.some((c) => c.table === 'tasks')).toBe(false);
  });

  it('an empty text with no token gets no usage reply either', async () => {
    const res = await post(form({ text: '' }));
    expectNotVerified(res);
  });

  it('a disabled integration does not answer', async () => {
    integrations[0]!.enabled = false;
    const res = await post(form({ text: 'ACME-1', token: TOKEN_A }));
    expectNotVerified(res);
    expect(res.body).not.toContain(TASK_A.title);
  });
});

describe('Slack slash command lookup', () => {
  it('returns the task summary from the matched integration project', async () => {
    const res = await post(form({ text: 'acme-1', token: TOKEN_A }));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.response_type).toBe('ephemeral');
    expect(body.text).toContain('ACME-1');
    expect(body.text).toContain(TASK_A.title);
    expect(body.attachments[0].text).toContain('In Review');
    expect(body.attachments[0].text).toContain('Ada');
    expect(res.body).not.toContain(TASK_B.title);
  });

  it('the task query is limited to the matched integration project', async () => {
    await post(form({ text: 'ACME-1', token: TOKEN_A }));
    const taskQuery = calls.find((c) => c.op === 'select' && c.table === 'tasks');
    expect(taskQuery?.whereText).toContain(JSON.stringify(PROJECT_A));
    expect(taskQuery?.whereText).not.toContain(JSON.stringify(PROJECT_B));
  });

  it('a task that exists only in another project is reported as not found', async () => {
    const res = await post(form({ text: 'OTHER-5', token: TOKEN_A }));
    expect(res.statusCode).toBe(200);
    expect(res.json().text).toMatch(/not found/i);
  });

  it('returns usage for an empty command from a verified caller', async () => {
    const res = await post(form({ text: '', token: TOKEN_A }));
    expect(res.statusCode).toBe(200);
    expect(res.json().text).toMatch(/TASK-REF/);
  });
});

describe('Slack slash command signing secret', () => {
  beforeEach(() => {
    integrations[0]!.signing_secret = SIGNING_SECRET;
  });

  it('accepts a request signed with the integration signing secret', async () => {
    const body = form({ text: 'ACME-1', token: TOKEN_A });
    const res = await post(body, sign(body, SIGNING_SECRET));
    expect(res.statusCode).toBe(200);
    expect(res.json().text).toContain(TASK_A.title);
  });

  it('refuses an unsigned request when the integration has a signing secret', async () => {
    const res = await post(form({ text: 'ACME-1', token: TOKEN_A }));
    expectNotVerified(res);
    expect(res.body).not.toContain(TASK_A.title);
  });

  it('refuses a request signed with a different secret', async () => {
    const body = form({ text: 'ACME-1', token: TOKEN_A });
    const res = await post(body, sign(body, 'some-other-secret'));
    expectNotVerified(res);
    expect(res.body).not.toContain(TASK_A.title);
  });

  it('refuses a signature older than five minutes', async () => {
    const body = form({ text: 'ACME-1', token: TOKEN_A });
    const res = await post(body, sign(body, SIGNING_SECRET, Math.floor(Date.now() / 1000) - 600));
    expectNotVerified(res);
  });

  describe('two integrations sharing one token, only one with a signing secret', () => {
    beforeEach(() => {
      integrations[1]!.slash_command_token = TOKEN_A; // project B, no signing secret
    });

    it('an unsigned request reaches only the project without a signing secret', async () => {
      const res = await post(form({ text: 'ACME-1', token: TOKEN_A }));
      expect(res.statusCode).toBe(200);
      expect(res.json().text).toContain(TASK_B.title);
      expect(res.body).not.toContain(TASK_A.title);
      const taskQuery = calls.find((c) => c.op === 'select' && c.table === 'tasks');
      expect(taskQuery?.whereText).toContain(JSON.stringify(PROJECT_B));
      expect(taskQuery?.whereText).not.toContain(JSON.stringify(PROJECT_A));
    });

    it('a request signed with a wrong secret also reaches only that project', async () => {
      const body = form({ text: 'ACME-1', token: TOKEN_A });
      await post(body, sign(body, 'some-other-secret'));
      const taskQuery = calls.find((c) => c.op === 'select' && c.table === 'tasks');
      expect(taskQuery?.whereText).not.toContain(JSON.stringify(PROJECT_A));
    });

    it('a correctly signed request may look in both projects', async () => {
      const body = form({ text: 'ACME-1', token: TOKEN_A });
      await post(body, sign(body, SIGNING_SECRET));
      const taskQuery = calls.find((c) => c.op === 'select' && c.table === 'tasks');
      expect(taskQuery?.whereText).toContain(JSON.stringify(PROJECT_A));
      expect(taskQuery?.whereText).toContain(JSON.stringify(PROJECT_B));
    });
  });

  it('refuses a signature computed over a different body', async () => {
    const signed = form({ text: 'ACME-2', token: TOKEN_A });
    const sent = form({ text: 'ACME-1', token: TOKEN_A });
    const res = await post(sent, sign(signed, SIGNING_SECRET));
    expectNotVerified(res);
  });
});
