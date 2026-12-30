import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CHANNEL_NOTIFICATION_LEVELS } from '@bigbluebam/shared';
import { eq, and, sql, desc, ne, isNull, inArray, or, ilike } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  banterChannels,
  banterChannelMemberships,
  banterMessages,
  banterSettings,
  users,
} from '../db/schema/index.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { requireChannelMember, requireChannelAdmin, requireChannelOwner } from '../middleware/channel-auth.js';
import {
  callerMaySeeChannel,
  canUsePublicChannelsWithoutMembership,
  guestMayStartConversationWith,
  isGuestCaller,
  listActiveNonGuestOrgMemberIds,
} from '../lib/guest-access.js';
import { broadcastToOrg, broadcastToChannel, broadcastToUser } from '../services/realtime.js';
import { getEffectiveBanterPermissions } from '../services/org-permissions-bridge.js';
import { publishBoltEvent } from '../lib/bolt-events.js';
import { loadEnrichedActor, loadEnrichedOrg } from '../lib/bolt-enrich.js';
import { channelDeepLink, dmDeepLink } from '../lib/notify.js';
import { clearChannelSubscriptions } from '../services/feed-subscriptions.service.js';
// Presence comes from the shared effective-status rule (explicit sticky
// status, else activity), the same values presence.changed carries.
import { getPresenceView, getPresenceViews } from '../services/presence.service.js';
import { orgMemberCondition } from '@bigbluebam/db-stubs';

const createChannelSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Must be lowercase alphanumeric with hyphens'),
  type: z.enum(['public', 'private']).default('public'),
  topic: z.string().max(500).optional(),
  description: z.string().optional(),
  channel_group_id: z.string().uuid().optional(),
});

// Bulk channel creation (admin "Add many" affordance). The top-level
// `type` acts as the default channel type for any row that doesn't carry
// its own. Row names are validated per-row at execution time (NOT via the
// Zod schema) so a single bad name doesn't reject the whole batch — invalid
// rows come back as { status: 'invalid' } in the per-row results instead.
const MAX_BULK_CHANNELS = 50;
const bulkCreateChannelSchema = z.object({
  channels: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(['public', 'private']).optional(),
        topic: z.string().max(500).optional(),
        description: z.string().optional(),
      }),
    )
    .min(1)
    .max(MAX_BULK_CHANNELS),
  type: z.enum(['public', 'private']).optional(),
});

const updateChannelSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  display_name: z.string().max(100).nullable().optional(),
  topic: z.string().max(500).nullable().optional(),
  description: z.string().nullable().optional(),
  icon: z.string().max(10).nullable().optional(),
  channel_group_id: z.string().uuid().nullable().optional(),
  allow_bots: z.boolean().optional(),
  allow_huddles: z.boolean().optional(),
  message_retention_days: z.number().int().min(0).nullable().optional(),
});

// Add members accepts EITHER an explicit list of user_ids (the canonical
// machine contract used by MCP) OR a single human-friendly `identifier`
// (email or username) typed in the channel-settings "Add member" box. The
// identifier path resolves to a user_id server-side using the same email /
// synthesized-handle matching as the /v1/users resolver routes. At least one
// of the two must be present.
const addMembersSchema = z
  .object({
    user_ids: z.array(z.string().uuid()).min(1).max(100).optional(),
    identifier: z.string().trim().min(1).max(320).optional(),
    role: z.enum(['admin', 'member', 'viewer']).optional(),
  })
  .refine((b) => (b.user_ids && b.user_ids.length > 0) || !!b.identifier, {
    message: 'Provide either user_ids or an identifier (email or username)',
  });

// Bulk add many users to many channels (org-onboarding). See the
// /v1/channels/bulk-add-members route for semantics + gating.
const bulkAddMembersSchema = z.object({
  channel_ids: z.array(z.string().uuid()).min(1).max(100),
  user_ids: z.array(z.string().uuid()).min(1).max(200),
  role: z.enum(['admin', 'member', 'viewer']).optional(),
});

/**
 * Resolve a human-friendly identifier (email or synthesized handle) to a
 * single user_id within the given org. Mirrors the matching used by
 * user.routes.ts (/v1/users/by-email and /v1/users/by-handle): exact
 * case-insensitive email first, then a slugified-display_name handle
 * (lower(display_name), whitespace→'-', non-alnum/'-' stripped). A leading
 * '@' on the identifier is tolerated for the handle path. Returns null when
 * no active user in the org matches.
 */
async function resolveUserIdByIdentifier(
  orgId: string,
  identifier: string,
): Promise<string | null> {
  const raw = identifier.trim();
  if (!raw) return null;

  // Email path: only attempt when it looks like an email.
  if (raw.includes('@') && raw.indexOf('@') > 0) {
    const email = raw.toLowerCase();
    const [byEmail] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          orgMemberCondition(users.id, orgId),
          eq(users.is_active, true),
          sql`lower(${users.email}) = ${email}`,
        ),
      )
      .limit(1);
    if (byEmail) return byEmail.id;
  }

  // Handle path: strip a leading '@', then match the slugified display_name.
  const handle = raw.replace(/^@/, '').toLowerCase();
  if (handle.length === 0) return null;
  const [byHandle] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        orgMemberCondition(users.id, orgId),
        eq(users.is_active, true),
        sql`regexp_replace(regexp_replace(lower(${users.display_name}), '\\s+', '-', 'g'), '[^a-z0-9-]', '', 'g') = ${handle}`,
      ),
    )
    .limit(1);
  return byHandle ? byHandle.id : null;
}

const markReadSchema = z.object({
  message_id: z.string().uuid(),
});

const channelMeSchema = z
  .object({
    is_muted: z.boolean().optional(),
    notifications: z.enum(CHANNEL_NOTIFICATION_LEVELS).optional(),
  })
  .strict();

export default async function channelRoutes(fastify: FastifyInstance) {
  // GET /v1/channels — list user's channels with unread counts
  fastify.get(
    '/v1/channels',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const user = request.user!;

      // Auto-create #general if no channels exist for this org.
      // Uses INSERT ... ON CONFLICT DO NOTHING on the unique (org_id, slug) index
      // to avoid a race where two concurrent requests both try to create #general.
      try {
        const [existing] = await db
          .select({ id: banterChannels.id })
          .from(banterChannels)
          .where(and(eq(banterChannels.org_id, user.org_id), eq(banterChannels.type, 'public')))
          .limit(1);

        // A guest never bootstraps #general (they would become its owner).
        if (!existing && !isGuestCaller(user)) {
          await db.transaction(async (tx) => {
            // Atomic insert: if another request already created #general, this is a no-op.
            const inserted = await tx
              .insert(banterChannels)
              .values({
                org_id: user.org_id,
                name: 'general',
                slug: 'general',
                type: 'public',
                topic: 'General discussion',
                description: 'The default channel for team communication',
                is_default: true,
                created_by: user.id,
              })
              .onConflictDoNothing({
                target: [banterChannels.org_id, banterChannels.slug],
              })
              .returning();

            const general = inserted[0];
            if (!general) {
              // Another concurrent request won the race; nothing to do.
              return;
            }

            // Add current user as owner
            await tx.insert(banterChannelMemberships).values({
              channel_id: general.id,
              user_id: user.id,
              role: 'owner',
            }).onConflictDoNothing();

            // Add all other active org members. Guests are left out: they
            // only join the channels they are invited to.
            const memberIds = await listActiveNonGuestOrgMemberIds(user.org_id, user.id, tx);
            for (const memberId of memberIds) {
              await tx.insert(banterChannelMemberships).values({
                channel_id: general.id,
                user_id: memberId,
                role: 'member',
              }).onConflictDoNothing();
            }

            // Set authoritative member_count from actual memberships
            await tx
              .update(banterChannels)
              .set({
                member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${general.id})`,
              })
              .where(eq(banterChannels.id, general.id));
          });
        }
      } catch {
        // Don't fail the channel list if auto-creation fails
      }

      const rows = await db
        .select({
          channel: banterChannels,
          membership: banterChannelMemberships,
        })
        .from(banterChannelMemberships)
        .innerJoin(
          banterChannels,
          eq(banterChannelMemberships.channel_id, banterChannels.id),
        )
        .where(
          and(
            eq(banterChannelMemberships.user_id, user.id),
            // CRITICAL: scope by the caller's active org. Without this
            // predicate, multi-org users see channels from every org they
            // belong to (tenant-isolation leak + UX bug).
            eq(banterChannels.org_id, user.org_id),
            eq(banterChannels.is_archived, false),
          ),
        )
        .orderBy(desc(banterChannels.last_message_at));

      // Resolve the OTHER participant for every DM channel in one query.
      // For type='dm' we need the display_name + avatar_url of the
      // membership row whose user_id is NOT the caller — that's what
      // the sidebar renders as the DM label. Doing this once upfront
      // avoids N+1 lookups in the per-channel loop below.
      const dmChannelIds = rows
        .filter((r) => r.channel.type === 'dm')
        .map((r) => r.channel.id);
      const dmParticipants = new Map<
        string,
        {
          id: string;
          display_name: string;
          avatar_url: string | null;
          presence?: string;
          last_seen_at?: string | null;
          custom_status_text?: string | null;
          custom_status_emoji?: string | null;
        }
      >();
      if (dmChannelIds.length > 0) {
        const participantRows = await db
          .select({
            channel_id: banterChannelMemberships.channel_id,
            user_id: users.id,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
            last_seen_at: users.last_seen_at,
          })
          .from(banterChannelMemberships)
          .innerJoin(users, eq(users.id, banterChannelMemberships.user_id))
          .where(
            and(
              inArray(banterChannelMemberships.channel_id, dmChannelIds),
              ne(banterChannelMemberships.user_id, user.id),
            ),
          );
        const views = await getPresenceViews(participantRows.map((p) => p.user_id));
        for (const p of participantRows) {
          const v = views.get(p.user_id);
          dmParticipants.set(p.channel_id, {
            id: p.user_id,
            display_name: p.display_name,
            avatar_url: p.avatar_url,
            presence: v?.status ?? 'offline',
            last_seen_at: v?.last_seen_at ?? null,
            custom_status_text: v?.custom_status_text ?? null,
            custom_status_emoji: v?.custom_status_emoji ?? null,
          });
        }
      }

      // Compute unread counts
      const channels = await Promise.all(
        rows.map(async (row) => {
          let unread_count = 0;
          if (row.membership.last_read_message_id) {
            const unreadResult = await db
              .select({ count: sql<number>`count(*)::int` })
              .from(banterMessages)
              .where(
                and(
                  eq(banterMessages.channel_id, row.channel.id),
                  eq(banterMessages.is_deleted, false),
                  isNull(banterMessages.thread_parent_id),
                  sql`${banterMessages.created_at} > (SELECT created_at FROM banter_messages WHERE id = ${row.membership.last_read_message_id})`,
                ),
              );
            unread_count = unreadResult[0]?.count ?? 0;
          } else {
            // No read cursor — everything is unread
            const countResult = await db
              .select({ count: sql<number>`count(*)::int` })
              .from(banterMessages)
              .where(
                and(
                  eq(banterMessages.channel_id, row.channel.id),
                  eq(banterMessages.is_deleted, false),
                  isNull(banterMessages.thread_parent_id),
                ),
              );
            unread_count = countResult[0]?.count ?? 0;
          }

          return {
            ...row.channel,
            role: row.membership.role,
            is_muted: row.membership.is_muted,
            notifications: row.membership.notifications,
            last_read_message_id: row.membership.last_read_message_id,
            unread_count,
            dm_other_participant: dmParticipants.get(row.channel.id) ?? null,
          };
        }),
      );

      return reply.send({ data: channels });
    },
  );

  // POST /v1/channels — create channel
  fastify.post(
    '/v1/channels',
    { preHandler: [requireAuth, fastify.requireCan('banter.channel.create'), requireScope('read_write')] },
    async (request, reply) => {
      const user = request.user!;
      const body = createChannelSchema.parse(request.body);

      // Guests only use the channels they are invited to; they never create
      // channels, whatever the org's creation policy (lib/guest-access.ts).
      if (isGuestCaller(user)) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Guests cannot create channels',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Enforce org-level banter channel-creation permission.
      //
      // allow_channel_creation has three meaningful values (the legacy
      // 'members' is a synonym of 'everyone'):
      //   everyone / members → any org member may create
      //   admins             → org admins and owners only
      //   org_owners         → org owners only
      // SuperUsers always pass. We read the setting FRESH from the DB right
      // before the INSERT (bypassing the 30s cache) so a permission flip
      // can't slip through on stale settings — this is the single
      // authoritative gate (P2-23: the prior cached pre-check was redundant).
      if (!user.is_superuser) {
        const [freshSettings] = await db
          .select({ allow_channel_creation: banterSettings.allow_channel_creation })
          .from(banterSettings)
          .where(eq(banterSettings.org_id, user.org_id))
          .limit(1);

        // Default to 'everyone' when no settings row exists yet.
        const policy = freshSettings?.allow_channel_creation ?? 'everyone';
        const isOwner = user.role === 'owner';
        const isAdmin = user.role === 'admin' || isOwner;

        let allowed: boolean;
        let deniedMessage: string;
        if (policy === 'org_owners') {
          allowed = isOwner;
          deniedMessage = 'Only organization owners may create channels';
        } else if (policy === 'admins') {
          allowed = isAdmin;
          deniedMessage = 'Only organization admins may create channels';
        } else {
          // 'everyone' / 'members' / any unknown value → permissive.
          allowed = true;
          deniedMessage = 'Your organization does not allow members to create channels';
        }

        if (!allowed) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: deniedMessage,
              details: [],
              request_id: request.id,
            },
          });
        }
        // Private channels piggyback on the same policy today
        // (see org-permissions-bridge.ts), so no separate re-check needed.
      }

      // Check if this is the first channel for the org (auto-create #general)
      const existingChannels = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(banterChannels)
        .where(
          and(
            eq(banterChannels.org_id, user.org_id),
            ne(banterChannels.type, 'dm'),
            ne(banterChannels.type, 'group_dm'),
          ),
        );

      const isFirstChannel = (existingChannels[0]?.count ?? 0) === 0;
      const channelName = isFirstChannel ? 'general' : body.name;
      const slug = channelName.toLowerCase().replace(/\s+/g, '-');

      const [channel] = await db
        .insert(banterChannels)
        .values({
          org_id: user.org_id,
          name: channelName,
          slug,
          type: body.type,
          topic: body.topic ?? null,
          description: body.description ?? null,
          channel_group_id: body.channel_group_id ?? null,
          created_by: user.id,
          is_default: isFirstChannel,
          member_count: 1,
        })
        .returning();

      if (!channel) {
        return reply.status(500).send({
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Channel insert returned no row',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Auto-add creator as owner
      await db.insert(banterChannelMemberships).values({
        channel_id: channel.id,
        user_id: user.id,
        role: 'owner',
      });

      // If first channel, add all org members (guests left out: they only
      // join the channels they are invited to).
      if (isFirstChannel) {
        const memberIds = await listActiveNonGuestOrgMemberIds(user.org_id, user.id);

        if (memberIds.length > 0) {
          await db.insert(banterChannelMemberships).values(
            memberIds.map((memberId) => ({
              channel_id: channel.id,
              user_id: memberId,
              role: 'member' as const,
            })),
          );

          // Update member count
          await db
            .update(banterChannels)
            .set({ member_count: memberIds.length + 1 })
            .where(eq(banterChannels.id, channel.id));
        }
      }

      broadcastToOrg(user.org_id, {
        type: 'channel.created',
        data: { channel },
        timestamp: new Date().toISOString(),
      });

      // Bolt workflow event (fire-and-forget) — payload shape must match
      // the catalog declared in apps/bolt-api/src/services/event-catalog.ts.
      (async () => {
        try {
          if (!channel) return;
          const [enrichedActor, enrichedOrg] = await Promise.all([
            loadEnrichedActor(user.id),
            loadEnrichedOrg(user.org_id),
          ]);
          const isDm = channel.type === 'dm' || channel.type === 'group_dm';
          const channelUrl = isDm ? dmDeepLink(channel.id) : channelDeepLink(channel.slug);
          await publishBoltEvent(
            'channel.created',
            'banter',
            {
              channel: {
                id: channel.id,
                name: channel.name,
                handle: channel.slug,
                type: channel.type,
                description: channel.description,
                member_count: channel.member_count,
                url: channelUrl,
              },
              actor: enrichedActor,
              org: enrichedOrg,
            },
            user.org_id,
            user.id,
            'user',
          );
        } catch {
          // Fire-and-forget — never affect channel creation
        }
      })();

      return reply.status(201).send({ data: channel });
    },
  );

  // POST /v1/channels/bulk — create many channels in one request ("Add many")
  //
  // Why this exists: POST /v1/channels is rate-limited to 5/hour per user
  // (see server.ts), so a client-side loop dies after 5 creations. This
  // endpoint takes the whole list in one request and reports a per-row
  // outcome WITHOUT failing the whole batch on a single bad/duplicate row.
  //
  // #general special-case: the single-create route force-renames the first
  // channel in a fresh org to #general. We deliberately DO NOT do that here.
  // An admin who pastes a list of explicit names does not expect one of them
  // to silently become "general", and picking which row gets renamed mid-batch
  // is arbitrary. We DO preserve the other first-channel semantics for a truly
  // empty org: the first successfully-inserted channel is marked is_default and
  // gets every active org member added (so the org isn't left with an empty
  // default-less workspace). The channel keeps the name the admin typed.
  //
  // Auth/permission gate matches single-create exactly.
  fastify.post(
    '/v1/channels/bulk',
    { preHandler: [requireAuth, fastify.requireCan('banter.channel.create'), requireScope('read_write')] },
    async (request, reply) => {
      const user = request.user!;
      const body = bulkCreateChannelSchema.parse(request.body);

      // Guests never create channels (same rule as single-create).
      if (isGuestCaller(user)) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Guests cannot create channels',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Org-level permission enforcement for non-admin members. Mirrors the
      // single-create gate: if members can't create channels at all, reject
      // the whole batch (this is an org policy, not a per-row condition).
      const isPrivileged = user.is_superuser || user.role === 'admin' || user.role === 'owner';
      let membersCanCreatePrivate = true;
      if (!isPrivileged) {
        const perms = await getEffectiveBanterPermissions(user.org_id);
        if (!perms.members_can_create_channels) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'Your organization does not allow members to create channels',
              details: [],
              request_id: request.id,
            },
          });
        }
        membersCanCreatePrivate = perms.members_can_create_private_channels;
      }

      const defaultType = body.type ?? 'public';

      // Per-row name validation reuses the single-create rules. We mirror the
      // exact regex + length bounds rather than calling createChannelSchema so
      // a bad row yields a structured 'invalid' result instead of a thrown
      // ZodError that would 400 the entire batch.
      const nameSchema = z
        .string()
        .min(1)
        .max(80)
        .regex(/^[a-z0-9][a-z0-9-]*$/);

      type RowResult = {
        name: string;
        status: 'created' | 'duplicate' | 'invalid' | 'error';
        channel?: typeof banterChannels.$inferSelect;
        error?: string;
      };
      const results: RowResult[] = [];

      // De-dupe within the submitted list by slug. The FIRST occurrence is
      // processed normally; later occurrences short-circuit to 'duplicate'
      // so we don't even attempt the insert (it would hit the unique index
      // and be reported as duplicate anyway, but this saves a round-trip and
      // makes the intent explicit).
      const seenSlugs = new Set<string>();

      // Track whether the org currently has any non-DM channel, so the first
      // successful insert in a truly-empty org gets the default + member-fanout
      // treatment. Read once up front; flip locally after the first insert.
      const [existingChannels] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(banterChannels)
        .where(
          and(
            eq(banterChannels.org_id, user.org_id),
            ne(banterChannels.type, 'dm'),
            ne(banterChannels.type, 'group_dm'),
          ),
        );
      let orgHasChannels = (existingChannels?.count ?? 0) > 0;

      const insertedChannels: Array<typeof banterChannels.$inferSelect> = [];

      for (const row of body.channels) {
        const rawName = (row.name ?? '').trim().toLowerCase();
        const rowType = row.type ?? defaultType;

        // Validate name against the single-create rules.
        const parsed = nameSchema.safeParse(rawName);
        if (!parsed.success) {
          results.push({ name: row.name, status: 'invalid', error: 'Name must be 1-80 lowercase alphanumeric/hyphen characters' });
          continue;
        }

        // Private-channel restriction mirrors single-create: members obey the
        // org flag; admins/owners/superusers always allowed.
        if (rowType === 'private' && !membersCanCreatePrivate) {
          results.push({ name: rawName, status: 'error', error: 'Your organization does not allow members to create private channels' });
          continue;
        }

        const slug = rawName.replace(/\s+/g, '-');

        if (seenSlugs.has(slug)) {
          results.push({ name: rawName, status: 'duplicate', error: 'Duplicate within this list' });
          continue;
        }
        seenSlugs.add(slug);

        const isFirstInEmptyOrg = !orgHasChannels;

        try {
          const inserted = await db
            .insert(banterChannels)
            .values({
              org_id: user.org_id,
              name: rawName,
              slug,
              type: rowType,
              topic: row.topic ?? null,
              description: row.description ?? null,
              created_by: user.id,
              is_default: isFirstInEmptyOrg,
              member_count: 1,
            })
            .onConflictDoNothing({
              target: [banterChannels.org_id, banterChannels.slug],
            })
            .returning();

          const channel = inserted[0];
          if (!channel) {
            // onConflictDoNothing returned no row → a channel with this slug
            // already exists in the org (the unique (org_id, slug) index).
            results.push({ name: rawName, status: 'duplicate', error: 'A channel with this name already exists' });
            continue;
          }

          // Creator becomes owner of every channel they create.
          await db.insert(banterChannelMemberships).values({
            channel_id: channel.id,
            user_id: user.id,
            role: 'owner',
          }).onConflictDoNothing();

          // First channel in a previously-empty org: add all active org
          // members (guests left out) and set the authoritative
          // member_count. Same fanout as single-create, minus the forced
          // #general rename.
          if (isFirstInEmptyOrg) {
            const memberIds = await listActiveNonGuestOrgMemberIds(user.org_id, user.id);

            if (memberIds.length > 0) {
              await db.insert(banterChannelMemberships).values(
                memberIds.map((memberId) => ({
                  channel_id: channel.id,
                  user_id: memberId,
                  role: 'member' as const,
                })),
              ).onConflictDoNothing();
            }

            await db
              .update(banterChannels)
              .set({
                member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${channel.id})`,
              })
              .where(eq(banterChannels.id, channel.id));
          }

          orgHasChannels = true;
          insertedChannels.push(channel);
          results.push({ name: rawName, status: 'created', channel });
        } catch (err: unknown) {
          // Defensive: the unique-slug collision is handled by
          // onConflictDoNothing above, but any other Postgres error (or a
          // 23505 on a different constraint) is reported per-row so the rest
          // of the batch still proceeds.
          const code = (err as { code?: string })?.code;
          if (code === '23505') {
            results.push({ name: rawName, status: 'duplicate', error: 'A channel with this name already exists' });
          } else {
            results.push({ name: rawName, status: 'error', error: 'Failed to create channel' });
          }
        }
      }

      // One org-level broadcast carrying the channels that actually landed,
      // so connected clients refresh their sidebar once for the whole batch.
      if (insertedChannels.length > 0) {
        broadcastToOrg(user.org_id, {
          type: 'channels.bulk_created',
          data: { channels: insertedChannels },
          timestamp: new Date().toISOString(),
        });

        // Fire a Bolt channel.created event per created channel (fire-and-forget).
        (async () => {
          try {
            const [enrichedActor, enrichedOrg] = await Promise.all([
              loadEnrichedActor(user.id),
              loadEnrichedOrg(user.org_id),
            ]);
            for (const channel of insertedChannels) {
              await publishBoltEvent(
                'channel.created',
                'banter',
                {
                  channel: {
                    id: channel.id,
                    name: channel.name,
                    handle: channel.slug,
                    type: channel.type,
                    description: channel.description,
                    member_count: channel.member_count,
                    url: channelDeepLink(channel.slug),
                  },
                  actor: enrichedActor,
                  org: enrichedOrg,
                },
                user.org_id,
                user.id,
                'user',
              );
            }
          } catch {
            // Fire-and-forget — never affect channel creation
          }
        })();
      }

      return reply.status(201).send({ data: { results } });
    },
  );

  // GET /v1/channels/browse — list all public channels
  fastify.get(
    '/v1/channels/browse',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const user = request.user!;
      // ?search= filters by name, display name or topic (case-insensitive).
      // The browse page always sent it; the server used to ignore it.
      const rawSearch = (request.query as { search?: unknown }).search;
      const search = typeof rawSearch === 'string' ? rawSearch.trim().slice(0, 100) : '';
      const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

      // Guests only see the public channels they were added to, unless the
      // org allows guest access (lib/guest-access.ts).
      const seesAllPublic = await canUsePublicChannelsWithoutMembership(user);

      const channels = await db
        .select()
        .from(banterChannels)
        .where(
          and(
            eq(banterChannels.org_id, user.org_id),
            eq(banterChannels.type, 'public'),
            eq(banterChannels.is_archived, false),
            seesAllPublic
              ? undefined
              : sql`EXISTS (
                  SELECT 1 FROM ${banterChannelMemberships}
                   WHERE ${banterChannelMemberships.channel_id} = ${banterChannels.id}
                     AND ${banterChannelMemberships.user_id} = ${user.id}
                )`,
            search
              ? or(
                  ilike(banterChannels.name, pattern),
                  ilike(banterChannels.display_name, pattern),
                  ilike(banterChannels.topic, pattern),
                )
              : undefined,
          ),
        )
        .orderBy(banterChannels.name);

      return reply.send({ data: channels });
    },
  );

  // GET /v1/channels/by-name/:name — resolve channel by name, slug, or handle
  //
  // Read-only "resolver" endpoint used by MCP tooling so callers can
  // translate a human-friendly handle (general, #general, some-slug)
  // into a stable channel id without having to guess between name/slug
  // or scan the list endpoint. The caller is expected to strip any
  // leading '#'. Scoped to the authenticated user's active org; returns
  // `{ data: null }` for private channels the user cannot see.
  fastify.get(
    '/v1/channels/by-name/:name',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { name } = request.params as { name: string };
      const user = request.user!;

      // Normalize: strip a leading '#' if present, lowercase for slug match.
      const cleaned = (name ?? '').replace(/^#/, '').trim();
      if (!cleaned || cleaned.length > 80) {
        return reply.send({ data: null });
      }
      const slugCandidate = cleaned.toLowerCase();

      // Try slug first (canonical), then name (case-insensitive fallback).
      const [channel] = await db
        .select()
        .from(banterChannels)
        .where(
          and(
            eq(banterChannels.org_id, user.org_id),
            or(
              eq(banterChannels.slug, slugCandidate),
              sql`lower(${banterChannels.name}) = ${slugCandidate}`,
            ),
          ),
        )
        .limit(1);

      if (!channel) {
        return reply.send({ data: null });
      }

      // Channel isolation: hide membership-less hits (treat as null) unless
      // the channel is public and the caller may use public channels.
      if (!(await callerMaySeeChannel(user, channel))) {
        return reply.send({ data: null });
      }

      // Shape the payload to match the MCP resolver contract.
      return reply.send({
        data: {
          id: channel.id,
          name: channel.name,
          handle: channel.slug,
          type: channel.type,
          description: channel.description,
        },
      });
    },
  );

  // GET /v1/channels/:id — channel detail (accepts UUID id or slug)
  fastify.get(
    '/v1/channels/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      // Support lookup by UUID or slug
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      const condition = isUuid
        ? and(eq(banterChannels.id, id), eq(banterChannels.org_id, user.org_id))
        : and(eq(banterChannels.slug, id), eq(banterChannels.org_id, user.org_id));

      const [channel] = await db
        .select()
        .from(banterChannels)
        .where(condition)
        .limit(1);

      if (!channel) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Channel isolation: private channels, DMs and group DMs need
      // membership, and so do public channels for guests (lib/guest-access.ts).
      // Return 404 (not 403) to avoid leaking that the channel exists.
      if (!(await callerMaySeeChannel(user, channel))) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Resolve the DM "other participant" so the detail view can show
      // the counterparty's name/avatar instead of the stored `name`
      // field (which is relative to the creator's perspective).
      let dm_other_participant: {
        id: string;
        display_name: string;
        avatar_url: string | null;
        presence?: string;
        last_seen_at?: string | null;
        custom_status_text?: string | null;
        custom_status_emoji?: string | null;
      } | null = null;
      if (channel.type === 'dm') {
        const [other] = await db
          .select({
            id: users.id,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
            last_seen_at: users.last_seen_at,
          })
          .from(banterChannelMemberships)
          .innerJoin(users, eq(users.id, banterChannelMemberships.user_id))
          .where(
            and(
              eq(banterChannelMemberships.channel_id, channel.id),
              ne(banterChannelMemberships.user_id, user.id),
            ),
          )
          .limit(1);
        if (other) {
          const view = await getPresenceView(other.id);
          dm_other_participant = {
            id: other.id,
            display_name: other.display_name,
            avatar_url: other.avatar_url,
            presence: view.status,
            last_seen_at: view.last_seen_at,
            custom_status_text: view.custom_status_text,
            custom_status_emoji: view.custom_status_emoji,
          };
        }
      }

      return reply.send({ data: { ...channel, dm_other_participant } });
    },
  );

  // PATCH /v1/channels/:id — update settings
  fastify.patch(
    '/v1/channels/:id',
    { preHandler: [requireAuth, requireScope('read_write'), requireChannelMember, requireChannelAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = updateChannelSchema.parse(request.body);

      const updateData: Record<string, unknown> = {};
      if (body.name !== undefined) {
        updateData.name = body.name;
        updateData.slug = body.name.toLowerCase().replace(/\s+/g, '-');
      }
      if (body.display_name !== undefined) updateData.display_name = body.display_name;
      if (body.topic !== undefined) updateData.topic = body.topic;
      if (body.description !== undefined) updateData.description = body.description;
      if (body.icon !== undefined) updateData.icon = body.icon;
      if (body.channel_group_id !== undefined) updateData.channel_group_id = body.channel_group_id;
      if (body.allow_bots !== undefined) updateData.allow_bots = body.allow_bots;
      if (body.allow_huddles !== undefined) updateData.allow_huddles = body.allow_huddles;
      if (body.message_retention_days !== undefined)
        updateData.message_retention_days = body.message_retention_days;

      const [updated] = await db
        .update(banterChannels)
        .set(updateData)
        .where(eq(banterChannels.id, id))
        .returning();

      broadcastToChannel(id, {
        type: 'channel.updated',
        data: { channel: updated },
        timestamp: new Date().toISOString(),
      });

      return reply.send({ data: updated });
    },
  );

  // DELETE /v1/channels/:id — soft delete (archive)
  //
  // P0-18: The middleware chain (requireChannelMember + requireChannelOwner)
  // verifies ownership, but there is a TOCTOU window between the middleware
  // check and the UPDATE below. A concurrent request could demote/remove the
  // caller as owner in that window, and the archive would still complete.
  //
  // To close the race we perform an atomic conditional UPDATE that re-checks
  // ownership at the database layer. Org-level owner/admin and superusers
  // bypass this check (they moderate without needing a channel membership).
  fastify.delete(
    '/v1/channels/:id',
    { preHandler: [requireAuth, requireScope('read_write'), requireChannelMember, requireChannelOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      const isOrgPrivileged =
        user.is_superuser || user.role === 'owner' || user.role === 'admin';

      // Conditional archive: for regular channel owners, require a live
      // owner-role membership row at UPDATE time. Org-privileged users skip
      // the ownership re-check (they don't need a membership to moderate).
      const whereCondition = isOrgPrivileged
        ? eq(banterChannels.id, id)
        : and(
            eq(banterChannels.id, id),
            sql`EXISTS (
              SELECT 1 FROM banter_channel_memberships
              WHERE channel_id = ${id}
                AND user_id = ${user.id}
                AND role = 'owner'
            )`,
          );

      const [archived] = await db
        .update(banterChannels)
        .set({ is_archived: true })
        .where(whereCondition)
        .returning();

      if (!archived) {
        // Ownership was revoked between middleware check and UPDATE.
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Channel ownership was revoked — deletion aborted',
            details: [],
            request_id: request.id,
          },
        });
      }

      broadcastToOrg(user.org_id, {
        type: 'channel.archived',
        data: { channel: archived },
        timestamp: new Date().toISOString(),
      });

      return reply.send({ data: archived });
    },
  );

  // POST /v1/channels/:id/join — join public channel
  fastify.post(
    '/v1/channels/:id/join',
    { preHandler: [requireAuth, fastify.requireCan('banter.channel.join'), requireScope('read_write')] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      const [channel] = await db
        .select()
        .from(banterChannels)
        .where(
          and(
            eq(banterChannels.id, id),
            eq(banterChannels.org_id, user.org_id),
            eq(banterChannels.is_archived, false),
          ),
        )
        .limit(1);

      if (!channel) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      if (channel.type !== 'public') {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Can only join public channels',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Guests are added to channels by an admin (or their invitation); they
      // cannot add themselves unless the org allows guest access.
      if (!(await canUsePublicChannelsWithoutMembership(user))) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Guests can only use the channels they were invited to',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Check if already a member
      const [existing] = await db
        .select()
        .from(banterChannelMemberships)
        .where(
          and(
            eq(banterChannelMemberships.channel_id, id),
            eq(banterChannelMemberships.user_id, user.id),
          ),
        )
        .limit(1);

      if (existing) {
        return reply.send({ data: { channel_id: id, user_id: user.id, already_member: true } });
      }

      await db.transaction(async (tx) => {
        await tx.insert(banterChannelMemberships).values({
          channel_id: id,
          user_id: user.id,
          role: 'member',
        }).onConflictDoNothing();

        // Recompute member_count from authoritative source to avoid drift
        // under concurrent join/leave operations.
        await tx
          .update(banterChannels)
          .set({
            member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${id})`,
          })
          .where(eq(banterChannels.id, id));
      });

      broadcastToChannel(id, {
        type: 'member.joined',
        data: { channel_id: id, user_id: user.id, display_name: user.display_name },
        timestamp: new Date().toISOString(),
      });

      return reply.send({
        data: { channel_id: id, user_id: user.id, already_member: false },
      });
    },
  );

  // POST /v1/channels/:id/leave — leave channel
  //
  // P3-3: Any authenticated user — including guests — is allowed to leave
  // any channel they are currently a member of. The delete is keyed on
  // (channel_id, current user id), so the caller can only remove
  // themselves. The ONE exception: if the caller is the only owner AND the
  // channel still has other members, reject with LAST_OWNER_CANNOT_LEAVE
  // so the channel doesn't become ownerless. If the caller is the only
  // member (owner or otherwise), allow the leave — the channel becomes
  // orphaned but a later cleanup task can archive it.
  fastify.post(
    '/v1/channels/:id/leave',
    { preHandler: [requireAuth, requireScope('read_write')] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      // Look up caller's membership before attempting removal.
      const [callerMembership] = await db
        .select({ role: banterChannelMemberships.role })
        .from(banterChannelMemberships)
        .where(
          and(
            eq(banterChannelMemberships.channel_id, id),
            eq(banterChannelMemberships.user_id, user.id),
          ),
        )
        .limit(1);

      if (callerMembership?.role === 'owner') {
        const [totalRow] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(banterChannelMemberships)
          .where(eq(banterChannelMemberships.channel_id, id));

        const [otherOwnersRow] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(banterChannelMemberships)
          .where(
            and(
              eq(banterChannelMemberships.channel_id, id),
              eq(banterChannelMemberships.role, 'owner'),
              ne(banterChannelMemberships.user_id, user.id),
            ),
          );

        const totalMembers = totalRow?.count ?? 0;
        const otherOwners = otherOwnersRow?.count ?? 0;

        // Only block if leaving would leave the channel ownerless AND
        // there are still other members. If caller is the only member,
        // allow leave — the channel becomes orphaned (cleanup out of scope).
        if (otherOwners === 0 && totalMembers > 1) {
          return reply.status(400).send({
            error: {
              code: 'LAST_OWNER_CANNOT_LEAVE',
              message:
                'You are the only owner of this channel. Transfer ownership to another member before leaving.',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      const deleted = await db.transaction(async (tx) => {
        const removed = await tx
          .delete(banterChannelMemberships)
          .where(
            and(
              eq(banterChannelMemberships.channel_id, id),
              eq(banterChannelMemberships.user_id, user.id),
            ),
          )
          .returning();

        if (removed.length > 0) {
          await tx
            .update(banterChannels)
            .set({
              member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${id})`,
            })
            .where(eq(banterChannels.id, id));
        }

        return removed;
      });

      if (deleted.length > 0) {
        broadcastToChannel(id, {
          type: 'member.left',
          data: { channel_id: id, user_id: user.id },
          timestamp: new Date().toISOString(),
        });
        // Feed: drop any explicit follow/mute row for this channel so a stale
        // subscription does not linger after leaving (§5.1, §10.3). Best-effort.
        await clearChannelSubscriptions(user.id, id).catch((err) => {
          request.log.warn(
            { err: err instanceof Error ? err.message : String(err), channel_id: id },
            'feed: failed to clear channel subscriptions on leave',
          );
        });
      }

      return reply.send({ data: { success: true } });
    },
  );

  // GET /v1/channels/:id/members — list members
  fastify.get(
    '/v1/channels/:id/members',
    { preHandler: [requireAuth, requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const members = await db
        .select({
          id: banterChannelMemberships.id,
          user_id: users.id,
          display_name: users.display_name,
          email: users.email,
          avatar_url: users.avatar_url,
          role: banterChannelMemberships.role,
          joined_at: banterChannelMemberships.joined_at,
          is_muted: banterChannelMemberships.is_muted,
        })
        .from(banterChannelMemberships)
        .innerJoin(users, eq(banterChannelMemberships.user_id, users.id))
        .where(eq(banterChannelMemberships.channel_id, id))
        .orderBy(banterChannelMemberships.joined_at);

      // Effective presence per member (same rule as presence.changed).
      const views = await getPresenceViews(members.map((m) => m.user_id));
      return reply.send({
        data: members.map((m) => {
          const v = views.get(m.user_id);
          return {
            ...m,
            presence: v?.status ?? 'offline',
            last_seen_at: v?.last_seen_at ?? null,
            custom_status_text: v?.custom_status_text ?? null,
            custom_status_emoji: v?.custom_status_emoji ?? null,
          };
        }),
      });
    },
  );

  // POST /v1/channels/:id/members — add members
  fastify.post(
    '/v1/channels/:id/members',
    { preHandler: [requireAuth, requireScope('read_write'), requireChannelMember, requireChannelAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;
      const body = addMembersSchema.parse(request.body);

      // Build the concrete list of user_ids to add. The explicit user_ids
      // contract wins; otherwise resolve the single identifier (email/handle)
      // typed in the UI to a user in this org.
      let targetUserIds: string[] = body.user_ids ?? [];
      if (targetUserIds.length === 0 && body.identifier) {
        const resolved = await resolveUserIdByIdentifier(user.org_id, body.identifier);
        if (!resolved) {
          return reply.status(404).send({
            error: {
              code: 'USER_NOT_FOUND',
              message: `No active user in this organization matches "${body.identifier}"`,
              details: [{ field: 'identifier', issue: 'no_match' }],
              request_id: request.id,
            },
          });
        }
        targetUserIds = [resolved];
      }

      // A guest who administers a conversation (a group DM they started) may
      // only bring in people they already share a channel with, the same rule
      // as starting a DM (lib/guest-access.ts).
      if (!(await guestMayStartConversationWith(user, targetUserIds))) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Guests can only add people they share a channel with',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Insert memberships (ignore conflicts) and recompute member_count atomically.
      const addedCount = await db.transaction(async (tx) => {
        let count = 0;
        for (const userId of targetUserIds) {
          try {
            const inserted = await tx
              .insert(banterChannelMemberships)
              .values({
                channel_id: id,
                user_id: userId,
                role: body.role ?? 'member',
              })
              .onConflictDoNothing()
              .returning();
            if (inserted.length > 0) count++;
          } catch {
            // Skip users that don't exist
          }
        }

        if (count > 0) {
          await tx
            .update(banterChannels)
            .set({
              member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${id})`,
            })
            .where(eq(banterChannels.id, id));
        }

        return count;
      });

      return reply.send({ data: { added: addedCount } });
    },
  );

  // POST /v1/channels/bulk-add-members — add many users to many channels at once.
  // Org-onboarding action used by the Bam People Manager (bulk membership) and
  // the project-invite "set up default channels" flow. Gated to org owners/
  // admins and SuperUsers (an org-level capability) rather than per-channel
  // admin, which would be impractical for onboarding. Org-scoped: channels and
  // users outside the caller's org are silently skipped, never leaked.
  fastify.post(
    '/v1/channels/bulk-add-members',
    { preHandler: [requireAuth, requireScope('read_write')] },
    async (request, reply) => {
      const user = request.user!;
      if (!(user.is_superuser || ['owner', 'admin'].includes(user.role))) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Org admin or owner required to bulk-manage channel membership',
            details: [],
            request_id: request.id,
          },
        });
      }

      const body = bulkAddMembersSchema.parse(request.body);

      // Constrain to channels in the caller's org (non-archived) and users in
      // the caller's org. Anything else is dropped.
      const orgChannels = await db
        .select({ id: banterChannels.id })
        .from(banterChannels)
        .where(
          and(
            inArray(banterChannels.id, body.channel_ids),
            eq(banterChannels.org_id, user.org_id),
            eq(banterChannels.is_archived, false),
          ),
        );
      const orgUsers = await db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, body.user_ids), orgMemberCondition(users.id, user.org_id)));

      const channelIds = orgChannels.map((c) => c.id);
      const userIds = orgUsers.map((u) => u.id);

      let added = 0;
      if (channelIds.length > 0 && userIds.length > 0) {
        await db.transaction(async (tx) => {
          for (const channelId of channelIds) {
            for (const userId of userIds) {
              const inserted = await tx
                .insert(banterChannelMemberships)
                .values({ channel_id: channelId, user_id: userId, role: body.role ?? 'member' })
                .onConflictDoNothing()
                .returning();
              if (inserted.length > 0) added++;
            }
            await tx
              .update(banterChannels)
              .set({
                member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${channelId})`,
              })
              .where(eq(banterChannels.id, channelId));
          }
        });
      }

      return reply.send({
        data: {
          added,
          channels: channelIds.length,
          users: userIds.length,
          skipped_channels: body.channel_ids.length - channelIds.length,
          skipped_users: body.user_ids.length - userIds.length,
        },
      });
    },
  );

  // DELETE /v1/channels/:id/members/:userId — remove member
  fastify.delete(
    '/v1/channels/:id/members/:userId',
    { preHandler: [requireAuth, requireScope('read_write'), requireChannelMember, requireChannelAdmin] },
    async (request, reply) => {
      const { id, userId } = request.params as { id: string; userId: string };

      const deleted = await db.transaction(async (tx) => {
        const removed = await tx
          .delete(banterChannelMemberships)
          .where(
            and(
              eq(banterChannelMemberships.channel_id, id),
              eq(banterChannelMemberships.user_id, userId),
            ),
          )
          .returning();

        if (removed.length > 0) {
          await tx
            .update(banterChannels)
            .set({
              member_count: sql`(SELECT COUNT(*)::int FROM banter_channel_memberships WHERE channel_id = ${id})`,
            })
            .where(eq(banterChannels.id, id));
        }

        return removed;
      });

      if (deleted.length > 0) {
        broadcastToChannel(id, {
          type: 'member.left',
          data: { channel_id: id, user_id: userId },
          timestamp: new Date().toISOString(),
        });
      }

      return reply.send({ data: { success: true } });
    },
  );

  // PATCH /v1/channels/:id/members/:userId — update member role
  fastify.patch(
    '/v1/channels/:id/members/:userId',
    { preHandler: [requireAuth, requireScope('read_write'), requireChannelMember, requireChannelOwner] },
    async (request, reply) => {
      const { id, userId } = request.params as { id: string; userId: string };
      const body = z
        .object({ role: z.enum(['admin', 'member', 'viewer']) })
        .parse(request.body);

      // Verify target membership exists
      const [targetMembership] = await db
        .select()
        .from(banterChannelMemberships)
        .where(
          and(
            eq(banterChannelMemberships.channel_id, id),
            eq(banterChannelMemberships.user_id, userId),
          ),
        )
        .limit(1);

      if (!targetMembership) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Member not found in this channel',
            details: [],
            request_id: request.id,
          },
        });
      }

      // When demoting an owner, ensure at least one other owner remains.
      if (targetMembership.role === 'owner') {
        const [ownerCountRow] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(banterChannelMemberships)
          .where(
            and(
              eq(banterChannelMemberships.channel_id, id),
              eq(banterChannelMemberships.role, 'owner'),
              ne(banterChannelMemberships.user_id, userId),
            ),
          );

        const otherOwners = ownerCountRow?.count ?? 0;
        if (otherOwners === 0) {
          return reply.status(400).send({
            error: {
              code: 'BAD_REQUEST',
              message: 'Cannot demote the last owner of the channel. Transfer ownership first.',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      const [updated] = await db
        .update(banterChannelMemberships)
        .set({ role: body.role })
        .where(eq(banterChannelMemberships.id, targetMembership.id))
        .returning();

      broadcastToChannel(id, {
        type: 'member.role_updated',
        data: { channel_id: id, user_id: userId, role: body.role },
        timestamp: new Date().toISOString(),
      });

      return reply.send({ data: updated });
    },
  );

  // PATCH /v1/channels/:id/me — the caller's own notification settings for
  // this channel: mute and level ('default' follows the user's global
  // default_notification_level). Any member, for their own membership only.
  fastify.patch(
    '/v1/channels/:id/me',
    { preHandler: [requireAuth, requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user;
      if (!user) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Authentication required', details: [], request_id: request.id },
        });
      }
      const parsed = channelMeSchema.safeParse(request.body ?? {});
      if (!parsed.success || Object.keys(parsed.data).length === 0) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Provide is_muted and/or notifications',
            details: parsed.success
              ? []
              : parsed.error.issues.map((i) => ({ field: i.path.join('.'), issue: i.message })),
            request_id: request.id,
          },
        });
      }

      const [updated] = await db
        .update(banterChannelMemberships)
        .set(parsed.data)
        .where(
          and(
            eq(banterChannelMemberships.channel_id, id),
            eq(banterChannelMemberships.user_id, user.id),
          ),
        )
        .returning({
          is_muted: banterChannelMemberships.is_muted,
          notifications: banterChannelMemberships.notifications,
        });
      if (!updated) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Channel not found', details: [], request_id: request.id },
        });
      }

      const data = { channel_id: id, is_muted: updated.is_muted, notifications: updated.notifications };
      // Keep the user's other devices (web tabs, phone) in step.
      broadcastToUser(user.id, {
        type: 'channel.membership_updated',
        data,
        timestamp: new Date().toISOString(),
      });
      return reply.send({ data });
    },
  );

  // POST /v1/channels/:id/mark-read — update last_read_message_id
  fastify.post(
    '/v1/channels/:id/mark-read',
    { preHandler: [requireAuth, requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;
      const body = markReadSchema.parse(request.body);

      const now = new Date();

      await db
        .update(banterChannelMemberships)
        .set({
          last_read_message_id: body.message_id,
          last_read_at: now,
        })
        .where(
          and(
            eq(banterChannelMemberships.channel_id, id),
            eq(banterChannelMemberships.user_id, user.id),
          ),
        );

      // Reading the conversation also clears any unified-bell notification rows
      // tied to this channel (the DM / mention / thread_reply rows emitted via
      // notify.ts, all of which carry metadata.channel_id). Without this, the
      // Bam notifications bell keeps showing "New message from X" after the
      // channel has been read — the persistent rows are independent of Banter's
      // per-channel read cursor, so reading the channel never cleared them.
      // Fire-and-forget: a notification-bookkeeping failure must not fail the
      // read.
      await db
        .execute(
          sql`UPDATE notifications SET is_read = true
              WHERE user_id = ${user.id}
                AND is_read = false
                AND metadata->>'channel_id' = ${id}`,
        )
        .catch(() => {});

      // Cache the read position in Redis for fast cross-device lookups
      const redis = (fastify as any).redis as import('ioredis').default | undefined;
      if (redis) {
        const cacheKey = `banter:read:${user.id}:${id}`;
        await redis
          .set(cacheKey, JSON.stringify({ message_id: body.message_id, at: now.toISOString() }), 'EX', 86400)
          .catch(() => {});
      }

      // Broadcast to the user's other devices so they sync the read cursor
      broadcastToUser(user.id, {
        type: 'channel.read_cursor_synced',
        data: {
          channel_id: id,
          message_id: body.message_id,
          read_at: now.toISOString(),
        },
        timestamp: now.toISOString(),
      });

      return reply.send({ data: { success: true } });
    },
  );
}
