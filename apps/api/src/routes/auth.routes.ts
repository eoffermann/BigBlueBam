import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DEVICE_PLATFORMS,
  registerSchema,
  bootstrapSchema,
  loginSchema,
  updateProfileSchema,
  membershipOrgRole,
} from '@bigbluebam/shared';
import * as deviceSessionService from '../services/device-session.service.js';
import type { DeviceInfo } from '../services/device-session.service.js';
import { buildAuthUser } from '../plugins/auth.js';
import { eq, and, isNull } from 'drizzle-orm';
import { z } from 'zod';
import * as authService from '../services/auth.service.js';
import * as orgService from '../services/org.service.js';
import * as passwordResetService from '../services/password-reset.service.js';
import {
  sendPasswordResetEmail,
  sendEmailVerificationEmail,
  sendEmailChangeNoticeEmail,
  sendSignupConfirmationEmail,
  isSmtpConfigured,
} from '../lib/email-queue.js';
import { randomBytes } from 'node:crypto';
import {
  initiateEmailChange,
  cancelEmailChange,
  findUserByEmail,
} from '../services/superuser-users.service.js';
import { computePermissionMatrix } from '../services/permissions.service.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { env } from '../env.js';
import { db } from '../db/index.js';
import { organizationMemberships } from '../db/schema/organization-memberships.js';
import { organizations } from '../db/schema/organizations.js';
import { users } from '../db/schema/users.js';
import { accountGroupMemberships, permissionGroups } from '../db/schema/permissions.js';
import { resolveMembershipRole } from '../services/role-resolver.js';
import { loginHistory } from '../db/schema/login-history.js';
import type { LoginFailureReason } from '../services/auth.service.js';
import {
  checkLockout,
  recordFailure,
  clearLockout,
  LOCKOUT_MESSAGE,
} from '../lib/login-lockout.js';
import { issueCsrfToken } from '../plugins/csrf.js';
import { isPublicSignupDisabled } from '../services/platform-settings.service.js';
import { invalidateBootstrapRequiredCache } from '../services/bootstrap-status.service.js';
import { checkBootstrapSetupToken } from '../lib/bootstrap-token.js';
import { isSetupTokenSpent, markSetupTokenSpent } from '../services/bootstrap-setup-token.service.js';
import { logSuperuserAction } from '../services/superuser-audit.service.js';

const tokenLoginSchema = loginSchema.extend({
  device_name: z.string().trim().min(1).max(100),
  platform: z.enum(DEVICE_PLATFORMS),
  app_id: z.string().trim().min(1).max(200).optional(),
});

/**
 * Route rate limit counted per signed-in account. @fastify/rate-limit runs
 * at onRequest by default, before the auth plugin's preHandler sets
 * request.user, so a user-id key there silently fell back to the client IP.
 * Running the limiter as a preHandler (after requireAuth in the route's
 * preHandler list) makes the per-account key real, and unauthenticated
 * requests are refused before they are counted.
 */
function perAccountRateLimit(max: number, timeWindow: string) {
  return {
    max,
    timeWindow,
    hook: 'preHandler' as const,
    keyGenerator: (req: FastifyRequest) => (req.user?.id ? `user:${req.user.id}` : req.ip),
  };
}

export default async function authRoutes(fastify: FastifyInstance) {
  const cookieOptions = {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'lax' as const,
    path: '/',
    domain: env.COOKIE_DOMAIN,
    maxAge: env.SESSION_TTL_SECONDS,
  };

  function truncateUA(ua: unknown): string | null {
    if (typeof ua !== 'string' || ua.length === 0) return null;
    return ua.length > 512 ? ua.slice(0, 512) : ua;
  }

  async function recordLoginAttempt(args: {
    userId: string | null;
    email: string;
    ipAddress: string | null;
    userAgent: string | null;
    success: boolean;
    failureReason: LoginFailureReason | null;
  }) {
    try {
      await db.insert(loginHistory).values({
        user_id: args.userId,
        email: args.email,
        ip_address: args.ipAddress,
        user_agent: args.userAgent,
        success: args.success,
        failure_reason: args.failureReason,
      });
    } catch (err) {
      fastify.log.warn({ err }, 'Failed to record login_history entry');
    }
  }

  fastify.post('/auth/bootstrap', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '5 minutes',
        keyGenerator: (req) => req.ip,
      },
    },
  }, async (request, reply) => {
    const data = bootstrapSchema.parse(request.body);
    const ipAddress = request.ip;
    const userAgent = truncateUA(request.headers['user-agent']);

    // First-run setup through the website needs the setup token the
    // operator got from the deploy script (BOOTSTRAP_TOKEN). Without a
    // configured token the endpoint stays closed; the first SuperUser is
    // then created with `cli create-admin`. While any real SuperUser exists
    // bootstrap() refuses with 409, and a token that has already created a
    // SuperUser is refused for good (bootstrap-setup-token.service).
    let setupCheck: ReturnType<typeof checkBootstrapSetupToken> | 'spent' =
      checkBootstrapSetupToken(env.BOOTSTRAP_TOKEN, data.setup_token);
    if (setupCheck === 'ok' && (await isSetupTokenSpent(env.BOOTSTRAP_TOKEN!))) {
      setupCheck = 'spent';
    }
    if (setupCheck !== 'ok') {
      request.log.warn(
        { event: 'auth.bootstrap_refused', reason: setupCheck, ip: ipAddress },
        'First-run bootstrap refused',
      );
      return reply.status(403).send({
        error: {
          code:
            setupCheck === 'not_configured'
              ? 'BOOTSTRAP_NOT_ENABLED'
              : setupCheck === 'spent'
                ? 'SETUP_TOKEN_USED'
                : 'INVALID_SETUP_TOKEN',
          message:
            setupCheck === 'not_configured'
              ? 'First-run setup through the website is not enabled on this server. ' +
                'Create the first SuperUser with the command-line tool (cli create-admin), ' +
                'or set BOOTSTRAP_TOKEN on the api service and use the setup link.'
              : setupCheck === 'spent'
                ? 'This setup link has already been used. Create a SuperUser with the ' +
                  'command-line tool (cli create-admin), or set a new BOOTSTRAP_TOKEN on the api service.'
                : 'The setup token is missing or does not match. Use the setup link printed by the deploy script.',
          details: [],
          request_id: request.id,
        },
      });
    }

    try {
      const result = await authService.bootstrap(data, { ipAddress, userAgent });

      invalidateBootstrapRequiredCache();

      // A failure here leaves the token usable only while no SuperUser
      // exists (bootstrap() still answers 409), so it is logged, not fatal.
      try {
        await markSetupTokenSpent(env.BOOTSTRAP_TOKEN!, result.user.id);
      } catch (err) {
        request.log.error({ err }, 'could not record the setup token as used');
      }

      reply.setCookie('session', result.session.id, cookieOptions);
      issueCsrfToken(reply);

      await recordLoginAttempt({
        userId: result.user.id,
        email: data.email.toLowerCase(),
        ipAddress,
        userAgent,
        success: true,
        failureReason: null,
      });

      await logSuperuserAction({
        superuserId: result.user.id,
        action: 'bootstrap_create',
        targetType: 'user',
        targetId: result.user.id,
        details: {
          org_id: result.org.id,
          org_slug: result.org.slug,
        },
        ipAddress,
        userAgent: userAgent ?? undefined,
      });

      return reply.status(201).send({
        data: {
          user: {
            id: result.user.id,
            email: result.user.email,
            display_name: result.user.display_name,
            // Bootstrap mints the first SuperUser as the owner of the new org.
            role: 'owner',
            org_id: result.user.org_id,
            is_superuser: result.user.is_superuser,
            active_org_id: result.user.org_id,
          },
          organization: {
            id: result.org.id,
            name: result.org.name,
            slug: result.org.slug,
          },
        },
      });
    } catch (err) {
      if (err instanceof authService.BootstrapAlreadyCompleteError) {
        return reply.status(409).send({
          error: {
            code: 'ALREADY_BOOTSTRAPPED',
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
      }
      throw err;
    }
  });

  fastify.post('/auth/register', async (request, reply) => {
    // Platform-wide kill switch: SuperUsers can freeze public signup from
    // the superuser panel. Existing accounts continue to function; only
    // new-account creation is rejected.
    if (await isPublicSignupDisabled()) {
      return reply.status(403).send({
        error: {
          code: 'SIGNUP_DISABLED',
          message: 'Public signup is currently closed. Join the notify list to be invited.',
          request_id: request.id,
        },
      });
    }
    const data = registerSchema.parse(request.body);
    const ipAddress = request.ip;
    const userAgent = truncateUA(request.headers['user-agent']);
    const result = await authService.register(data, { ipAddress, userAgent });

    // The account starts unconfirmed. Mail the confirmation link; a failed
    // enqueue is not fatal (POST /auth/resend-verification sends a new one).
    let verificationEmailSent = false;
    try {
      verificationEmailSent = await sendSignupConfirmationEmail({
        to: result.user.email,
        token: result.verificationToken,
        userName: result.user.display_name || result.user.email,
      });
    } catch (err) {
      request.log.error({ err, user_id: result.user.id }, 'signup confirmation email enqueue threw');
    }

    reply.setCookie('session', result.session.id, cookieOptions);
    issueCsrfToken(reply);

    await recordLoginAttempt({
      userId: result.user.id,
      email: data.email.toLowerCase(),
      ipAddress,
      userAgent,
      success: true,
      failureReason: null,
    });

    return reply.status(201).send({
      data: {
        user: {
          id: result.user.id,
          email: result.user.email,
          display_name: result.user.display_name,
          // Register mints the new account as owner of the new org.
          role: 'owner',
          org_id: result.user.org_id,
          is_superuser: result.user.is_superuser,
          active_org_id: result.user.org_id,
          email_verified: false,
        },
        organization: {
          id: result.org.id,
          name: result.org.name,
          slug: result.org.slug,
        },
        verification_email_sent: verificationEmailSent,
      },
    });
  });

  // Send a new signup confirmation link to the signed-in account's own
  // address. Answers 200 with already_verified when there is nothing to
  // confirm. Rate-limited per account.
  fastify.post(
    '/auth/resend-verification',
    {
      preHandler: [requireAuth],
      config: { rateLimit: perAccountRateLimit(3, '15 minutes') },
    },
    async (request, reply) => {
      const user = request.user!;
      const result = await authService.reissueEmailVerificationToken(user.id);
      if (result.status === 'already_verified' || result.status === 'not_found') {
        return reply.send({
          data: { already_verified: true, email_sent: false, pending_email: null },
        });
      }
      if (result.status === 'change_pending') {
        // The current address is unconfirmed and a change is in flight: the
        // link that confirms the account is the one mailed to the new
        // address. Changing back to the current address cancels the change.
        return reply.send({
          data: { already_verified: false, email_sent: false, pending_email: result.pending_email },
        });
      }
      let emailSent = false;
      try {
        emailSent = await sendSignupConfirmationEmail({
          to: user.email,
          token: result.token,
          userName: user.display_name || user.email,
        });
      } catch (err) {
        request.log.error({ err, user_id: user.id }, 'resend confirmation email enqueue threw');
      }
      return reply.send({
        data: { already_verified: false, email_sent: emailSent, pending_email: null },
      });
    },
  );

  /**
   * Credential check shared by web login (cookie) and device login (Bearer
   * token): lockout, login history and the error envelope are identical.
   * Returns null when it has already sent the error reply.
   */
  async function credentialLogin(
    request: FastifyRequest,
    reply: FastifyReply,
    data: { email: string; password: string; totp_code?: string },
    device?: DeviceInfo,
  ): Promise<{ user: typeof users.$inferSelect; session: { id: string }; deviceToken?: string } | null> {
    const ipAddress = request.ip;
    const userAgent = truncateUA(request.headers['user-agent']);
    const emailLower = data.email.toLowerCase();

    // HB-57: short-circuit on lockout BEFORE any DB lookup or argon2.verify
    // so brute-force attackers can't burn CPU.
    if (await checkLockout(fastify.redis, data.email)) {
      await recordLoginAttempt({
        userId: null,
        email: emailLower,
        ipAddress,
        userAgent,
        success: false,
        failureReason: 'account_locked',
      });
      reply.status(429).send({
        error: {
          code: 'ACCOUNT_LOCKED',
          message: LOCKOUT_MESSAGE,
          details: [],
          request_id: request.id,
        },
      });
      return null;
    }

    try {
      const meta = { ipAddress, userAgent };
      const result = device
        ? await authService.login(data.email, data.password, data.totp_code, meta, device)
        : await authService.login(data.email, data.password, data.totp_code, meta);

      // Successful login — clear any accumulated failure counter.
      await clearLockout(fastify.redis, data.email);

      await recordLoginAttempt({
        userId: result.user.id,
        email: emailLower,
        ipAddress,
        userAgent,
        success: true,
        failureReason: null,
      });
      return result;
    } catch (err) {
      if (err instanceof authService.AuthError) {
        // HB-57: Count any auth failure (bad password, unknown user, disabled
        // account) against the lockout counter. The service's existing
        // timing-safe handling of unknown users stays intact because we
        // already called into it above.
        if (err.code === 'INVALID_CREDENTIALS') {
          await recordFailure(fastify.redis, data.email);
        }
        // Look up the user_id when we have a known user (invalid password /
        // disabled / unverified) so the history row is attributable. For
        // user_not_found we leave user_id null.
        let loggedUserId: string | null = null;
        if (err.failureReason && err.failureReason !== 'user_not_found') {
          try {
            const [u] = await db
              .select({ id: users.id })
              .from(users)
              .where(eq(users.email, data.email))
              .limit(1);
            loggedUserId = u?.id ?? null;
          } catch {
            // non-fatal
          }
        }
        await recordLoginAttempt({
          userId: loggedUserId,
          email: emailLower,
          ipAddress,
          userAgent,
          success: false,
          failureReason: err.failureReason ?? 'invalid_password',
        });
        reply.status(err.statusCode).send({
          error: {
            code: err.code,
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
        return null;
      }
      throw err;
    }
  }

  fastify.post('/auth/login', async (request, reply) => {
    const data = loginSchema.parse(request.body);
    const result = await credentialLogin(request, reply, data);
    if (!result) return reply;

    reply.setCookie('session', result.session.id, cookieOptions);
    issueCsrfToken(reply);

    // Wave E.F: role is resolved from the user's home-org group membership.
    const loginRole = (await resolveMembershipRole(result.user.id, result.user.org_id)) ?? 'guest';

    return reply.send({
      data: {
        user: {
          id: result.user.id,
          email: result.user.email,
          display_name: result.user.display_name,
          role: loginRole,
          org_id: result.user.org_id,
          is_superuser: result.user.is_superuser,
          active_org_id: result.user.org_id,
          // Identity fields the SPA gates on must be present on the login
          // user, not just on GET /auth/me. App computes `ftueRequired` and
          // the forced-password-change redirect straight from the store user
          // it sets from this response; omitting these made the FTUE tour
          // re-fire on every login (notification_prefs absent → ftue_completed
          // reads undefined → tour shown) even after the user skipped it.
          kind: result.user.kind,
          timezone: result.user.timezone,
          notification_prefs: result.user.notification_prefs,
          force_password_change: result.user.force_password_change,
          avatar_url: result.user.avatar_url,
        },
      },
    });
  });

  /**
   * Device (mobile) login: same credential checks as /auth/login, but returns
   * a Bearer token (shown once) instead of setting a cookie, plus the user,
   * orgs and active org so the app needs no second round trip.
   */
  fastify.post('/auth/token', async (request, reply) => {
    const data = tokenLoginSchema.parse(request.body);
    const result = await credentialLogin(request, reply, data, {
      device_name: data.device_name,
      platform: data.platform,
      app_id: data.app_id ?? null,
    });
    if (!result?.deviceToken) return reply;

    const session = result.session as { id: string; device_id: string; expires_at: Date };
    request.user = await buildAuthUser({ ...result.user, is_superuser: false }, null, request, null);
    request.authMethod = 'device';
    request.sessionId = session.id;
    request.deviceSession = { id: session.id, device_id: session.device_id, expires_at: session.expires_at };

    const [me, orgs] = await Promise.all([buildMePayload(request), listUserOrgs(result.user.id)]);
    return reply.send({
      data: {
        access_token: result.deviceToken,
        token_type: 'Bearer',
        expires_at: session.expires_at.toISOString(),
        device_id: session.device_id,
        user: me,
        orgs,
        active_org_id: request.user.active_org_id,
      },
    });
  });

  /** Sign out the current device: deletes its session (the token stops working). */
  fastify.delete('/auth/token', { preHandler: [requireAuth] }, async (request, reply) => {
    if (request.authMethod !== 'device' || !request.deviceSession) {
      return reply.status(400).send({
        error: {
          code: 'NOT_A_DEVICE_SESSION',
          message: 'This request is not authenticated with a device token',
          details: [],
          request_id: request.id,
        },
      });
    }
    await deviceSessionService.revokeDevice(request.user!.id, request.deviceSession.device_id);
    return reply.status(204).send();
  });

  fastify.get('/me/devices', { preHandler: [requireAuth] }, async (request, reply) => {
    const rows = await deviceSessionService.listDevices(request.user!.id);
    const current = request.deviceSession?.device_id ?? null;
    return reply.send({
      data: rows.map((r) => ({
        device_id: r.device_id,
        device_name: r.device_name,
        platform: r.platform,
        app_id: r.app_id,
        created_at: r.created_at.toISOString(),
        last_used_at: r.last_used_at ? r.last_used_at.toISOString() : null,
        expires_at: r.expires_at.toISOString(),
        current: r.device_id === current,
      })),
    });
  });

  fastify.delete<{ Params: { device_id: string } }>(
    '/me/devices/:device_id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsed = z.string().uuid().safeParse(request.params.device_id);
      const removed = parsed.success
        ? await deviceSessionService.revokeDevice(request.user!.id, parsed.data)
        : false;
      if (!removed) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Device not found',
            details: [],
            request_id: request.id,
          },
        });
      }
      return reply.status(204).send();
    },
  );

  fastify.post('/auth/logout', { preHandler: [requireAuth] }, async (request, reply) => {
    if (request.sessionId) {
      await authService.logout(request.sessionId);
    }

    reply.clearCookie('session', { path: '/' });
    reply.clearCookie('csrf_token', { path: '/' });

    return reply.send({ data: { success: true } });
  });

  // Open to project-restricted API keys: MCP clients identify the caller here.
  fastify.get('/auth/me', { preHandler: [requireAuth], config: { projectRestrictedKeyAllowed: true } }, async (request, reply) => {
    const me = await buildMePayload(request);
    if (!me) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'User not found',
          details: [],
          request_id: request.id,
        },
      });
    }
    return reply.send({ data: me });
  });

  /** The /auth/me user object for the authenticated request, or null if the user is gone. */
  async function buildMePayload(request: FastifyRequest) {
    const user = await authService.getUserById(request.user!.id);
    if (!user) return null;

    // Wave E.C: materialize the full per-action permission matrix and
    // ship it alongside the user payload so the frontend `useCan` hook
    // can answer "may I show this button?" without a per-call RPC.
    // Resolver runs over the cached PermissionContext; matrix itself is
    // cached at `perms:matrix:<user_id>:<org_id>` with the same 5-min TTL
    // and the same invalidation listener that clears the context cache.
    // Failures here are non-fatal — the hook deny-by-defaults until it
    // has a matrix, but the rest of /auth/me must not be blocked.
    let permissions: Record<string, boolean> = {};
    try {
      const matrix = await computePermissionMatrix(request);
      if (matrix) permissions = matrix;
    } catch (err) {
      request.log.warn(
        { err, user_id: request.user!.id },
        'computePermissionMatrix failed; serving /auth/me without permissions',
      );
    }

    return {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        // Resolved per-request role for the user's CURRENT active org (not
        // the legacy users.role which tracks the home org only). For
        // multi-org users this is the membership role in whichever org
        // they've switched into.
        role: request.user!.role,
        org_id: request.user!.org_id,
        active_org_id: request.user!.active_org_id,
        // The request's effective flag, not the DB column: a device session
        // acts without platform SuperUser powers, so clients must not show
        // SuperUser UI for it. Same value as the DB for web sessions.
        is_superuser: request.user!.is_superuser,
        // Actor kind (users.kind — migration 0127 / AGENTIC_TODO §10). Present
        // so callers like the MCP PolicyGate don't need a second round-trip to
        // /users/:id to decide "is this a human (skip policy check) or an
        // agent/service (run policy check)". A stale api image that didn't
        // return this field silently failed the gate as AGENT_DISABLED for
        // human callers; keeping it on /auth/me is load-bearing.
        kind: user.kind,
        // True when the user is a SuperUser viewing an org they are NOT a
        // native member of (via sessions.active_org_id). Used by the UI
        // to label confirm dialogs ("you will not be demoted") and show
        // the cross-org banner.
        is_superuser_viewing: request.user!.is_superuser_viewing,
        timezone: user.timezone,
        notification_prefs: user.notification_prefs,
        force_password_change: user.force_password_change,
        created_at: user.created_at.toISOString(),
        // Wave E.C: per-action permission matrix consumed by the
        // `useCan` hook in @bigbluebam/ui/use-can. Empty `{}` when the
        // resolver couldn't load (deny-by-default on the client).
        permissions,
    };
  }

  fastify.get('/auth/orgs', { preHandler: [requireAuth] }, async (request, reply) => {
    return reply.send({
      data: {
        active_org_id: request.user!.active_org_id,
        organizations: await listUserOrgs(request.user!.id),
      },
    });
  });

  /** The user's non-deleted org memberships, as /auth/orgs lists them. */
  async function listUserOrgs(userId: string) {
    // Wave E.F: role resolved via account_group_memberships → permission_groups.
    const memberships = await db
      .select({
        org_id: organizationMemberships.org_id,
        role: permissionGroups.legacy_role,
        group_id: accountGroupMemberships.group_id,
        is_default: organizationMemberships.is_default,
        joined_at: organizationMemberships.joined_at,
        org_name: organizations.name,
        org_slug: organizations.slug,
        org_logo_url: organizations.logo_url,
      })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizationMemberships.org_id, organizations.id))
      .leftJoin(
        accountGroupMemberships,
        and(
          eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
          eq(accountGroupMemberships.scope_type, 'org'),
          eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
        ),
      )
      .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
      // Hide soft-deleted orgs (migration 0191) from the org switcher.
      .where(and(eq(organizationMemberships.user_id, userId), isNull(organizations.deleted_at)));

    return memberships.map((m) => ({
      org_id: m.org_id,
      name: m.org_name,
      slug: m.org_slug,
      logo_url: m.org_logo_url,
      role: membershipOrgRole(m.group_id !== null, m.role),
      is_default: m.is_default,
      joined_at: m.joined_at.toISOString(),
    }));
  }

  fastify.post('/auth/switch-org', {
    preHandler: [requireAuth],
    config: { rateLimit: perAccountRateLimit(10, '1 minute') },
  }, async (request, reply) => {
    const bodySchema = z.object({ org_id: z.string().uuid() });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            issue: i.message,
          })),
          request_id: request.id,
        },
      });
    }

    const { org_id } = parsed.data;
    const userId = request.user!.id;

    // Verify the user is a member of the requested org. Wave E.F: role
    // is resolved via account_group_memberships → permission_groups.
    const [membership] = await db
      .select({
        org_id: organizationMemberships.org_id,
        role: permissionGroups.legacy_role,
        group_id: accountGroupMemberships.group_id,
        is_default: organizationMemberships.is_default,
        org_name: organizations.name,
        org_slug: organizations.slug,
      })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizationMemberships.org_id, organizations.id))
      .leftJoin(
        accountGroupMemberships,
        and(
          eq(accountGroupMemberships.user_id, organizationMemberships.user_id),
          eq(accountGroupMemberships.scope_type, 'org'),
          eq(accountGroupMemberships.scope_id, organizationMemberships.org_id),
        ),
      )
      .leftJoin(permissionGroups, eq(permissionGroups.id, accountGroupMemberships.group_id))
      .where(
        and(
          eq(organizationMemberships.user_id, userId),
          eq(organizationMemberships.org_id, org_id),
          isNull(organizations.deleted_at),
        ),
      )
      .limit(1);

    if (!membership) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: 'You are not a member of that organization',
          details: [],
          request_id: request.id,
        },
      });
    }

    // A device token keeps its token: record the org on the device session.
    // (Session fixation is not a concern for a Bearer token the client holds.)
    if (request.authMethod === 'device' && request.deviceSession) {
      await deviceSessionService.setDeviceActiveOrg(request.deviceSession.id, membership.org_id);
      return reply.send({
        data: {
          active_org_id: membership.org_id,
          organization: {
            id: membership.org_id,
            name: membership.org_name,
            slug: membership.org_slug,
          },
          role: membershipOrgRole(membership.group_id !== null, membership.role),
          is_default: membership.is_default,
          cache_bust: Date.now().toString(),
        },
      });
    }

    // Rotate the session: delete the old one and issue a new session ID.
    // This mitigates session fixation risks across org context changes.
    if (request.sessionId) {
      await authService.logout(request.sessionId);
    }
    const newSession = await authService.createSession(userId, {
      ipAddress: request.ip,
      userAgent: truncateUA(request.headers['user-agent']),
    });
    // Persist the chosen org on the new session so the auth plugin uses it
    // on subsequent requests. Without this the new session's active_org_id
    // is NULL and every request falls back to the user's default membership,
    // making the switch appear to have no effect.
    await authService.setSessionActiveOrgId(newSession.id, membership.org_id);
    reply.setCookie('session', newSession.id, cookieOptions);
    issueCsrfToken(reply);

    return reply.send({
      data: {
        active_org_id: membership.org_id,
        organization: {
          id: membership.org_id,
          name: membership.org_name,
          slug: membership.org_slug,
        },
        role: membershipOrgRole(membership.group_id !== null, membership.role),
        is_default: membership.is_default,
        cache_bust: Date.now().toString(),
      },
    });
  });

  // Account security: a web session or an 'admin' API key only.
  fastify.post('/auth/change-password', {
    preHandler: [requireAuth, requireScope('admin')],
    config: { rateLimit: perAccountRateLimit(5, '1 minute') },
  }, async (request, reply) => {
    const schema = z.object({
      current_password: z.string().min(1).max(200),
      new_password: z.string().min(12).max(200),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            issue: i.message,
          })),
          request_id: request.id,
        },
      });
    }

    try {
      await orgService.changeOwnPassword({
        userId: request.user!.id,
        currentPassword: parsed.data.current_password,
        newPassword: parsed.data.new_password,
        currentSessionId: request.sessionId ?? null,
      });
      request.log.info(
        {
          event: 'auth.password_changed',
          user_id: request.user!.id,
        },
        'User changed own password',
      );
      return reply.send({ data: { success: true } });
    } catch (err) {
      if (err instanceof orgService.InvalidCurrentPasswordError) {
        return reply.status(401).send({
          error: {
            code: 'INVALID_CREDENTIALS',
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
      }
      throw err;
    }
  });

  // ─── Public password-reset link flow (B3 Frndo Launch) ─────────────────
  //
  // Two endpoints:
  //   POST /auth/password-reset/request   → email a reset link (self-serve)
  //   POST /auth/password-reset/consume   → consume the link + set new pw
  //
  // The request endpoint is deliberately opaque: it returns 200 in every
  // case (even for unknown emails) so an attacker can't enumerate accounts.
  // It rate-limits per IP. The consume endpoint validates the token and
  // returns a stable error code (INVALID_TOKEN/EXPIRED/ALREADY_USED) so
  // the UI can show a useful message.

  fastify.post('/auth/password-reset/request', {
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '5 minutes',
        keyGenerator: (req) => req.ip,
      },
    },
  }, async (request, reply) => {
    const schema = z.object({ email: z.string().email().max(320) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            issue: i.message,
          })),
          request_id: request.id,
        },
      });
    }

    const normalized = parsed.data.email.toLowerCase().trim();
    const [user] = await db
      .select({ id: users.id, email: users.email, display_name: users.display_name })
      .from(users)
      .where(eq(users.email, normalized))
      .limit(1);

    // Opaque success: don't tell the caller whether the email exists.
    if (user) {
      const minted = await passwordResetService.mintToken({
        userId: user.id,
        createdBy: null,
        ipAddress: request.ip,
        purpose: 'reset',
      });
      const ttlMinutes = Math.max(
        1,
        Math.round((minted.expiresAt.getTime() - Date.now()) / 60_000),
      );
      try {
        await sendPasswordResetEmail({
          to: user.email,
          token: minted.token,
          userName: user.display_name || user.email,
          expiresInMinutes: ttlMinutes,
        });
      } catch (err) {
        request.log.error({ err, target_email: user.email }, 'forgot-password email enqueue threw');
      }
      request.log.info(
        { event: 'auth.password_reset_requested', user_id: user.id },
        'Password-reset link requested',
      );
    } else {
      request.log.info(
        { event: 'auth.password_reset_requested_unknown', email: normalized },
        'Password-reset requested for unknown email',
      );
    }

    return reply.send({
      data: {
        success: true,
        message:
          'If an account exists with that email, a password-reset link has been sent.',
        smtp_configured: await isSmtpConfigured(),
      },
    });
  });

  fastify.post('/auth/password-reset/consume', {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '5 minutes',
        keyGenerator: (req) => req.ip,
      },
    },
  }, async (request, reply) => {
    const schema = z.object({
      token: z.string().min(20).max(200),
      new_password: z.string().min(12).max(200),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            issue: i.message,
          })),
          request_id: request.id,
        },
      });
    }

    try {
      const result = await passwordResetService.consumeToken({
        token: parsed.data.token,
        newPassword: parsed.data.new_password,
      });
      request.log.info(
        {
          event: 'auth.password_reset_consumed',
          user_id: result.userId,
          purpose: result.purpose,
        },
        'Password reset link consumed',
      );
      return reply.send({
        data: {
          success: true,
          purpose: result.purpose,
          email: result.email,
          message:
            result.purpose === 'invite'
              ? 'Your password is set. You can now log in.'
              : 'Your password has been reset. You can now log in.',
        },
      });
    } catch (err) {
      if (err instanceof passwordResetService.PasswordResetTokenInvalidError) {
        return reply.status(400).send({
          error: {
            code: err.code,
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
      }
      if (err instanceof passwordResetService.PasswordResetUserMissingError) {
        return reply.status(410).send({
          error: {
            code: 'GONE',
            message: err.message,
            details: [],
            request_id: request.id,
          },
        });
      }
      throw err;
    }
  });

  fastify.patch('/auth/me', { preHandler: [requireAuth] }, async (request, reply) => {
    const data = updateProfileSchema.parse(request.body);
    const user = await authService.updateProfile(request.user!.id, data);

    if (!user) {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'User not found',
          details: [],
          request_id: request.id,
        },
      });
    }

    return reply.send({
      data: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        timezone: user.timezone,
        notification_prefs: user.notification_prefs,
      },
    });
  });

  // ─── POST /auth/me/email ──────────────────────────────────────────────────
  //
  // Self-service email change. The new address is staged in pending_email and
  // a verification link is emailed to it; the swap only lands when the user
  // clicks that link (POST /auth/verify-email/:token). The current address
  // stays active until then, and gets a courtesy "someone changed your email"
  // notice. Rate-limited per user so a compromised session can't spray change
  // requests. Mirrors PATCH /superuser/users/:id/email but scoped to self.
  fastify.post(
    '/auth/me/email',
    {
      // Account security: changing the sign-in address needs a web session
      // or an 'admin' API key, never a 'read' or 'read_write' key.
      preHandler: [requireAuth, requireScope('admin')],
      config: { rateLimit: perAccountRateLimit(5, '5 minutes') },
    },
    async (request, reply) => {
      const schema = z.object({ new_email: z.string().email().max(320) });
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              issue: i.message,
            })),
            request_id: request.id,
          },
        });
      }

      const newEmail = parsed.data.new_email.toLowerCase().trim();
      const userId = request.user!.id;

      const [current] = await db
        .select({
          id: users.id,
          email: users.email,
          display_name: users.display_name,
          pending_email: users.pending_email,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!current) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'User not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      if (newEmail === current.email.toLowerCase()) {
        // Asking for the address you already have while a change is pending
        // cancels that change (for example after a typo in the new address).
        if (current.pending_email && (await cancelEmailChange(userId))) {
          request.log.info(
            { event: 'auth.email_change_cancelled', user_id: userId },
            'Self-service email change cancelled',
          );
          return reply.send({
            data: { user_id: userId, pending_email: null, email_sent: false, cancelled: true },
          });
        }
        return reply.status(400).send({
          error: {
            code: 'SAME_EMAIL',
            message: 'That is already your email address',
            details: [],
            request_id: request.id,
          },
        });
      }

      const taken = await findUserByEmail(newEmail);
      if (taken && taken.id !== userId) {
        return reply.status(400).send({
          error: {
            code: 'EMAIL_TAKEN',
            message: 'That email is already in use',
            details: [],
            request_id: request.id,
          },
        });
      }

      const token = randomBytes(32).toString('base64url');
      await initiateEmailChange(userId, newEmail, token);

      const email_sent = await sendEmailVerificationEmail({
        to: newEmail,
        token,
        userName: current.display_name,
      });
      await sendEmailChangeNoticeEmail({
        to: current.email,
        userName: current.display_name,
        newEmail,
      });

      request.log.info(
        { event: 'auth.email_change_requested', user_id: userId, email_sent },
        'Self-service email change requested',
      );

      return reply.send({
        data: { user_id: userId, pending_email: newEmail, email_sent },
      });
    },
  );
}
