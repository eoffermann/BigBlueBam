import { describe, it, expect, vi, beforeEach } from 'vitest';
import pino from 'pino';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ApiClient } from '../src/middleware/api-client.js';
import { registerHelpdeskTools } from '../src/tools/helpdesk-tools.js';

// GET /helpdesk/public-settings returns the settings of the org named by
// X-Org-Slug (defaults when none is named), so helpdesk_get_public_settings
// takes the org slug and sends it as that header.

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const logger = pino({ level: 'silent' });

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;

interface RegisteredTool {
  description: string;
  schema: Record<string, z.ZodTypeAny>;
  handler: ToolHandler;
}

function createMockServer(): { server: McpServer; tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool: (
      name: string,
      description: string,
      schema: Record<string, z.ZodTypeAny>,
      handler: ToolHandler,
    ) => {
      tools.set(name, { description, schema, handler });
    },
  } as unknown as McpServer;
  return { server, tools };
}

function mockOk(data: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
}

describe('helpdesk_get_public_settings', () => {
  let tool: RegisteredTool;

  beforeEach(() => {
    vi.clearAllMocks();
    const api = new ApiClient('http://localhost:4000', 'test-token', logger);
    const mock = createMockServer();
    registerHelpdeskTools(mock.server, api, 'http://localhost:4001');
    tool = mock.tools.get('helpdesk_get_public_settings')!;
  });

  it('takes the org slug as a required input', () => {
    expect(tool.schema).toHaveProperty('org_slug');
    expect(z.object(tool.schema).safeParse({}).success).toBe(false);
    expect(z.object(tool.schema).safeParse({ org_slug: 'acme' }).success).toBe(true);
  });

  it('sends the org slug as X-Org-Slug', async () => {
    mockOk({ data: { require_email_verification: true, categories: ['Billing'], welcome_message: 'Hi' } });
    const result = await tool.handler({ org_slug: 'acme' });
    expect(result.isError).toBeUndefined();
    const [url, init] = mockFetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('http://localhost:4001/helpdesk/public-settings');
    expect((init.headers as Record<string, string>)['X-Org-Slug']).toBe('acme');
    expect(result.content[0]!.text).toContain('Billing');
  });
});
