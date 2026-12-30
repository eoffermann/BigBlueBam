import type { FastifyInstance } from 'fastify';
import { eq, and, inArray, isNull, desc, ne, count } from 'drizzle-orm';
import { z } from 'zod';
import { randomBytes } from 'crypto';
import argon2 from 'argon2';
import { db } from '../db/index.js';
import { users } from '../db/schema/users.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { agentPolicies } from '../db/schema/agent-policies.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { requireAuth, requireScope, requireWebSession } from '../plugins/auth.js';
import { apiKeyStorageFields, isApiKeyUsable, rotatedPredecessorExpiry } from '@bigbluebam/shared';
import { deleteExpiredPredecessors } from '../lib/api-key-lookup.js';
import {
  getOrgPermissions,
  isOrgPrivileged,
  orgMemberSettingApplies,
  orgRoleWithin,
  type OrgPermissions,
} from '../services/org-permissions.js';
import { resolveUserOrgRole, setUserOrgRole } from '../services/role-resolver.js';
import { isOrgMember } from '../services/org-membership.js';
import { disableAccountValues } from '../services/account-disable.js';
import * as orgService from '../services/org.service.js';
import { shadowOnly } from '../middleware/dual-read.js';
import { env } from '../env.js';
import { RUN_CREDENTIAL_KEY_NAME } from '../lib/run-credential-name.js';

/**
 * Service-account REST routes.
 *
 *   GET    /auth/service-accounts                  (list caller-visible service accounts)
 *   POST   /auth/service-accounts                  (mint a new one + return key ONCE)
 *   DELETE /auth/service-accounts/:id              (soft-disable: user + policy + key)
 *
 * Delegation model: the same gate that governs POST /auth/api-keys governs
 * this route. A caller that can mint themselves a `bbam_` key with scope X
 * can mint a `bbam_svc_` key with scope X attached to a locked service-
 * account user they "own" (created_by = caller). Admin-scope agents still
 * require org owner or SuperUser, api-key callers are capped at their own
 * api_key_scope, members are gated by org-level members_can_create_api_keys
 * + allowed_api_key_scopes, and viewers and guests cannot create service
 * accounts at all.
 *
 * Org role: the creator picks the account's org role (`role`, default
 * member). It is never above the creator's own org role, and an admin-role
 * account needs an org owner or a SuperUser.
 *
 * Tools: the agent's allowed_tools is freeform and stored as-is. Runtime
 * enforcement happens at tool-call time (the tool's own role/scope gate).
 * The UI field is advisory.
 */

const SCOPE_HIERARCHY = ['read', 'read_write', 'admin'] as const;

/** Most active (not disabled) service accounts one org may hold. */
export const MAX_SERVICE_ACCOUNTS_PER_ORG = 100;

/** Org roles a service account may be given. Never owner. */
const SERVICE_ACCOUNT_ROLES = ['viewer', 'member', 'admin'] as const;

const createSchema = z.object({
  name: z.string().min(1).max(100),
  scope: z.enum(['read', 'read_write', 'admin']).default('read_write'),
  /**
   * The org role the account acts with. Defaults to member. It may not be
   * above the creator's own org role, and admin needs an org owner (or a
   * SuperUser), like admin-scope keys.
   */
  role: z.enum(SERVICE_ACCOUNT_ROLES).default('member'),
  allowed_tools: z.array(z.string().min(1).max(200)).max(512).optional(),
  project_ids: z.array(z.string().uuid()).max(100).optional(),
});

/**
 * What a creator who is not an org admin, owner or SuperUser may hold in a
 * service account: only the member role creates them (and only while
 * members_can_create_api_keys is on), the account's org role is at or below
 * the creator's, and its key scope is one the org allows members (never
 * admin). Checked when the account is created and again on every key
 * rotation, so a creator whose own role or org settings have since changed
 * cannot mint a fresh key beyond what they could create today.
 * Returns null when the creator is within the limits.
 */
function memberCreatorLimit(
  callerRole: string,
  perms: OrgPermissions,
  accountRole: string | null,
  scope: string,
): { code: string; message: string } | null {
  if (!orgMemberSettingApplies(callerRole)) {
    return {
      code: 'FORBIDDEN',
      message: 'Your role in this organization does not allow creating service accounts.',
    };
  }
  if (!accountRole || !orgRoleWithin(accountRole, callerRole)) {
    return {
      code: 'SERVICE_ACCOUNT_ROLE_NOT_ALLOWED',
      message: 'A service account cannot have a role above your own.',
    };
  }
  if (!perms.members_can_create_api_keys) {
    return {
      code: 'FORBIDDEN',
      message: 'Your organization does not allow members to create API keys or service accounts.',
    };
  }
  const allowed = perms.allowed_api_key_scopes || ['read', 'read_write'];
  if (scope === 'admin' || !allowed.includes(scope)) {
    return {
      code: 'FORBIDDEN',
      message: `Scope '${scope}' is not allowed for your role in this organization.`,
    };
  }
  return null;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

export default async function serviceAccountRoutes(fastify: FastifyInstance) {
  // ────────────────────────────────────────────────────────────────────
  // GET /auth/service-accounts
  // ────────────────────────────────────────────────────────────────────
  fastify.get(
    '/auth/service-accounts',
    { preHandler: [requireAuth, shadowOnly('bam.auth_service_account.list')] },
    async (request, reply) => {
      const caller = request.user!;
      const orgId = caller.active_org_id;
      const canSeeAll = caller.is_superuser || isOrgPrivileged(caller.role);

      // Base rows: all service-kind users the active org owns (users.org_id
      // is the org that created the service account, not membership). A
      // removed one stays listed so the org can still delete it.
      const rows = await db
        .select({
          id: users.id,
          display_name: users.display_name,
          email: users.email,
          created_at: users.created_at,
          created_by: users.created_by,
          disabled_at: users.disabled_at,
        })
        .from(users)
        .where(
          and(
            eq(users.org_id, orgId),
            eq(users.kind, 'service'),
            canSeeAll ? undefined : eq(users.created_by, caller.id),
          ),
        );

      if (rows.length === 0) {
        return reply.send({ data: [] });
      }

      const userIds = rows.map((r) => r.id);

      const keyRows = await db
        .select({
          user_id: apiKeys.user_id,
          id: apiKeys.id,
          name: apiKeys.name,
          key_prefix: apiKeys.key_prefix,
          scope: apiKeys.scope,
          project_ids: apiKeys.project_ids,
          created_at: apiKeys.created_at,
          last_used_at: apiKeys.last_used_at,
          rotated_at: apiKeys.rotated_at,
        })
        .from(apiKeys)
        // A service account that owns a Bolt automation also holds short-lived
        // run credentials; they are not its own keys.
        .where(and(inArray(apiKeys.user_id, userIds), ne(apiKeys.name, RUN_CREDENTIAL_KEY_NAME)));

      const policyRows = await db
        .select({
          agent_user_id: agentPolicies.agent_user_id,
          enabled: agentPolicies.enabled,
          allowed_tools: agentPolicies.allowed_tools,
        })
        .from(agentPolicies)
        .where(inArray(agentPolicies.agent_user_id, userIds));

      // Creator display names, one query for the creator_ids we actually need.
      const creatorIds = Array.from(
        new Set(rows.map((r) => r.created_by).filter((v): v is string => v !== null)),
      );
      const creators = creatorIds.length
        ? await db
            .select({ id: users.id, display_name: users.display_name })
            .from(users)
            .where(inArray(users.id, creatorIds))
        : [];
      const creatorMap = new Map(creators.map((c) => [c.id, c.display_name]));

      const data = rows.map((r) => {
        const keys = keyRows.filter((k) => k.user_id === r.id);
        const activeKey = keys.find((k) => k.rotated_at === null) ?? keys[0];
        const policy = policyRows.find((p) => p.agent_user_id === r.id);
        return {
          id: r.id,
          name: r.display_name,
          email: r.email,
          created_at: r.created_at,
          disabled_at: r.disabled_at,
          created_by: r.created_by
            ? { id: r.created_by, display_name: creatorMap.get(r.created_by) ?? null }
            : null,
          policy: policy
            ? {
                enabled: policy.enabled,
                allowed_tool_count: (policy.allowed_tools as string[]).length,
              }
            : null,
          api_key: activeKey
            ? {
                id: activeKey.id,
                name: activeKey.name,
                key_hint: `${activeKey.key_prefix}...`,
                scope: activeKey.scope,
                project_ids: activeKey.project_ids,
                last_used_at: activeKey.last_used_at,
                rotated_at: activeKey.rotated_at,
              }
            : null,
        };
      });

      return reply.send({ data });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // POST /auth/service-accounts
  // Minting credentials is account security: a web session or an 'admin' key.
  // ────────────────────────────────────────────────────────────────────
  fastify.post(
    '/auth/service-accounts',
    { preHandler: [requireAuth, requireWebSession, requireScope('admin'), fastify.requireCan('bam.auth_service_account.create')] },
    async (request, reply) => {
      const parsed = createSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid service-account create payload',
            details: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              issue: i.message,
            })),
            request_id: request.id,
          },
        });
      }
      const body = parsed.data;
      const caller = request.user!;

      // The read-only viewer role and guests do not create service accounts;
      // members_can_create_api_keys only ever applies to members.
      if (!caller.is_superuser && !isOrgPrivileged(caller.role) && !orgMemberSettingApplies(caller.role)) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Your role in this organization does not allow creating service accounts.',
            details: [],
            request_id: request.id,
          },
        });
      }

      // The account's org role: never above the creator's own role, and
      // admin only from an owner or a SuperUser.
      if (!caller.is_superuser) {
        const tooHigh =
          !orgRoleWithin(body.role, caller.role) ||
          (body.role === 'admin' && caller.role !== 'owner');
        if (tooHigh) {
          return reply.status(403).send({
            error: {
              code: 'SERVICE_ACCOUNT_ROLE_NOT_ALLOWED',
              message:
                body.role === 'admin'
                  ? 'Admin-role service accounts can only be created by an organization owner.'
                  : 'A service account cannot have a role above your own.',
              details: [{ field: 'role', issue: 'above_creator_role' }],
              request_id: request.id,
            },
          });
        }
      }

      // Delegation gates — mirror api-key.routes.ts.
      if (body.scope === 'admin' && !caller.is_superuser && caller.role !== 'owner') {
        return reply.status(403).send({
          error: {
            code: 'ADMIN_SCOPE_OWNER_ONLY',
            message: 'Admin-scope service accounts can only be created by an organization owner.',
            details: [],
            request_id: request.id,
          },
        });
      }

      if (caller.api_key_scope !== null) {
        const callerLevel = SCOPE_HIERARCHY.indexOf(
          caller.api_key_scope as (typeof SCOPE_HIERARCHY)[number],
        );
        const requestedLevel = SCOPE_HIERARCHY.indexOf(body.scope);
        if (callerLevel < 0 || requestedLevel > callerLevel) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: `Cannot create service account with '${body.scope}' scope — your API key only has '${caller.api_key_scope}' scope.`,
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      if (!caller.is_superuser && !isOrgPrivileged(caller.role)) {
        const org = await orgService.getOrganizationCached(fastify.redis, caller.active_org_id);
        const perms = getOrgPermissions(org?.settings as Record<string, unknown> | null);
        const limit = memberCreatorLimit(caller.role, perms, body.role, body.scope);
        if (limit) {
          return reply.status(403).send({
            error: { ...limit, details: [], request_id: request.id },
          });
        }
      }

      // A service account can only be restricted to projects in this org.
      if (body.project_ids && body.project_ids.length > 0) {
        const bad = await orgService.findCrossOrgProjects(caller.active_org_id, body.project_ids);
        if (bad.length > 0) {
          return reply.status(400).send({
            error: {
              code: 'CROSS_ORG_PROJECT',
              message: `Project(s) not in current org: ${bad.join(', ')}`,
              details: bad.map(() => ({ field: 'project_ids', issue: 'not_in_org' })),
              request_id: request.id,
            },
          });
        }
      }

      const [{ value: activeCount } = { value: 0 }] = await db
        .select({ value: count() })
        .from(users)
        .where(and(eq(users.org_id, caller.active_org_id), eq(users.kind, 'service'), isNull(users.disabled_at)));
      if (Number(activeCount) >= MAX_SERVICE_ACCOUNTS_PER_ORG) {
        return reply.status(409).send({
          error: {
            code: 'SERVICE_ACCOUNT_LIMIT',
            message: `This organization already has ${MAX_SERVICE_ACCOUNTS_PER_ORG} active service accounts. Revoke one before creating another.`,
            details: [],
            request_id: request.id,
          },
        });
      }

      // Build a deterministic-ish email so the UI can show who each account
      // is (svc+<slug>-<org-id-prefix>@system.local). A short random suffix
      // prevents name collisions inside the same org.
      const safeSlug = slugify(body.name) || 'agent';
      const orgPrefix = caller.active_org_id.slice(0, 8);
      const rand = randomBytes(3).toString('hex');
      const email = `svc+${safeSlug}-${orgPrefix}-${rand}@system.local`;

      const lockedPassword = randomBytes(32).toString('base64url');
      const passwordHash = await argon2.hash(lockedPassword);

      const randomToken = randomBytes(32).toString('base64url');
      const fullToken = `bbam_svc_${randomToken}`;
      // Every svc token shares the 'bbam_svc' prefix; key_lookup is what
      // finds this one row.
      const { key_prefix: prefix, key_lookup: keyLookup } = await apiKeyStorageFields(fullToken);
      const keyHash = await argon2.hash(fullToken);

      const result = await db.transaction(async (tx) => {
        const [svc] = await tx
          .insert(users)
          .values({
            org_id: caller.active_org_id,
            email,
            display_name: body.name,
            password_hash: passwordHash,
            is_superuser: false,
            kind: 'service',
            created_by: caller.id,
          })
          .returning();

        await tx.insert(organizationMemberships).values({
          user_id: svc!.id,
          org_id: caller.active_org_id,
          is_default: true,
        });
        // Wave E.F: role lives in account_group_memberships.
        await setUserOrgRole(svc!.id, caller.active_org_id, body.role, { grantedBy: caller.id }, tx);

        await tx.insert(agentPolicies).values({
          agent_user_id: svc!.id,
          org_id: caller.active_org_id,
          enabled: true,
          allowed_tools: body.allowed_tools ?? ['*'],
          channel_subscriptions: [],
          updated_by: caller.id,
        });

        const [key] = await tx
          .insert(apiKeys)
          .values({
            user_id: svc!.id,
            org_id: caller.active_org_id,
            name: `${body.name} (service account)`,
            key_hash: keyHash,
            key_prefix: prefix,
            key_lookup: keyLookup,
            scope: body.scope,
            project_ids: body.project_ids ?? null,
            expires_at: null,
          })
          .returning();

        return { user: svc!, key: key! };
      });

      return reply.status(201).send({
        data: {
          id: result.user.id,
          name: result.user.display_name,
          email: result.user.email,
          created_at: result.user.created_at,
          role: body.role,
          api_key: {
            id: result.key.id,
            name: result.key.name,
            key: fullToken,
            key_prefix: prefix,
            scope: result.key.scope,
            project_ids: result.key.project_ids,
          },
          policy: {
            enabled: true,
            allowed_tools: body.allowed_tools ?? ['*'],
          },
        },
      });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // POST /auth/service-accounts/:id/rotate
  // Rotates the active key for a service account. The key is owned by the
  // service-account *user*, not the human admin clicking the button, so the
  // user-scoped POST /auth/api-keys/:id/rotate matched zero rows and 404'd
  // (#24). This is service-account-aware: it gates on the SAME authority as
  // create/revoke (creator, org admin/owner, or SuperUser) and returns the
  // new plaintext token once, plus the grace expiry.
  // ────────────────────────────────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>(
    '/auth/service-accounts/:id/rotate',
    {
      preHandler: [requireAuth, requireWebSession, requireScope('admin'), fastify.requireCan('bam.auth_service_account.create')],
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const caller = request.user!;

      const [svc] = await db
        .select({
          id: users.id,
          org_id: users.org_id,
          kind: users.kind,
          display_name: users.display_name,
          created_by: users.created_by,
        })
        .from(users)
        .where(eq(users.id, request.params.id))
        .limit(1);

      // users.org_id is the service account's owner org (the org that
      // created it). Minting a new key also needs a live membership there:
      // a service account removed from its org gets no new key. Deleting
      // one (below) stays open to the owner org so it can be cleaned up.
      if (
        !svc ||
        svc.kind !== 'service' ||
        svc.org_id !== caller.active_org_id ||
        !(await isOrgMember(svc.id, caller.active_org_id))
      ) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Service account not found', details: [], request_id: request.id },
        });
      }

      // Same gate as create/revoke: creator OR org admin/owner OR SuperUser.
      const canRotate =
        caller.is_superuser ||
        isOrgPrivileged(caller.role) ||
        svc.created_by === caller.id;
      if (!canRotate) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Only the creator or an org admin can rotate this service account key.',
            details: [],
            request_id: request.id,
          },
        });
      }

      const [existing] = await db
        .select()
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.user_id, svc.id),
            isNull(apiKeys.rotated_at),
            ne(apiKeys.name, RUN_CREDENTIAL_KEY_NAME),
          ),
        )
        .orderBy(desc(apiKeys.created_at))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'No active key found for this service account', details: [], request_id: request.id },
        });
      }

      const now = new Date();
      // Rotation never revives an expired key.
      if (!isApiKeyUsable(existing, now)) {
        return reply.status(409).send({
          error: {
            code: 'KEY_EXPIRED',
            message: 'This key has expired and cannot be rotated.',
            details: [],
            request_id: request.id,
          },
        });
      }

      // A creator who is not an org admin rotates only within the limits
      // they would have to create this account today: their current role,
      // the account's current org role, the key's scope and the org's
      // member settings. Org admins, owners and SuperUsers are not limited
      // here, as on revoke.
      if (!caller.is_superuser && !isOrgPrivileged(caller.role)) {
        const org = await orgService.getOrganizationCached(fastify.redis, caller.active_org_id);
        const perms = getOrgPermissions(org?.settings as Record<string, unknown> | null);
        const accountRole = await resolveUserOrgRole(svc.id, caller.active_org_id);
        const limit = memberCreatorLimit(caller.role, perms, accountRole, existing.scope);
        if (limit) {
          return reply.status(403).send({
            error: { ...limit, details: [], request_id: request.id },
          });
        }
      }

      // Mint the successor token (same bbam_svc_ shape as the create path).
      const randomToken = randomBytes(32).toString('base64url');
      const fullToken = `bbam_svc_${randomToken}`;
      const { key_prefix: prefix, key_lookup: keyLookup } = await apiKeyStorageFields(fullToken);
      const keyHash = await argon2.hash(fullToken);
      const graceExpires = new Date(now.getTime() + env.API_KEY_ROTATION_GRACE_MS);

      // Transactional swap: insert the successor, then stamp the predecessor
      // rotated_at + grace expiry so it keeps working during the grace window
      // and stops everywhere when the window ends (expires_at = grace end).
      const successor = await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(apiKeys)
          .values({
            user_id: existing.user_id,
            org_id: existing.org_id,
            name: existing.name,
            key_hash: keyHash,
            key_prefix: prefix,
            key_lookup: keyLookup,
            scope: existing.scope,
            project_ids: existing.project_ids,
            expires_at: existing.expires_at,
            predecessor_id: existing.id,
          })
          .returning();

        await tx
          .update(apiKeys)
          .set({
            rotated_at: now,
            rotation_grace_expires_at: graceExpires,
            expires_at: rotatedPredecessorExpiry(existing.expires_at, graceExpires),
          })
          .where(eq(apiKeys.id, existing.id));

        return inserted;
      });

      await deleteExpiredPredecessors(svc.id, now);

      return reply.status(201).send({
        data: {
          id: successor!.id,
          name: svc.display_name,
          key: fullToken,
          key_prefix: prefix,
          scope: successor!.scope,
          predecessor_grace_expires_at: graceExpires,
        },
      });
    },
  );

  // ────────────────────────────────────────────────────────────────────
  // DELETE /auth/service-accounts/:id  (soft-disable)
  // ────────────────────────────────────────────────────────────────────
  fastify.delete<{ Params: { id: string } }>(
    '/auth/service-accounts/:id',
    { preHandler: [requireAuth, requireScope('admin'), fastify.requireCan('bam.auth_service_account.delete')] },
    async (request, reply) => {
      const caller = request.user!;
      const [svc] = await db
        .select({
          id: users.id,
          org_id: users.org_id,
          kind: users.kind,
          created_by: users.created_by,
        })
        .from(users)
        .where(eq(users.id, request.params.id))
        .limit(1);

      if (!svc || svc.kind !== 'service') {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Service account not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      if (svc.org_id !== caller.active_org_id) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Service account not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Creator OR org admin/owner/SuperUser can revoke.
      const canRevoke =
        caller.is_superuser ||
        isOrgPrivileged(caller.role) ||
        svc.created_by === caller.id;
      if (!canRevoke) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Only the creator or an org admin can revoke this service account.',
            details: [],
            request_id: request.id,
          },
        });
      }

      const now = new Date();
      const redis = (fastify as unknown as { redis?: import('ioredis').Redis }).redis ?? null;

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set(
            disableAccountValues({
              callerUserId: caller.id,
              callerIsSuperuser: caller.is_superuser,
            }),
          )
          .where(eq(users.id, svc.id));

        await tx
          .update(agentPolicies)
          .set({ enabled: false, updated_at: now, updated_by: caller.id })
          .where(eq(agentPolicies.agent_user_id, svc.id));

        // Hard-delete the keys so the token can't authenticate even if the
        // caller-or-admin later flips is_active back on. Same behavior as
        // user-facing DELETE /auth/api-keys.
        await tx.delete(apiKeys).where(eq(apiKeys.user_id, svc.id));
      });

      if (redis) {
        try {
          await redis.publish('agent_policies:invalidate', svc.id);
        } catch {
          // Best-effort — Redis outage degrades to TTL-only cache expiry.
        }
      }

      return reply.status(204).send();
    },
  );
}

