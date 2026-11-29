// #475: the subscription "effective" flag reads the agent's §15 policy row the way the worker's
// fan-out does, through the shared gate read (readAgentPolicyGateRow in @bigbluebam/shared, which
// calls the SECURITY DEFINER agent_policy_gate_row of migration 0374).
//
// Before #475 this flag came from an org-bound select of agent_policies. RLS filters that table
// on agent_policies.org_id, while createSubscription checks users.org_id, so an agent whose policy
// row is owned by another org (its home org) read as agent_policy_missing here while the worker,
// reading through the definer, delivered. The fake database below enforces exactly that: an
// org-bound agent_policies read sees only rows of the bound org, the definer sees the agent's row
// wherever it lives. apps/worker/test/banter-pattern-gate-read.test.ts runs the same table through
// the worker's production loadAgentPolicy and fan-out.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../src/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    SESSION_SECRET: 'x'.repeat(32),
    DATABASE_URL: 'postgres://test:test@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));

const { db } = vi.hoisted(() => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(),
  },
}));
vi.mock('../src/db/index.js', () => ({ db }));

import { createSubscription } from '../src/services/agent-subscriptions.service.js';

const HOME_ORG = '00000000-0000-4000-8000-0000000000a1';
const ACTING_ORG = '00000000-0000-4000-8000-0000000000b2';
const AGENT = '00000000-0000-4000-8000-0000000000c3';
const CHANNEL = '00000000-0000-4000-8000-0000000000d4';

type PolicyRow = { agent_user_id: string; org_id: string; enabled: boolean; channel_subscriptions: string[] };

const dialect = new PgDialect();

/**
 * A database bound to `boundOrg` under RLS. agent_policy_gate_row (a definer) finds the agent's
 * row in any org; any other read of agent_policies sees only the bound org's rows.
 */
function fakeExecute(rows: PolicyRow[], boundOrg: string) {
  const seen: string[] = [];
  const execute = vi.fn(async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
    const { sql, params } = dialect.sqlToQuery(q);
    seen.push(sql);
    const agent = params[0];
    if (/agent_policy_gate_row\(/.test(sql)) {
      return rows
        .filter((r) => r.agent_user_id === agent)
        .map((r) => ({ ...r, allowed_tools: ['*'], updated_at: new Date(0), updated_by_name: null }));
    }
    if (/\bagent_policies\b/.test(sql)) {
      return rows.filter((r) => r.agent_user_id === agent && r.org_id === boundOrg);
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  return { execute, seen };
}

/** select().from().where().limit() resolving to each of `results` in turn. */
function selectChain(...results: unknown[][]) {
  for (const rows of results) {
    const limit = vi.fn().mockResolvedValue(rows);
    const where = vi.fn().mockReturnValue({ limit });
    const from = vi.fn().mockReturnValue({ where });
    db.select.mockReturnValueOnce({ from });
  }
}

async function subscribe(policyRows: PolicyRow[]) {
  // The subscriber's users.org_id is the org it subscribes in; its policy row may be owned elsewhere.
  selectChain(
    [{ id: AGENT, org_id: ACTING_ORG, kind: 'agent' }],
    [{ id: CHANNEL, org_id: ACTING_ORG, policy: { allow: true, allowed_agent_ids: [] } }],
    [],
  );
  const returning = vi.fn().mockResolvedValue([{ id: 'sub-1' }]);
  db.insert.mockReturnValueOnce({ values: vi.fn().mockReturnValue({ returning }) });
  const fake = fakeExecute(policyRows, ACTING_ORG);
  db.execute.mockImplementation(fake.execute);
  const result = await createSubscription({
    subscriber_user_id: AGENT,
    channel_id: CHANNEL,
    org_id: ACTING_ORG,
    opted_in_by: AGENT,
    opted_in_by_role: 'member',
    pattern: { kind: 'interrogative' },
  });
  return { result, seen: fake.seen };
}

describe('createSubscription reads the §15 row through the shared gate read (#475)', () => {
  beforeEach(() => {
    db.select.mockReset();
    db.insert.mockReset();
    db.execute.mockReset();
  });

  it('an agent whose enabled policy row is owned by another org is effective', async () => {
    const { result, seen } = await subscribe([
      { agent_user_id: AGENT, org_id: HOME_ORG, enabled: true, channel_subscriptions: [] },
    ]);
    expect(result).toEqual({ subscription_id: 'sub-1', effective: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/FROM agent_policy_gate_row\(\$1::uuid\)/);
  });

  it('a disabled row owned by another org is not effective, for the same reason the worker drops', async () => {
    const { result } = await subscribe([
      { agent_user_id: AGENT, org_id: HOME_ORG, enabled: false, channel_subscriptions: [] },
    ]);
    expect(result).toEqual({ subscription_id: 'sub-1', effective: false, reason: 'agent_policy_disabled' });
  });

  it('a row that does not list the channel is not effective', async () => {
    const { result } = await subscribe([
      { agent_user_id: AGENT, org_id: HOME_ORG, enabled: true, channel_subscriptions: ['some-other-channel'] },
    ]);
    expect(result.reason).toBe('agent_policy_channel_not_subscribed');
  });

  it('no row at all is not effective', async () => {
    const { result } = await subscribe([]);
    expect(result).toEqual({ subscription_id: 'sub-1', effective: false, reason: 'agent_policy_missing' });
  });

  it('the fake database is RLS-bound: an org-bound read would have missed the home-org row', async () => {
    const fake = fakeExecute(
      [{ agent_user_id: AGENT, org_id: HOME_ORG, enabled: true, channel_subscriptions: [] }],
      ACTING_ORG,
    );
    const { sql } = await import('drizzle-orm');
    expect(await fake.execute(sql`SELECT enabled FROM agent_policies WHERE agent_user_id = ${AGENT}`)).toEqual([]);
  });
});
