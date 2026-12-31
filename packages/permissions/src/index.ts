// Public API. The Fastify plugin lives here; the resolver and cache are
// re-exported for service-layer consumers (e.g. apps/api fetches the
// PermissionContext from postgres and calls resolve() directly to mint
// the cached payload).

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { resolve, can, matchesAllowedToolPattern } from './resolver.js';
import { PermissionsCache, CACHE_KEYS, DEFAULT_TTL_SECONDS, INVALIDATION_CHANNELS } from './cache.js';
import { hasOrgRole, type OrgRole } from './org-role.js';
import type {
  AccountGroupMembership,
  AccountPermissionRow,
  AuthSubject,
  Decision,
  PermissionContext,
  PermissionScope,
  ResolveOptions,
  ResolveResult,
  ScopeType,
} from './types.js';

export {
  resolve,
  can,
  matchesAllowedToolPattern,
  PermissionsCache,
  CACHE_KEYS,
  DEFAULT_TTL_SECONDS,
  INVALIDATION_CHANNELS,
};
export type {
  AccountGroupMembership,
  AccountPermissionRow,
  AuthSubject,
  Decision,
  PermissionContext,
  PermissionScope,
  ResolveOptions,
  ResolveResult,
  ScopeType,
};

export {
  ORG_ROLES,
  orgRoleRank,
  hasOrgRole,
  isOrgAdminOrOwner,
  orgRoleRequiredBody,
  requireOrgRole,
  type OrgRole,
  type OrgRoleSubject,
} from './org-role.js';

export {
  PERMISSIONS,
  PERMISSIONS_BY_ID,
  ALWAYS_PERMITTED,
  TOOL_TO_PERMISSION,
  ROUTE_TO_PERMISSION,
  type PermissionId,
  type PermissionMeta,
} from './generated/permissions.js';

// ─────────────────────────────────────────────────────────────────────
// Fastify plugin: requireCan(permissionId) middleware
// ─────────────────────────────────────────────────────────────────────
//
// Wave A wires this in at default-off (mode='off') so behavior is
// unchanged. Wave B flips it to 'warn' (dual-read with divergence log).
// Wave C flips it to 'on' (new resolver is canonical).
//
// The plugin expects a contextLoader to be supplied by the host app —
// apps/api implements one that fetches the PermissionContext from
// postgres + cache. Other apps either reuse this loader by calling
// /b3/api/permissions/context (proxied) or implement their own.

export type EnforcementMode = 'off' | 'warn' | 'on';

export interface PermissionsPluginOptions {
  mode: EnforcementMode;
  /** Loads (and caches) the PermissionContext for the current request. */
  contextLoader: (request: FastifyRequest) => Promise<PermissionContext | null>;
  /** Pulls the scope out of the request — typically reads X-Org-Id / params. */
  scopeLoader?: (request: FastifyRequest) => PermissionScope;
  /**
   * Reports a divergence between the legacy gate and the new resolver.
   * Wave B uses this to populate the SuperUser dashboard. The legacy
   * decision is supplied by route handlers via request.legacyDecision
   * before the gate fires; if absent, no divergence is reported.
   */
  reportDivergence?: (event: {
    permission_id: string;
    request: FastifyRequest;
    legacy: Decision | undefined;
    resolved: ResolveResult;
  }) => void;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Result of the most recent permission check on this request. */
    permissionsResolution?: ResolveResult;
    /**
     * Optional legacy-gate decision a route handler set just before
     * calling requireCan. Wave B reads this for divergence telemetry.
     */
    legacyPermissionDecision?: Decision;
  }
}

/** Error code returned (HTTP 503) when a permission check cannot be completed in 'on' mode. */
export const PERMISSION_CHECK_UNAVAILABLE = 'PERMISSION_CHECK_UNAVAILABLE';

/**
 * Sends the fail-closed response used whenever enforcement is 'on' and the
 * permission check itself could not be completed (context loader error,
 * resolver unreachable, misconfigured secret). The request is refused rather
 * than allowed: an unanswered check is never treated as a grant.
 */
function sendCheckUnavailable(
  request: FastifyRequest,
  reply: FastifyReply,
  permissionId: string,
): FastifyReply {
  return reply.code(503).send({
    error: {
      code: PERMISSION_CHECK_UNAVAILABLE,
      message: 'The permission check could not be completed. Try again shortly.',
      details: [{ permission_id: permissionId }],
      request_id: request.id,
    },
  });
}

/** Options for fastify.checkPermission. */
export interface CheckPermissionOptions {
  /**
   * Lowest org role allowed (the floor the matching HTTP route puts next to
   * requireCan with requireOrgRole). A caller below it (request.user.role;
   * SuperUsers always pass) is denied in every mode, before the resolver is
   * asked, so a guest is refused even while enforcement is 'off' or 'warn'.
   */
  min_role?: OrgRole;
}

/** True when the request's user is below `opts.min_role`. */
function belowMinRole(request: FastifyRequest, opts: CheckPermissionOptions | undefined): boolean {
  if (!opts?.min_role) return false;
  const user = (request as unknown as { user?: { role?: string | null; is_superuser?: boolean | null } | null }).user;
  return !hasOrgRole(user ?? null, opts.min_role);
}

/** Route method and path for telemetry, without query strings. */
function routeOf(request: FastifyRequest): { method: string; path: string | null } {
  const url = (request.routeOptions as unknown as { url?: string } | undefined)?.url;
  const raw = typeof url === 'string' && url.length > 0 ? url : (request.url ?? '').split('?')[0];
  return { method: request.method, path: raw ? raw : null };
}

export const permissionsPlugin = fp<PermissionsPluginOptions>(
  async (fastify: FastifyInstance, opts) => {
    if (opts.mode === 'off') {
      // Wave A default. requireCan still mounts but every check resolves
      // to ALLOW so the plugin acts as a measurement-only no-op until
      // mode flips to 'warn' or 'on'.
      fastify.decorate('requireCan', (_permissionId: string) => {
        return async (_request: FastifyRequest, _reply: FastifyReply) => {
          // no-op
        };
      });
      fastify.decorate(
        'checkPermission',
        async (request: FastifyRequest, _permissionId: string, check?: CheckPermissionOptions): Promise<PermissionCheck> =>
          belowMinRole(request, check) ? 'deny' : 'allow',
      );
      fastify.decorate('canResolve', async () => true);
      return;
    }

    // Same decision requireCan makes below (without the divergence report),
    // for callers that cannot reply.
    fastify.decorate(
      'checkPermission',
      async (request: FastifyRequest, permissionId: string, check?: CheckPermissionOptions): Promise<PermissionCheck> => {
        if (belowMinRole(request, check)) return 'deny';
        let ctx: PermissionContext | null;
        let result: ResolveResult | null = null;
        try {
          ctx = await opts.contextLoader(request);
          if (ctx) {
            const scope = opts.scopeLoader ? opts.scopeLoader(request) : { org_id: null };
            result = resolve(ctx, permissionId, scope);
          }
        } catch (err) {
          request.log.error(
            { err, permission_id: permissionId, event: 'permissions.check_unavailable' },
            'permissions: could not load the permission context',
          );
          return opts.mode === 'on' ? 'unavailable' : 'allow';
        }
        if (!ctx || !result) return opts.mode === 'on' ? 'unauthenticated' : 'allow';
        if (opts.mode === 'warn') return 'allow';
        return result.decision === 'deny' ? 'deny' : 'allow';
      },
    );

    fastify.decorate(
      'requireCan',
      (permissionId: string) =>
        async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
          // Loading the context and resolving can fail (database outage,
          // malformed cached payload). In 'warn' mode that must never turn
          // the request into an error; in 'on' mode the check is refused
          // with a 503 instead of being treated as an allow.
          let ctx: PermissionContext | null;
          let result: ResolveResult | null = null;
          try {
            ctx = await opts.contextLoader(request);
            if (ctx) {
              const scope = opts.scopeLoader
                ? opts.scopeLoader(request)
                : { org_id: null };
              result = resolve(ctx, permissionId, scope);
            }
          } catch (err) {
            if (opts.mode === 'on') {
              request.log.error(
                { err, permission_id: permissionId, event: 'permissions.check_unavailable' },
                'permissions: could not load the permission context; request refused',
              );
              return sendCheckUnavailable(request, reply, permissionId);
            }
            request.log.error(
              { err, permission_id: permissionId, event: 'permissions.check_unavailable' },
              'permissions: could not load the permission context; continuing (warn mode)',
            );
            return;
          }

          // Warn mode is 100% non-blocking: if context can't load (e.g.
          // unauthenticated request reaching a route that doesn't require
          // auth, or contextLoader returning null), record nothing and
          // return. The legacy gate is canonical at this stage.
          if (!ctx || !result) {
            if (opts.mode === 'on') {
              return reply.code(401).send({
                error: { code: 'UNAUTHENTICATED', message: 'Authentication required.' },
              });
            }
            return;
          }
          request.permissionsResolution = result;

          if (opts.mode === 'warn') {
            // Don't enforce; just record. Telemetry failures are logged and
            // never change the response.
            if (opts.reportDivergence) {
              try {
                const maybe = opts.reportDivergence({
                  permission_id: permissionId,
                  request,
                  legacy: request.legacyPermissionDecision,
                  resolved: result,
                }) as unknown;
                if (maybe && typeof (maybe as Promise<unknown>).catch === 'function') {
                  (maybe as Promise<unknown>).catch((err: unknown) => {
                    request.log.warn({ err, permission_id: permissionId }, 'permissions: divergence report failed');
                  });
                }
              } catch (err) {
                request.log.warn({ err, permission_id: permissionId }, 'permissions: divergence report failed');
              }
            }
            return;
          }

          // mode === 'on'
          if (result.decision === 'deny') {
            // Return the reply so Fastify knows the response is done; otherwise
            // a stray FST_ERR_REP_ALREADY_SENT warning fires when the route's
            // own handler runs after this preHandler.
            return reply.code(403).send({
              error: {
                code: 'PERMISSION_DENIED',
                message: `Permission denied: ${permissionId}`,
                details: [{ permission_id: permissionId, reason: result.reason }],
              },
            });
          }
        },
    );

    fastify.decorate(
      'canResolve',
      async (
        request: FastifyRequest,
        permissionId: string,
        scope?: PermissionScope,
      ): Promise<boolean> => {
        // A failed check answers "not allowed" rather than throwing; callers
        // treat false as the safe default.
        try {
          const ctx = await opts.contextLoader(request);
          if (!ctx) return false;
          const finalScope = scope ?? (opts.scopeLoader ? opts.scopeLoader(request) : { org_id: null });
          return can(ctx, permissionId, finalScope);
        } catch (err) {
          request.log.error(
            { err, permission_id: permissionId, event: 'permissions.check_unavailable' },
            'permissions: canResolve could not complete; answering false',
          );
          return false;
        }
      },
    );
  },
  {
    name: '@bigbluebam/permissions',
    fastify: '5.x',
  },
);

/**
 * The answer requireCan acts on, for callers that cannot send an HTTP reply
 * (a WebSocket handler closes the socket instead). 'allow' also covers 'off'
 * and 'warn' mode, which never block; 'unauthenticated' and 'unavailable'
 * only occur in 'on' mode, where requireCan answers 401 and 503.
 */
export type PermissionCheck = 'allow' | 'deny' | 'unauthenticated' | 'unavailable';

declare module 'fastify' {
  interface FastifyInstance {
    requireCan(
      permissionId: string,
    ): (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /**
     * Decide a check the way requireCan does, without replying. With
     * min_role, a caller below that org role is denied in every mode.
     */
    checkPermission(
      request: FastifyRequest,
      permissionId: string,
      options?: CheckPermissionOptions,
    ): Promise<PermissionCheck>;
    canResolve(
      request: FastifyRequest,
      permissionId: string,
      scope?: PermissionScope,
    ): Promise<boolean>;
  }
}

// ─────────────────────────────────────────────────────────────────────
// Satellite plugin: HTTP-backed requireCan
// ─────────────────────────────────────────────────────────────────────
//
// Wave D Phase 3. Satellite apis (banter, bond, etc.) don't carry their
// own permissions DB schemas; instead they POST to apps/api's
// /internal/permissions/dual-read endpoint, which loads the context,
// runs the resolver, and writes the divergence row.
//
// Mirrors the MCP wrapper pattern from apps/mcp-server/src/lib/register
// -tool.ts:checkPermissionViaResolver: same endpoint, same internal-
// secret auth. When the resolver cannot answer (unreachable, wrong secret,
// non-2xx, timeout), 'on' mode refuses the request with a 503
// PERMISSION_CHECK_UNAVAILABLE and 'warn' mode logs and continues.

export interface HttpPermissionsPluginOptions {
  mode: EnforcementMode;
  /** apps/api internal URL, e.g. 'http://api:4000'. */
  apiInternalUrl: string;
  /** Shared INTERNAL_SERVICE_SECRET. */
  internalSecret: string;
  /**
   * Pull `user_id`, (optional) `org_id` and (optional) the API key scope
   * out of the request. The scope lets the resolver apply the key ceiling.
   */
  getCaller: (request: FastifyRequest) => {
    user_id: string | null;
    org_id?: string | null;
    api_key_scope?: string | null;
  };
  /** Optional: extract project_id for project-scoped checks. */
  getProjectId?: (request: FastifyRequest) => string | null;
  /**
   * Service name recorded with each check in the divergence log (for
   * example 'banter-api'). Defaults to the `service` binding on the
   * Fastify logger, which every satellite sets.
   */
  serviceName?: string;
  /** Per-call timeout for the resolver request. Default 5000 ms. */
  timeoutMs?: number;
  /**
   * Run the startup self-check (can this service reach the resolver with
   * its secret?) when the server is ready. Default: on, except under
   * NODE_ENV=test.
   */
  selfCheck?: boolean;
}

const DEFAULT_RESOLVER_TIMEOUT_MS = 5000;
const SELF_CHECK_USER_ID = '00000000-0000-0000-0000-000000000000';

function dualReadUrl(apiInternalUrl: string): string {
  return apiInternalUrl.replace(/\/$/, '') + '/internal/permissions/dual-read';
}

export type ResolverOutcome =
  | { kind: 'decision'; decision: Decision }
  | {
      kind: 'unavailable';
      reason: 'missing_secret' | 'secret_rejected' | 'rate_limited' | 'http_error' | 'bad_response' | 'unreachable';
      status?: number;
      err?: unknown;
    };

export interface DualReadRequest {
  user_id: string;
  permission_id: string;
  scope: { org_id: string | null; project_id: string | null };
  route_method?: string | null;
  route_path?: string | null;
  source?: string | null;
  /** Scope of the API key the request authenticated with; null for a session. */
  api_key_scope?: string | null;
}

/**
 * POST one check to the api's /internal/permissions/dual-read endpoint.
 * Never throws: anything other than an explicit allow/deny comes back as
 * `{ kind: 'unavailable' }` with the reason, so the caller decides how to
 * fail.
 */
export async function callDualRead(
  cfg: { apiInternalUrl: string; internalSecret: string; timeoutMs?: number },
  body: DualReadRequest,
): Promise<ResolverOutcome> {
  if (!cfg.internalSecret) return { kind: 'unavailable', reason: 'missing_secret' };
  try {
    const res = await fetch(dualReadUrl(cfg.apiInternalUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': cfg.internalSecret,
      },
      body: JSON.stringify({ ...body, agent_policy_decision: 'allow' }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_RESOLVER_TIMEOUT_MS),
    });
    if (res.status === 401) return { kind: 'unavailable', reason: 'secret_rejected', status: 401 };
    if (res.status === 429) return { kind: 'unavailable', reason: 'rate_limited', status: 429 };
    if (!res.ok) return { kind: 'unavailable', reason: 'http_error', status: res.status };
    const json = (await res.json()) as { data?: { decision?: string } };
    const d = json?.data?.decision;
    if (d === 'allow' || d === 'deny') return { kind: 'decision', decision: d };
    return { kind: 'unavailable', reason: 'bad_response', status: res.status };
  } catch (err) {
    return { kind: 'unavailable', reason: 'unreachable', err };
  }
}

export type PermissionCheckOutcome = 'allow' | 'deny' | 'unavailable';

/**
 * The requireCan decision outside an HTTP route: a WebSocket connect or
 * subscribe step, or an internal preflight that answers for a user (Bureau
 * summon can-read). As with requireCan in production: 'off' allows without
 * asking; 'warn' asks the resolver (so the decision is recorded) and
 * allows; 'on' allows only an explicit allow and reports 'unavailable' when
 * the resolver could not answer. Any other mode value behaves like 'warn'.
 *
 * min_role is the org-role floor the matching HTTP route puts next to
 * requireCan (requireOrgRole): when given, a caller whose role in the org
 * (`role`, SuperUsers always pass) is below it is denied in every mode,
 * before the resolver is asked. Read paths pass 'viewer' so a guest is
 * refused even while enforcement is 'off' or 'warn'.
 *
 * A socket handler closes the socket itself (socketPermitted): 4003 with
 * reason PERMISSION_DENIED on 'deny', 1011 on 'unavailable'.
 */
export async function checkPermission(
  cfg: { mode: EnforcementMode; apiInternalUrl: string; internalSecret: string; timeoutMs?: number },
  check: {
    user_id: string;
    org_id: string | null;
    permission_id: string;
    route_path?: string | null;
    source?: string | null;
    /** Scope of the API key the caller authenticated with; null for a session or device token. */
    api_key_scope?: string | null;
    /** Lowest org role allowed, checked in every mode (see above). */
    min_role?: OrgRole;
    /** The caller's role in org_id; read only with min_role. */
    role?: string | null;
    /** A SuperUser passes min_role. */
    is_superuser?: boolean | null;
  },
): Promise<PermissionCheckOutcome> {
  if (check.min_role && !hasOrgRole({ role: check.role, is_superuser: check.is_superuser }, check.min_role)) {
    return 'deny';
  }
  if (cfg.mode === 'off') return 'allow';
  const outcome = await callDualRead(cfg, {
    user_id: check.user_id,
    permission_id: check.permission_id,
    scope: { org_id: check.org_id, project_id: null },
    route_method: 'GET',
    route_path: check.route_path ?? null,
    source: check.source ?? null,
    api_key_scope: check.api_key_scope ?? null,
  });
  if (cfg.mode !== 'on') return 'allow';
  if (outcome.kind === 'unavailable') return 'unavailable';
  return outcome.decision === 'allow' ? 'allow' : 'deny';
}

/**
 * Close code and reason for a socket whose permission check denied it.
 * 4003 is the suite's "not allowed here" close code (WS_CLOSE in
 * @bigbluebam/shared); the reason tells a client which case it is:
 * PERMISSION_DENIED (the role lacks the permission in an org the user does
 * belong to) versus NOT_A_MEMBER (the org is unavailable).
 */
export const SOCKET_PERMISSION_DENIED = { code: 4003, reason: 'PERMISSION_DENIED' } as const;
/** Close code and reason when the permission check could not be completed. */
export const SOCKET_PERMISSION_UNAVAILABLE = { code: 1011, reason: PERMISSION_CHECK_UNAVAILABLE } as const;

/**
 * checkPermission, then close the socket unless it is allowed: 4003
 * PERMISSION_DENIED on deny, 1011 PERMISSION_CHECK_UNAVAILABLE when the
 * resolver did not answer in 'on' mode. Returns true when the socket may go
 * on. beforeClose runs just before a refusal closes the socket (a Yjs
 * socket sends its auth-denied frame there).
 */
export async function socketPermitted(
  socket: { close(code: number, reason: string): void },
  cfg: Parameters<typeof checkPermission>[0],
  check: Parameters<typeof checkPermission>[1],
  beforeClose?: () => void,
): Promise<boolean> {
  let outcome: PermissionCheckOutcome;
  try {
    outcome = await checkPermission(cfg, check);
  } catch {
    // callDualRead never throws; this guards a future change.
    outcome = cfg.mode === 'on' ? 'unavailable' : 'allow';
  }
  if (outcome === 'allow') return true;
  const close = outcome === 'deny' ? SOCKET_PERMISSION_DENIED : SOCKET_PERMISSION_UNAVAILABLE;
  beforeClose?.();
  socket.close(close.code, close.reason);
  return false;
}

export interface ResolverSelfCheckResult {
  ok: boolean;
  problem?: 'missing_secret' | 'secret_rejected' | 'unreachable' | 'unexpected_status';
  status?: number;
  err?: unknown;
}

/**
 * Startup probe: can this service reach the resolver, and does the api
 * accept its internal secret? Posts a check for the all-zero user id; the
 * api authenticates the secret first, then answers 404 (no such user)
 * without running the resolver or writing a telemetry row. 2xx, 400 and
 * 404 therefore all prove reachability plus a valid secret.
 */
export async function checkResolverReachable(cfg: {
  apiInternalUrl: string;
  internalSecret: string;
  timeoutMs?: number;
}): Promise<ResolverSelfCheckResult> {
  if (!cfg.internalSecret) return { ok: false, problem: 'missing_secret' };
  try {
    const res = await fetch(dualReadUrl(cfg.apiInternalUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': cfg.internalSecret,
      },
      body: JSON.stringify({
        user_id: SELF_CHECK_USER_ID,
        permission_id: 'platform.permissions.self_check',
        agent_policy_decision: 'allow',
        scope: { org_id: null, project_id: null },
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_RESOLVER_TIMEOUT_MS),
    });
    if (res.status === 401) return { ok: false, problem: 'secret_rejected', status: 401 };
    if (res.ok) return { ok: true, status: res.status };
    if (res.status === 400 || res.status === 404) {
      // Only the api's own answers count. A 404 from something else at
      // that URL (a proxy, the wrong service) means the URL is wrong.
      let code: unknown;
      try {
        code = ((await res.json()) as { error?: { code?: unknown } })?.error?.code;
      } catch {
        code = undefined;
      }
      if (code === 'USER_NOT_FOUND' || code === 'VALIDATION_ERROR') {
        return { ok: true, status: res.status };
      }
    }
    return { ok: false, problem: 'unexpected_status', status: res.status };
  } catch (err) {
    return { ok: false, problem: 'unreachable', err };
  }
}

/** Logs the self-check result: an error line when the resolver is not usable, info otherwise. */
export function logResolverSelfCheck(
  logger: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void },
  result: ResolverSelfCheckResult,
  context: { mode: EnforcementMode; apiInternalUrl: string; service?: string },
): void {
  if (result.ok) {
    logger.info(
      { event: 'permissions.resolver_self_check', ok: true, mode: context.mode, service: context.service },
      'permissions: resolver reachable and internal secret accepted',
    );
    return;
  }
  const hint =
    result.problem === 'missing_secret'
      ? 'INTERNAL_SERVICE_SECRET is not set on this service'
      : result.problem === 'secret_rejected'
        ? 'the api rejected INTERNAL_SERVICE_SECRET; it must match the api value'
        : result.problem === 'unreachable'
          ? 'the api could not be reached; check BBB_API_INTERNAL_URL'
          : `the api answered HTTP ${result.status ?? '?'}`;
  const effect =
    context.mode === 'on'
      ? 'every permission-gated request will be refused with 503 PERMISSION_CHECK_UNAVAILABLE until this is fixed'
      : 'warn-mode measurements from this service will be missing until this is fixed';
  logger.error(
    {
      event: 'permissions.resolver_self_check',
      ok: false,
      problem: result.problem,
      status: result.status,
      err: result.err,
      mode: context.mode,
      api_internal_url: context.apiInternalUrl,
      service: context.service,
    },
    `PERMISSIONS RESOLVER SELF-CHECK FAILED: ${hint}; ${effect}`,
  );
}

export const httpPermissionsPlugin = fp<HttpPermissionsPluginOptions>(
  async (fastify: FastifyInstance, opts) => {
    if (opts.mode === 'off') {
      fastify.decorate('requireCan', (_permissionId: string) => {
        return async (_request: FastifyRequest, _reply: FastifyReply) => {
          // no-op
        };
      });
      fastify.decorate(
        'checkPermission',
        async (request: FastifyRequest, _permissionId: string, check?: CheckPermissionOptions): Promise<PermissionCheck> =>
          belowMinRole(request, check) ? 'deny' : 'allow',
      );
      fastify.decorate('canResolve', async () => true);
      return;
    }

    const serviceName =
      opts.serviceName ??
      ((fastify.log as unknown as { bindings?: () => Record<string, unknown> }).bindings?.()?.service as
        | string
        | undefined);
    const resolverCfg = {
      apiInternalUrl: opts.apiInternalUrl,
      internalSecret: opts.internalSecret,
      timeoutMs: opts.timeoutMs,
    };

    const runSelfCheck = opts.selfCheck ?? process.env.NODE_ENV !== 'test';
    if (runSelfCheck) {
      fastify.addHook('onReady', async () => {
        // Not awaited: a slow or absent api must not delay this service's
        // startup. The result lands in the log a moment later.
        void checkResolverReachable(resolverCfg)
          .then((result) =>
            logResolverSelfCheck(fastify.log, result, {
              mode: opts.mode,
              apiInternalUrl: opts.apiInternalUrl,
              service: serviceName,
            }),
          )
          .catch((err) => fastify.log.error({ err }, 'permissions: resolver self-check crashed'));
      });
    }

    // The one place this plugin decides a check. requireCan turns the answer
    // into a reply; checkPermission hands it to callers that cannot reply
    // (WebSocket handlers, which close the socket instead).
    const decide = async (request: FastifyRequest, permissionId: string): Promise<PermissionCheck> => {
      let outcome: ResolverOutcome;
      try {
        const caller = opts.getCaller(request);
        // Unauthenticated → can't resolve. In 'on' mode the legacy
        // requireAuth gate should have already rejected; if it didn't,
        // fail closed.
        if (!caller.user_id) return opts.mode === 'on' ? 'unauthenticated' : 'allow';
        const scope = {
          org_id: caller.org_id ?? null,
          project_id: opts.getProjectId ? opts.getProjectId(request) : null,
        };
        const route = routeOf(request);
        outcome = await callDualRead(resolverCfg, {
          user_id: caller.user_id,
          permission_id: permissionId,
          scope,
          route_method: route.method,
          route_path: route.path,
          source: serviceName ?? null,
          api_key_scope: caller.api_key_scope ?? null,
        });
      } catch (err) {
        outcome = { kind: 'unavailable', reason: 'unreachable', err };
      }

      if (outcome.kind === 'unavailable') {
        const logObj = {
          event: 'permissions.check_unavailable',
          permission_id: permissionId,
          reason: outcome.reason,
          status: outcome.status,
          err: outcome.err,
        };
        if (opts.mode === 'on') {
          request.log.error(logObj, 'permissions: resolver did not answer; request refused');
          return 'unavailable';
        }
        request.log.warn(logObj, 'permissions: resolver did not answer; continuing (warn mode)');
        return 'allow';
      }

      if (opts.mode === 'warn') return 'allow'; // resolver call already recorded divergence
      return outcome.decision === 'deny' ? 'deny' : 'allow';
    };

    fastify.decorate(
      'checkPermission',
      async (request: FastifyRequest, permissionId: string, check?: CheckPermissionOptions): Promise<PermissionCheck> =>
        belowMinRole(request, check) ? 'deny' : decide(request, permissionId),
    );

    fastify.decorate(
      'requireCan',
      (permissionId: string) =>
        async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
          const check = await decide(request, permissionId);
          if (check === 'unauthenticated') {
            return reply.code(401).send({
              error: { code: 'UNAUTHENTICATED', message: 'Authentication required.' },
            });
          }
          if (check === 'unavailable') return sendCheckUnavailable(request, reply, permissionId);
          if (check === 'deny') {
            // Return the reply so Fastify knows the response is done; otherwise
            // a stray FST_ERR_REP_ALREADY_SENT warning fires when the route's
            // own handler runs after this preHandler.
            return reply.code(403).send({
              error: {
                code: 'PERMISSION_DENIED',
                message: `Permission denied: ${permissionId}`,
                details: [{ permission_id: permissionId }],
              },
            });
          }
        },
    );

    fastify.decorate(
      'canResolve',
      async (
        _request: FastifyRequest,
        _permissionId: string,
        _scope?: PermissionScope,
      ): Promise<boolean> => {
        // The HTTP plugin doesn't expose a synchronous probe today. Callers
        // that need this can either issue a full requireCan check or query
        // the api directly. For Wave D satellites this isn't on a hot path.
        return true;
      },
    );
  },
  {
    name: '@bigbluebam/permissions:http',
    fastify: '5.x',
  },
);

/** Telemetry-only wrapper for routes that had no legacy gate.
 *  Wave E.E note: dualReadGate has been removed — Waves E.A/E.B replaced
 *  every call site with bare `fastify.requireCan(...)`. */
export function shadowOnly(permission: string): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async function shadowHandler(request: FastifyRequest, _reply: FastifyReply) {
    request.legacyPermissionDecision = 'allow';
    const fi = request.server as FastifyInstance;
    // Telemetry only — must NEVER block the request. The previous
    // implementation delegated to requireCan(), whose deny path SENDS a
    // 403 reply (it does not throw), so every "shadow" gate silently
    // became enforcing for any permission the matrix resolves to deny
    // (e.g. bam.org_member.list for plain members → empty DM rosters).
    // canResolve is the pure decision probe: it never touches the reply.
    if (typeof fi.canResolve !== 'function') return;
    try {
      const allowed = await fi.canResolve(request, permission);
      if (!allowed) {
        request.log.warn(
          { permission },
          'shadowOnly: resolver would deny (telemetry only, not enforced)',
        );
      }
    } catch (err) {
      request.log.warn({ err, permission }, 'shadowOnly: resolver threw');
    }
  };
}
