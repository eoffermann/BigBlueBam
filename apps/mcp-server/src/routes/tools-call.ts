/**
 * Internal HTTP route: POST /tools/call
 *
 * The direct-invocation path the worker's Bolt executor uses to run an
 * automation's MCP-tool actions without establishing a Streamable-HTTP or
 * SSE session. The public /mcp transport is for real MCP clients; this is a
 * service-to-service shortcut inside the cluster.
 *
 * Authentication, two layers, both required:
 *   1. X-Internal-Secret (timing-safe compare against INTERNAL_SERVICE_SECRET)
 *      proves the caller is an internal service.
 *   2. Authorization: Bearer <run credential> is the identity the tool acts
 *      as. The worker obtains it per execution from the api
 *      (POST /internal/bolt/run-credential): a short-lived key for the
 *      person who last wrote the automation's actions, pinned to the
 *      automation org, with no more rights than that person has there.
 *
<<<<<<< HEAD
 * Org binding: X-Org-Id (the automation org) is required. Before any tool
 * runs, the route asks the api who the credential is (GET /auth/me) and
 * refuses unless it resolves to the X-Org-Id org (and to X-Actor-Id when
 * that is sent). The per-request ApiClient then carries both the credential
 * and X-Org-Id, and every satellite client builds its headers from the same
 * ApiClient (outboundAuthHeaders), so the api and every satellite act in
 * the automation org and nowhere else. X-Org-Id is also the org scope of
 * the per-action permission check.
 *
 * Returns the raw MCP CallToolResult as JSON 200 (see @modelcontextprotocol/sdk).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ApiClient } from '../middleware/api-client.js';

export interface ToolsCallDeps {
  logger: Logger;
  internalSecret: string;
  apiInternalUrl: string;
  /**
   * Builds the ephemeral server for one call. `context.orgId` is the
   * caller's X-Org-Id (the automation's org for Bolt); the per-action
   * permission check uses it as the org scope.
   */
  createMcpServer: (
    apiClient: ApiClient,
    sessionId: string,
    context?: { orgId: string | null },
  ) => McpServer;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function safeEqual(provided: string, expected: string): boolean {
  if (provided.length === 0 || expected.length === 0) return false;
  if (provided.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  } catch {
    return false;
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function bearerFrom(req: IncomingMessage): string | undefined {
  const auth = headerValue(req, 'authorization');
  if (!auth || !auth.startsWith('Bearer ')) return undefined;
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : undefined;
}

type ToolsCallHandler = (
  // `method` is required: the SDK's tools/call handler validates the request
  // against CallToolRequestSchema (method: z.literal('tools/call')). Typing it
  // here forces the synthesized request to carry it so the route can't regress
  // to the params-only shape that 500s.
  request: { method: 'tools/call'; params: { name: string; arguments?: Record<string, unknown> } },
  extra: { requestId: string; sessionId: string },
) => Promise<unknown>;

export async function handleToolsCall(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ToolsCallDeps,
): Promise<void> {
  const { logger, internalSecret, apiInternalUrl } = deps;

  if (!internalSecret) {
    logger.error(
      'handleToolsCall: INTERNAL_SERVICE_SECRET is not configured; refusing /tools/call',
    );
    sendJson(res, 503, {
      error: {
        code: 'INTERNAL_NOT_CONFIGURED',
        message: 'Internal service secret is not configured on this mcp-server',
      },
    });
    return;
  }

  const providedSecret = headerValue(req, 'x-internal-secret') ?? '';
  if (!safeEqual(providedSecret, internalSecret)) {
    logger.warn(
      { headers: { hasSecret: Boolean(providedSecret) } },
      'handleToolsCall: X-Internal-Secret rejected',
    );
    sendJson(res, 401, {
      error: { code: 'UNAUTHORIZED', message: 'Invalid or missing X-Internal-Secret' },
    });
    return;
  }

  // The org every call made by this tool invocation acts in. Required: a
  // call that does not name its org has nothing to be checked against.
  const orgId = headerValue(req, 'x-org-id');
  if (!orgId || !UUID_RE.test(orgId)) {
    sendJson(res, 400, {
      error: { code: 'ORG_REQUIRED', message: 'X-Org-Id must name the automation org (UUID)' },
    });
    return;
  }
  const actorIdHeader = headerValue(req, 'x-actor-id');
  if (actorIdHeader !== undefined && !UUID_RE.test(actorIdHeader)) {
    sendJson(res, 400, {
      error: { code: 'BAD_REQUEST', message: 'X-Actor-Id must be a UUID when provided' },
    });
    return;
  }

  // The identity the tool acts as: the run credential minted for this
  // execution. There is no shared fallback credential.
  const runToken = bearerFrom(req);
  if (!runToken) {
    sendJson(res, 401, {
      error: {
        code: 'RUN_CREDENTIAL_REQUIRED',
        message: 'Authorization: Bearer <run credential> is required',
      },
    });
    return;
  }

  let bodyText: string;
  try {
    bodyText = await readBody(req);
  } catch (err) {
    logger.error({ err }, 'handleToolsCall: failed to read request body');
    sendJson(res, 400, {
      error: { code: 'BAD_REQUEST', message: 'Failed to read request body' },
    });
    return;
  }

  let parsed: unknown;
  try {
    parsed = bodyText.length === 0 ? {} : JSON.parse(bodyText);
  } catch {
    sendJson(res, 400, {
      error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' },
    });
    return;
  }

  if (!parsed || typeof parsed !== 'object') {
    sendJson(res, 400, {
      error: { code: 'BAD_REQUEST', message: 'Request body must be an object' },
    });
    return;
  }

  const { name, arguments: args } = parsed as {
    name?: unknown;
    arguments?: unknown;
  };

  if (typeof name !== 'string' || name.length === 0) {
    sendJson(res, 400, {
      error: { code: 'BAD_REQUEST', message: 'Missing or invalid `name` field' },
    });
    return;
  }

  if (args !== undefined && (typeof args !== 'object' || args === null)) {
    sendJson(res, 400, {
      error: { code: 'BAD_REQUEST', message: '`arguments` must be an object if provided' },
    });
    return;
  }

  const sessionId = `internal-${randomUUID()}`;
  const requestId = randomUUID();

  const apiClient = new ApiClient(apiInternalUrl, runToken, logger, { orgId });

  // Confirm, at the api, that the credential acts in the requested org (and
  // as the requested actor) before any tool code runs.
  const me = await apiClient.get<{ data?: { id?: string; active_org_id?: string } }>('/auth/me');
  const resolvedOrg = me.ok ? me.data?.data?.active_org_id : undefined;
  const resolvedActor = me.ok ? me.data?.data?.id : undefined;
  if (!resolvedOrg || resolvedOrg !== orgId || (actorIdHeader && resolvedActor !== actorIdHeader)) {
    logger.warn(
      {
        tool: name,
        requestId,
        orgId,
        actorId: actorIdHeader ?? null,
        apiStatus: me.status,
        resolvedOrg: resolvedOrg ?? null,
        resolvedActor: resolvedActor ?? null,
      },
      'handleToolsCall: run credential does not match X-Org-Id / X-Actor-Id; refusing',
    );
    sendJson(res, 403, {
      error: {
        code: 'ORG_MISMATCH',
        message: 'The run credential does not act in the requested org as the requested actor',
      },
    });
    return;
  }

  logger.info(
    { tool: name, sessionId, requestId, orgId, actorId: resolvedActor },
    'handleToolsCall: invoking tool',
  );

  const mcpServer = deps.createMcpServer(apiClient, sessionId, { orgId });

  // Microtask-ordering guard: the McpServer constructor installs the
  // wrapped tools/call handler inside a queueMicrotask callback (see the
  // createMcpServer function in server.ts). If we read `_requestHandlers`
  // synchronously we will pick up the SDK's pristine default handler, not
  // the wrapper that carries rate-limiting and audit-logging. Yielding one
  // microtask here guarantees the wrapper has been installed before we read.
  await new Promise<void>((resolve) => queueMicrotask(() => resolve()));

  const handlers = (
    mcpServer.server as unknown as { _requestHandlers?: Map<string, ToolsCallHandler> }
  )._requestHandlers;
  const handler = handlers?.get('tools/call');

  if (!handler) {
    logger.error(
      { sessionId, requestId },
      'handleToolsCall: tools/call handler not found on ephemeral McpServer',
    );
    sendJson(res, 500, {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'tools/call handler not registered on ephemeral server',
      },
    });
    return;
  }

  try {
    const result = await handler(
      // The SDK's tools/call handler validates the request against
      // CallToolRequestSchema, which requires `method: z.literal('tools/call')`.
      // The normal /mcp transport supplies `method` from the JSON-RPC envelope;
      // this internal route synthesizes the request, so it must include `method`
      // explicitly or the SDK rejects it with a Zod error and the route 500s.
      { method: 'tools/call', params: { name, arguments: (args as Record<string, unknown>) ?? {} } },
      { requestId, sessionId },
    );
    sendJson(res, 200, result);
  } catch (err) {
    logger.error(
      {
        err: err instanceof Error ? { message: err.message, stack: err.stack } : err,
        tool: name,
        sessionId,
        requestId,
      },
      'handleToolsCall: tool invocation threw',
    );
    sendJson(res, 500, {
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
    });
  }
}
