import { describe, expect, it } from 'vitest';
import {
  agentPolicyFromGateEnabled,
  agentPolicyGateEnabledSql,
  readAgentPolicyGateRow,
} from './agent-policy-gate-read.js';

/** A stand-in sql tag that records the text and values it was called with. */
function tag(strings: TemplateStringsArray, ...values: unknown[]) {
  return { text: strings.join('?'), values };
}

describe('readAgentPolicyGateRow (#475)', () => {
  it('reads through agent_policy_gate_row and maps the row', async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const row = await readAgentPolicyGateRow(
      {
        sql: tag,
        execute: (async (q: { text: string; values: unknown[] }) => {
          calls.push(q);
          return [
            {
              org_id: 'org-a',
              enabled: true,
              allowed_tools: ['banter.*'],
              channel_subscriptions: null,
              updated_at: '2026-11-29T00:00:00Z',
              updated_by_name: null,
            },
          ];
        }) as never,
      },
      'agent-1',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/FROM agent_policy_gate_row\(\?::uuid\)/);
    expect(calls[0]?.values).toEqual(['agent-1']);
    expect(row).toEqual({
      org_id: 'org-a',
      enabled: true,
      allowed_tools: ['banter.*'],
      channel_subscriptions: [],
      updated_at: new Date('2026-11-29T00:00:00Z'),
      updated_by_name: null,
    });
  });

  it('accepts a { rows } result and returns null when the agent has no row', async () => {
    const none = await readAgentPolicyGateRow({ sql: tag, execute: (async () => ({ rows: [] })) as never }, 'x');
    expect(none).toBeNull();
  });

  it('a non-true enabled reads as disabled', async () => {
    const row = await readAgentPolicyGateRow(
      { sql: tag, execute: (async () => ({ rows: [{ org_id: 'o', enabled: 'yes' }] })) as never },
      'x',
    );
    expect(row?.enabled).toBe(false);
  });
});

describe('agentPolicyGateEnabledSql / agentPolicyFromGateEnabled (#475)', () => {
  it('builds the scalar subquery over the same definer', () => {
    const q = agentPolicyGateEnabledSql(tag, 'col');
    expect(q.text).toBe('(SELECT g.enabled FROM agent_policy_gate_row(?) g)');
    expect(q.values).toEqual(['col']);
  });

  it('maps NULL to no row and a flag to a gate row', () => {
    expect(agentPolicyFromGateEnabled(null)).toBeNull();
    expect(agentPolicyFromGateEnabled(undefined)).toBeNull();
    expect(agentPolicyFromGateEnabled(false)).toEqual({ enabled: false });
    expect(agentPolicyFromGateEnabled(true)).toEqual({ enabled: true });
  });
});
