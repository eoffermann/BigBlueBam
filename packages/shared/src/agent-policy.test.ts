import { describe, expect, it } from 'vitest';
import { agentPolicyDecision, isAgentPolicyGated, isToolAllowed, matchesAllowlist } from './agent-policy.js';

// #461: one decision for every surface that gates an agent on its agent_policies row.

const open = { enabled: true, allowed_tools: ['*'], channel_subscriptions: [] as string[] };

describe('agentPolicyDecision (#461)', () => {
  it('fails closed when the row is missing for an agent, a service or an unknown caller', () => {
    for (const kind of ['agent', 'service', 'unknown', null, undefined]) {
      for (const surface of [{ tool: 'banter_post_message' }, { channel: 'c1' }, { any: true as const }]) {
        expect(agentPolicyDecision(kind, null, surface)).toEqual({ allowed: false, reason: 'POLICY_MISSING' });
      }
    }
  });

  it('does not gate a human, with or without a row', () => {
    expect(isAgentPolicyGated('human')).toBe(false);
    expect(agentPolicyDecision('human', null, { tool: 'x' })).toEqual({ allowed: true, gated: false });
    expect(agentPolicyDecision('human', { enabled: false }, { any: true })).toEqual({ allowed: true, gated: false });
  });

  it('denies a disabled row on every surface', () => {
    const off = { ...open, enabled: false };
    for (const surface of [{ tool: 'banter_post_message' }, { channel: 'c1' }, { any: true as const }]) {
      expect(agentPolicyDecision('service', off, surface)).toEqual({ allowed: false, reason: 'AGENT_DISABLED' });
    }
  });

  it('checks the tool allowlist on a tool surface only', () => {
    const narrow = { ...open, allowed_tools: ['bond_*'] };
    expect(agentPolicyDecision('agent', narrow, { tool: 'bond_get_deal' })).toEqual({ allowed: true, gated: true });
    expect(agentPolicyDecision('agent', narrow, { tool: 'banter_post_message' })).toEqual({ allowed: false, reason: 'TOOL_NOT_ALLOWED' });
    expect(agentPolicyDecision('agent', { ...open, allowed_tools: [] }, { tool: 'x' })).toEqual({ allowed: false, reason: 'TOOL_NOT_ALLOWED' });
    expect(agentPolicyDecision('agent', { ...open, allowed_tools: [] }, { any: true })).toEqual({ allowed: true, gated: true });
  });

  it('checks channel_subscriptions on a channel surface; an empty list admits every channel', () => {
    expect(agentPolicyDecision('agent', open, { channel: 'c1' })).toEqual({ allowed: true, gated: true });
    const pinned = { ...open, channel_subscriptions: ['c2'] };
    expect(agentPolicyDecision('agent', pinned, { channel: 'c2' })).toEqual({ allowed: true, gated: true });
    expect(agentPolicyDecision('agent', pinned, { channel: 'c1' })).toEqual({ allowed: false, reason: 'CHANNEL_NOT_SUBSCRIBED' });
    expect(agentPolicyDecision('agent', { enabled: true, channel_subscriptions: null }, { channel: 'c1' })).toEqual({ allowed: true, gated: true });
  });
});

describe('matchesAllowlist / isToolAllowed', () => {
  it('matches the wildcard, namespace, prefix and exact forms', () => {
    expect(matchesAllowlist('*', 'anything')).toBe(true);
    expect(matchesAllowlist('banter.*', 'banter_post_message')).toBe(true);
    expect(matchesAllowlist('banter.*', 'banter.message.create')).toBe(true);
    expect(matchesAllowlist('banter.*', 'banter')).toBe(true);
    expect(matchesAllowlist('banter.*', 'banterfoo')).toBe(false);
    expect(matchesAllowlist('banter_*', 'banter_post_message')).toBe(true);
    expect(matchesAllowlist('banter_*', 'banter.message.create')).toBe(true);
    expect(matchesAllowlist('banter_*', 'bond_get_deal')).toBe(false);
    expect(matchesAllowlist('bond_get*', 'bond_get_deal')).toBe(true);
    expect(matchesAllowlist('get_me', 'get_me')).toBe(true);
    expect(matchesAllowlist('get_me', 'get_my_tasks')).toBe(false);
  });

  it('admits nothing from an empty or absent list', () => {
    expect(isToolAllowed([], 'get_me')).toBe(false);
    expect(isToolAllowed(null, 'get_me')).toBe(false);
    expect(isToolAllowed(['get_me', 'bond.*'], 'bond_get_deal')).toBe(true);
  });
});
