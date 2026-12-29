import { describe, expect, it } from 'vitest';
import { matchesAllowedPermissionPattern, resolve } from '../resolver.js';
import type { PermissionContext } from '../types.js';

// The api and satellite REST layers call resolve() without a tool_name. An
// agent whose MCP call passed the tool-name check must not then be refused
// by the REST route that MCP tool calls, and a narrowed policy must not
// cover REST routes that none of its tools call.

function agentCtx(allowed_tools: string[], perms: string[]): PermissionContext {
  return {
    subject: { id: 'a1', is_superuser: false, kind: 'service', api_key_scope: null },
    memberships: [{ group_id: 'g1', scope_type: 'org', scope_id: 'o1', detached_at: null }],
    account_overrides: [],
    group_defaults: new Map(perms.map((p) => [`g1:${p}`, true] as [string, boolean])),
    agent_policy: { enabled: true, allowed_tools },
  };
}

describe('agent policy on the REST path behind an MCP tool', () => {
  it("'banter_*' covers both the MCP tool and the banter-api route it calls", () => {
    const ctx = agentCtx(['banter_*'], ['banter.message.post', 'banter.channel_message.create']);
    expect(
      resolve(ctx, 'banter.message.post', { org_id: 'o1' }, { tool_name: 'banter_post_message' }).decision,
    ).toBe('allow');
    // banter-api POST /v1/channels/:id/messages requires banter.channel_message.create.
    expect(resolve(ctx, 'banter.channel_message.create', { org_id: 'o1' }).decision).toBe('allow');
  });

  it("'banter.*' and 'banter_*' cover any banter permission id when no tool is named", () => {
    for (const pattern of ['banter.*', 'banter_*']) {
      const ctx = agentCtx([pattern], ['banter.channel.create']);
      expect(resolve(ctx, 'banter.channel.create', { org_id: 'o1' }).decision).toBe('allow');
    }
  });

  it("'banter_*' does not cover another app's REST permission", () => {
    const ctx = agentCtx(['banter_*'], ['bond.deal.create']);
    expect(resolve(ctx, 'bond.deal.create', { org_id: 'o1' }).reason).toBe('agent_tool_not_allowed');
  });

  it("'create_task' covers the REST route create_task calls (bam.project_task.create)", () => {
    const ctx = agentCtx(['create_task'], ['bam.task.create', 'bam.project_task.create']);
    expect(
      resolve(ctx, 'bam.task.create', { org_id: 'o1' }, { tool_name: 'create_task' }).decision,
    ).toBe('allow');
    // api POST /projects/:id/tasks requires bam.project_task.create.
    expect(resolve(ctx, 'bam.project_task.create', { org_id: 'o1' }).decision).toBe('allow');
  });

  it("'banter_post_message' covers its REST route but not channel deletion", () => {
    const ctx = agentCtx(
      ['banter_post_message'],
      ['banter.channel_message.create', 'banter.channel.delete'],
    );
    expect(resolve(ctx, 'banter.channel_message.create', { org_id: 'o1' }).decision).toBe('allow');
    expect(resolve(ctx, 'banter.channel.delete', { org_id: 'o1' }).reason).toBe('agent_tool_not_allowed');
  });

  it("'create_task' does not cover REST routes no allowed tool calls", () => {
    const ctx = agentCtx(['create_task'], ['bam.task.delete', 'bam.project.create']);
    expect(resolve(ctx, 'bam.task.delete', { org_id: 'o1' }).reason).toBe('agent_tool_not_allowed');
    expect(resolve(ctx, 'bam.project.create', { org_id: 'o1' }).reason).toBe('agent_tool_not_allowed');
  });

  it('with a tool name, only the tool name is matched (no REST widening)', () => {
    // 'banter_*' must not let a non-banter tool through just because the
    // permission id it maps to starts with banter.
    const ctx = agentCtx(['banter_*'], ['banter.message.post']);
    expect(
      resolve(ctx, 'banter.message.post', { org_id: 'o1' }, { tool_name: 'share_to_banter' }).reason,
    ).toBe('agent_tool_not_allowed');
  });
});

describe('matchesAllowedPermissionPattern', () => {
  it('treats <prefix>.* and <prefix>_* as covering both separators', () => {
    expect(matchesAllowedPermissionPattern('*', 'bam.task.create')).toBe(true);
    expect(matchesAllowedPermissionPattern('banter_*', 'banter.channel_message.create')).toBe(true);
    expect(matchesAllowedPermissionPattern('banter.*', 'banter.channel_message.create')).toBe(true);
    expect(matchesAllowedPermissionPattern('banter_*', 'banterx.channel.create')).toBe(false);
    expect(matchesAllowedPermissionPattern('bam.task.create', 'bam.task.create')).toBe(true);
    expect(matchesAllowedPermissionPattern('bam.task.create', 'bam.task.created')).toBe(false);
  });
});
