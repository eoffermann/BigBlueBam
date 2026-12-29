import { describe, it, expect, vi, beforeEach } from 'vitest';
import pino from 'pino';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ApiClient } from '../src/middleware/api-client.js';
import { registerBeaconTools } from '../src/tools/beacon-tools.js';

// beacon_policy_set sends the body PUT /policies accepts (setPolicySchema in
// apps/beacon-api/src/routes/policy.routes.ts): a scope, an optional
// project_id and the four day counts.

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;

interface RegisteredTool {
  schema: z.ZodRawShape;
  handler: ToolHandler;
}

function createMockServer() {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool: (name: string, _description: string, schema: z.ZodRawShape, handler: ToolHandler) => {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  return { server, tools };
}

const PROJECT = '550e8400-e29b-41d4-a716-446655440000';

// The same shape as the server's setPolicySchema.
const serverSetPolicySchema = z.object({
  scope: z.enum(['System', 'Organization', 'Project']),
  organization_id: z.string().uuid().optional(),
  project_id: z.string().uuid().optional(),
  min_expiry_days: z.number().int().min(1),
  max_expiry_days: z.number().int().min(1),
  default_expiry_days: z.number().int().min(1),
  grace_period_days: z.number().int().min(1),
});

let tools: Map<string, RegisteredTool>;

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: { id: 'p1' }, warnings: [] }),
  }));
  const api = new ApiClient('http://api.test', 'test-token', pino({ level: 'silent' }));
  const mock = createMockServer();
  tools = mock.tools;
  registerBeaconTools(mock.server, api, 'http://beacon.test');
});

describe('beacon_policy_set', () => {
  const args = {
    scope: 'Project',
    project_id: PROJECT,
    min_expiry_days: 7,
    max_expiry_days: 180,
    default_expiry_days: 90,
    grace_period_days: 14,
  };

  it('accepts the fields PUT /policies takes', () => {
    const input = z.object(tools.get('beacon_policy_set')!.schema);
    expect(input.safeParse(args).success).toBe(true);
    expect(input.safeParse({ ...args, scope: undefined }).success).toBe(false);
  });

  it('sends a body the server schema accepts', async () => {
    const res = await tools.get('beacon_policy_set')!.handler(args);
    expect(res.isError).toBeFalsy();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://beacon.test/policies');
    expect(init.method).toBe('PUT');
    const body = JSON.parse(String(init.body));
    expect(serverSetPolicySchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ scope: 'Project', project_id: PROJECT, min_expiry_days: 7 });
  });
});
