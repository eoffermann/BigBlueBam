// #475: the worker's Banter fan-out and banter-api's subscription "effective" flag read the
// agent's §15 policy row the same way, through the shared gate read (readAgentPolicyGateRow in
// @bigbluebam/shared, the SECURITY DEFINER agent_policy_gate_row of migration 0374), so they agree
// about an agent acting outside its home org. This runs the worker's PRODUCTION loadAgentPolicy
// (buildProductionDeps) against the same table apps/banter-api/test/agent-subscription-gate-read.test.ts
// runs createSubscription against: a fake database where an org-bound agent_policies read sees only
// the bound org's rows and the definer sees the agent's row wherever it lives.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { BanterPatternSpec } from '@bigbluebam/shared';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../src/utils/db.js', () => ({
  getDb: () => ({ execute }),
  getPool: () => {
    throw new Error('not used');
  },
  createDb: () => ({ execute }),
  closeDb: async () => {},
}));

import {
  buildProductionDeps,
  handleIncomingMessage,
  internalCounters,
  type PatternMatchDeps,
} from '../src/jobs/banter-pattern-match.job.js';

const HOME_ORG = '00000000-0000-4000-8000-0000000000a1';
const ACTING_ORG = '00000000-0000-4000-8000-0000000000b2';
const AGENT = '00000000-0000-4000-8000-0000000000c3';
const CHANNEL = '00000000-0000-4000-8000-0000000000d4';

type PolicyRow = { agent_user_id: string; org_id: string; enabled: boolean; channel_subscriptions: string[] };

const dialect = new PgDialect();
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

/** The same RLS-bound fake as the banter-api test: bound to ACTING_ORG. */
function useDatabase(rows: PolicyRow[], boundOrg = ACTING_ORG) {
  const seen: string[] = [];
  execute.mockImplementation(async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
    const { sql, params } = dialect.sqlToQuery(q);
    seen.push(sql);
    const agent = params[0];
    if (/agent_policy_gate_row\(/.test(sql)) {
      return rows
        .filter((r) => r.agent_user_id === agent)
        .map((r) => ({ ...r, allowed_tools: ['*'], updated_at: new Date(0), updated_by_name: null }));
    }
    if (/\bagent_policies\b/.test(sql)) return rows.filter((r) => r.agent_user_id === agent && r.org_id === boundOrg);
    throw new Error(`unexpected query: ${sql}`);
  });
  return seen;
}

function depsWithProductionPolicyRead(): PatternMatchDeps {
  const production = buildProductionDeps({} as never, logger, {
    apiInternalUrl: 'http://localhost:1',
    internalServiceSecret: 'x',
  });
  return {
    listActiveSubscriptions: vi.fn().mockResolvedValue([
      {
        id: 'sub-1',
        org_id: ACTING_ORG,
        subscriber_user_id: AGENT,
        channel_id: CHANNEL,
        pattern_spec: { kind: 'interrogative' } as BanterPatternSpec,
        rate_limit_per_hour: 30,
      },
    ]),
    loadAgentPolicy: production.loadAgentPolicy,
    canAccessChannel: vi.fn().mockResolvedValue(true),
    checkRateLimitSub: vi.fn().mockResolvedValue(true),
    checkRateLimitSubscriber: vi.fn().mockResolvedValue(true),
    publishMatched: vi.fn().mockResolvedValue(undefined),
    markMatched: vi.fn().mockResolvedValue(undefined),
    logger,
  };
}

const envelope = {
  room: `banter:channel:${CHANNEL}`,
  event: {
    type: 'message.created',
    data: { message: { id: 'msg-1', channel_id: CHANNEL, author_id: 'someone', content_plain: 'Is it deployed?' } },
    timestamp: '2026-11-29T00:00:00Z',
  },
};

describe('the worker fan-out reads the §15 row through the shared gate read (#475)', () => {
  beforeEach(() => {
    execute.mockReset();
    for (const k of Object.keys(internalCounters) as Array<keyof typeof internalCounters>) internalCounters[k] = 0;
  });

  it('delivers to an agent whose enabled row is owned by another org (banter-api: effective)', async () => {
    const seen = useDatabase([{ agent_user_id: AGENT, org_id: HOME_ORG, enabled: true, channel_subscriptions: [] }]);
    const deps = depsWithProductionPolicyRead();
    await handleIncomingMessage(envelope, deps);
    expect(deps.publishMatched).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/FROM agent_policy_gate_row\(\$1::uuid\)/);
  });

  it('drops for a disabled row owned by another org (banter-api: agent_policy_disabled)', async () => {
    useDatabase([{ agent_user_id: AGENT, org_id: HOME_ORG, enabled: false, channel_subscriptions: [] }]);
    const deps = depsWithProductionPolicyRead();
    await handleIncomingMessage(envelope, deps);
    expect(deps.publishMatched).not.toHaveBeenCalled();
    expect(internalCounters.dropped_policy_disabled).toBe(1);
  });

  it('drops for a row that does not list the channel (banter-api: agent_policy_channel_not_subscribed)', async () => {
    useDatabase([
      { agent_user_id: AGENT, org_id: HOME_ORG, enabled: true, channel_subscriptions: ['some-other-channel'] },
    ]);
    const deps = depsWithProductionPolicyRead();
    await handleIncomingMessage(envelope, deps);
    expect(internalCounters.dropped_policy_channel_not_subscribed).toBe(1);
  });

  it('drops when there is no row (banter-api: agent_policy_missing)', async () => {
    useDatabase([]);
    const deps = depsWithProductionPolicyRead();
    await handleIncomingMessage(envelope, deps);
    expect(internalCounters.dropped_policy_missing).toBe(1);
  });
});
