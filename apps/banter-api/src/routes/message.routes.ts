import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq, and, or, sql, lt, gt, desc, asc, isNull, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  banterChannels,
  banterChannelMemberships,
  banterMessages,
  banterMessageAttachments,
  banterBookmarks,
  banterPins,
  users,
} from '../db/schema/index.js';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { requireChannelMember } from '../middleware/channel-auth.js';
import { broadcastToChannel } from '../services/realtime.js';
import { extractMentions, resolveMentionsToUsers } from '../services/notification-queue.js';
import {
  emitNotification,
  channelDeepLink,
  dmDeepLink,
  threadDeepLink,
} from '../lib/notify.js';
import { sanitizeContent } from '../lib/sanitize.js';
import { requireUuidParam } from '../lib/params.js';
import { publishBoltEvent } from '../lib/bolt-events.js';
import {
  loadEnrichedChannel,
  loadEnrichedActor,
  loadEnrichedOrg,
  buildMessageUrl,
} from '../lib/bolt-enrich.js';
// §13 Wave 4 scheduled banter
import {
  coercePolicy,
  isInsideQuietHours,
  nextAllowedTime,
} from '../services/quiet-hours.service.js';
import {
  scheduleMessage,
  ScheduledPostError,
} from '../services/scheduled-post.service.js';
// Banter Feed fan-in (docs/plans/banter-feed-design-document.md §10)
import { enqueueFeedFanin } from '../services/feed-queue.js';
import { BANTER_UPLOAD_PREFIX, attachmentDownloadUrl } from '../lib/attachment-download.js';
import { randomUUID } from 'node:crypto';
import { StagedCopyUnsupportedError, StagedObjectNotLandedError, StorageTimeoutError } from '@bigbluebam/storage';
import {
  MATERIALIZE_LEASE_HEARTBEAT_MS,
  claimAttachmentKeys,
  leaseGrantsForPromotion,
  releaseGrantLeases,
  renewGrantLeases,
} from '../lib/upload-grants.js';
import {
  StagedObjectTooLargeError,
  StagedUploadChangedError,
  UploadLeaseLostError,
  materializeStagedUploads,
} from '../lib/staged-uploads.js';
import { getOrgMaxFileSizeBytes } from '../lib/file-limits.js';
import { getBanterStorageDriver } from '../lib/storage-driver.js';

/** Thrown inside the post transaction to roll the grant claim back (issue #168). */
class AttachmentNotAllowed extends Error {
  constructor(public readonly rejected: string[]) {
    super('attachment not allowed');
  }
}

/** Another in-flight post holds the promotion lease on these upload keys (#499). */
class UploadBusy extends Error {
  constructor(
    public readonly keys: string[],
    /** Seconds until the other post's lease lapses if it never finishes (#506). */
    public readonly retryAfterSeconds: number,
  ) {
    super('upload is being attached by another post');
  }
}

/** This post's promotion lease was taken over by another post before the claim (#506). */
class UploadLeaseLost extends Error {
  constructor(public readonly keys: string[]) {
    super('upload lease lost to another post');
  }
}
import { RELATIONSHIP_FLAGS, type FeedDirectRecipient } from '@bigbluebam/shared';

// Attachment descriptors handed back by POST /v1/files/upload. There is no
// pre-message attachment id; the upload stores the object in MinIO and returns
// its storage key + metadata. We turn each descriptor into a
// banter_message_attachments row after the message insert.
const messageAttachmentSchema = z.object({
  // Issue #142: only keys our own upload routes write. Attachments are served by
  // a channel-authorized route, so accepting any key would let a poster expose
  // an arbitrary object (another app's or another org's) to their channel.
  key: z
    .string()
    .min(1)
    .max(1024)
    .refine(
      (k) =>
        k.startsWith(BANTER_UPLOAD_PREFIX) &&
        !k.split('/').some((seg) => seg === '..' || seg === '.' || seg === ''),
      { message: `attachment key must come from POST /v1/files/upload (${BANTER_UPLOAD_PREFIX}...)` },
    ),
  filename: z.string().min(1).max(255),
  content_type: z.string().min(1).max(100),
  size_bytes: z.number().int().nonnegative(),
  // Ignored (the server builds the authorized URL); null since issue #142.
  url: z.string().max(2048).nullable().optional(),
  // thumbnail_key is no longer accepted (issue #162): nothing serves it and it was
  // never checked against the poster's upload grants. Zod strips it if a client
  // still sends it, so older clients keep working.
});

const createMessageSchema = z
  .object({
    // Content may be empty when the message carries attachments (an
    // image-only post). The .min(1) is enforced via the refine below so an
    // attachment-only message is valid but a truly empty post is not.
    content: z.string().max(40000).default(''),
    content_format: z.enum(['html', 'markdown', 'plain']).default('html'),
    thread_parent_id: z.string().uuid().optional(),
    metadata: z.record(z.unknown()).optional(),
    edit_permission: z.enum(['own', 'thread_starter', 'none']).optional(),
    attachments: z.array(messageAttachmentSchema).max(20).optional(),
  // §13 Wave 4 scheduled banter — optional scheduling and quiet-hours opts.
  scheduled_at: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe('ISO-8601 future timestamp to deliver at. Max 30 days out.'),
  defer_if_quiet: z
    .boolean()
    .optional()
    .describe(
      'If true and an immediate post falls in a quiet window, convert to a scheduled post at the next allowed time.',
    ),
  urgency_override: z
    .boolean()
    .optional()
    .describe(
      'If true AND the channel policy.urgency_override is true, bypass quiet-hours rejection.',
    ),
  })
  .refine((b) => b.content.trim().length > 0 || (b.attachments?.length ?? 0) > 0, {
    message: 'Message must have content or at least one attachment',
    path: ['content'],
  });

const updateMessageSchema = z.object({
  content: z.string().min(1).max(40000),
});

export default async function messageRoutes(fastify: FastifyInstance) {
  // GET /v1/channels/:id/messages — cursor-based pagination
  fastify.get(
    '/v1/channels/:id/messages',
    { preHandler: [requireAuth, requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;
      const query = request.query as {
        before?: string;
        after?: string;
        cursor?: string;
        limit?: string;
      };

      // `cursor` is an alias for `before` (used by frontend's infinite query)
      const beforeCursor = query.before || query.cursor;

      const limit = Math.min(Number.parseInt(query.limit || '50', 10), 100);

      // Verify membership or public channel
      const [channel] = await db
        .select()
        .from(banterChannels)
        .where(and(eq(banterChannels.id, id), eq(banterChannels.org_id, user.org_id)))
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

      // Channel listing shows top-level messages, plus thread replies
      // that the author opted to mirror into the channel via the
      // "Also send to channel" checkbox. The partial index
      // banter_messages_channel_broadcast_idx (migration 0142) keeps
      // the OR cheap. (or() is typed `SQL | undefined` for the zero-arg
      // case; with two static args it can't be undefined, and the
      // fallback preserves the dominant top-level filter.)
      const broadcastFilter =
        or(
          isNull(banterMessages.thread_parent_id),
          eq(banterMessages.also_sent_to_channel, true),
        ) ?? isNull(banterMessages.thread_parent_id);

      const conditions = [
        eq(banterMessages.channel_id, id),
        eq(banterMessages.is_deleted, false),
        broadcastFilter,
      ];

      if (beforeCursor) {
        conditions.push(
          lt(
            banterMessages.created_at,
            sql`(SELECT created_at FROM banter_messages WHERE id = ${beforeCursor})`,
          ),
        );
      }

      if (query.after) {
        conditions.push(
          gt(
            banterMessages.created_at,
            sql`(SELECT created_at FROM banter_messages WHERE id = ${query.after})`,
          ),
        );
      }

      const orderDir = query.after ? asc(banterMessages.created_at) : desc(banterMessages.created_at);

      const messages = await db
        .select({
          message: banterMessages,
          author: {
            id: users.id,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
          },
        })
        .from(banterMessages)
        .innerJoin(users, eq(banterMessages.author_id, users.id))
        .where(and(...conditions))
        .orderBy(orderDir)
        .limit(limit);

      // If fetching with ?after, reverse to get newest-last ordering
      if (query.after) {
        messages.reverse();
      }

      // Per-current-user bookmark state, so each message row can render a
      // persistent "bookmarked" indicator. The list otherwise carried no
      // bookmark state at all, so a bookmark was invisible on re-render —
      // the user saw the transient confirmation pill once and nothing after.
      // One set-based lookup for the whole page (not a subquery per row).
      const pageMessageIds = messages.map((row) => row.message.id);
      const bookmarkedMessageIds =
        pageMessageIds.length > 0
          ? new Set(
              (
                await db
                  .select({ message_id: banterBookmarks.message_id })
                  .from(banterBookmarks)
                  .where(
                    and(
                      eq(banterBookmarks.user_id, user.id),
                      inArray(banterBookmarks.message_id, pageMessageIds),
                    ),
                  )
              ).map((r) => r.message_id),
            )
          : new Set<string>();

      // Pin state is channel-wide (a banter_pins row, visible to everyone), not
      // per-user. Same set-based lookup so a pinned message renders pinned on
      // re-render instead of the old hardcoded is_pinned:false.
      const pinnedMessageIds =
        pageMessageIds.length > 0
          ? new Set(
              (
                await db
                  .select({ message_id: banterPins.message_id })
                  .from(banterPins)
                  .where(
                    and(
                      eq(banterPins.channel_id, id),
                      inArray(banterPins.message_id, pageMessageIds),
                    ),
                  )
              ).map((r) => r.message_id),
            )
          : new Set<string>();

      // Attachments for the whole page in one query, grouped by message. The
      // list previously hardcoded attachments:[] so uploaded files never
      // rendered on re-render. Field names match the frontend Attachment shape
      // (id, filename, mime_type, size, url).
      const attachmentsByMessage = new Map<
        string,
        Array<{ id: string; filename: string; mime_type: string; size: number; url: string }>
      >();
      if (pageMessageIds.length > 0) {
        const attRows = await db
          .select({
            id: banterMessageAttachments.id,
            message_id: banterMessageAttachments.message_id,
            filename: banterMessageAttachments.filename,
            content_type: banterMessageAttachments.content_type,
            size_bytes: banterMessageAttachments.size_bytes,
            storage_key: banterMessageAttachments.storage_key,
          })
          .from(banterMessageAttachments)
          .where(inArray(banterMessageAttachments.message_id, pageMessageIds));
        for (const a of attRows) {
          const list = attachmentsByMessage.get(a.message_id) ?? [];
          list.push({
            id: a.id,
            filename: a.filename,
            mime_type: a.content_type,
            size: a.size_bytes,
            url: attachmentDownloadUrl(id, a.id),
          });
          attachmentsByMessage.set(a.message_id, list);
        }
      }

      const data = messages.map((row) => ({
        ...row.message,
        author_id: row.message.author_id,
        author_display_name: row.author.display_name,
        author_avatar_url: row.author.avatar_url,
        is_bot: row.message.is_bot ?? false,
        is_pinned: pinnedMessageIds.has(row.message.id),
        is_bookmarked: bookmarkedMessageIds.has(row.message.id),
        is_edited: row.message.is_edited ?? false,
        thread_reply_count: row.message.reply_count ?? 0,
        thread_latest_reply_at: row.message.last_reply_at ?? null,
        reactions: [],
        attachments: attachmentsByMessage.get(row.message.id) ?? [],
      }));

      // Cursor for pagination: use the last message's ID
      const nextCursor = messages.length === limit && data.length > 0
        ? (data[data.length - 1]?.id ?? null)
        : null;

      return reply.send({
        data,
        next_cursor: nextCursor,
        has_more: messages.length === limit,
      });
    },
  );

  // POST /v1/channels/:id/messages — post message
  fastify.post(
    '/v1/channels/:id/messages',
    { preHandler: [requireAuth, fastify.requireCan('banter.channel_message.create'), requireScope('read_write'), requireChannelMember] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;
      const body = createMessageSchema.parse(request.body);

      // Viewer role is read-only at the channel scope. Org-level admins /
      // owners / superusers are not affected (they bypass channel roles in
      // other places too, and requireChannelMember will have synthesized a
      // fake 'owner' membership for them).
      const viewerCtx = request.channelContext;
      if (
        viewerCtx &&
        viewerCtx.membership.role === 'viewer' &&
        !user.is_superuser &&
        !['owner', 'admin'].includes(user.role)
      ) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'Viewer role is read-only in this channel',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Sanitize content with DOMPurify (allowlisted tags/attributes only)
      const sanitizedContent = sanitizeContent(body.content);

      // Strip HTML tags for plain text
      const contentPlain = sanitizedContent.replace(/<[^>]*>/g, '').slice(0, 500);

      // §13 Wave 4 scheduled banter — load channel (with quiet-hours policy)
      // and branch on scheduled_at / quiet-hours. Done once per POST; the
      // immediate path and the deferred path share the same sanitized content.
      const [channelRow] = await db
        .select({
          id: banterChannels.id,
          org_id: banterChannels.org_id,
          quiet_hours_policy: banterChannels.quiet_hours_policy,
        })
        .from(banterChannels)
        .where(and(eq(banterChannels.id, id), eq(banterChannels.org_id, user.org_id)))
        .limit(1);

      if (!channelRow) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // A reply's parent must exist in this channel. The banter_messages reference trigger
      // (0361, #368) would reject a missing parent with 23503 anyway; answer it as a 404
      // instead of a 500, and keep replies from crossing channels.
      if (body.thread_parent_id) {
        const [parent] = await db
          .select({ id: banterMessages.id })
          .from(banterMessages)
          .where(and(eq(banterMessages.id, body.thread_parent_id), eq(banterMessages.channel_id, id)))
          .limit(1);
        if (!parent) {
          return reply.status(404).send({
            error: {
              code: 'THREAD_PARENT_NOT_FOUND',
              message: 'The message this reply belongs to does not exist in this channel',
              details: [{ field: 'thread_parent_id', issue: 'not found' }],
              request_id: request.id,
            },
          });
        }
      }

      const policy = coercePolicy(channelRow.quiet_hours_policy);
      const now = new Date();

      // ── Scheduled path ────────────────────────────────────────────────
      if (body.scheduled_at) {
        const scheduledAt = new Date(body.scheduled_at);
        if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() <= now.getTime()) {
          return reply.status(400).send({
            error: {
              code: 'INVALID_SCHEDULED_AT',
              message: 'scheduled_at must be a future ISO-8601 timestamp',
              details: [{ field: 'scheduled_at', issue: 'in past or invalid' }],
              request_id: request.id,
            },
          });
        }
        try {
          const scheduled = await scheduleMessage({
            org_id: user.org_id,
            channel_id: id,
            author_id: user.id,
            content: sanitizedContent,
            content_format: body.content_format,
            thread_parent_id: body.thread_parent_id ?? null,
            metadata: body.metadata ?? {},
            scheduled_at: scheduledAt,
            defer_reason: 'scheduled',
          });
          // Bolt event (fire-and-forget)
          void publishBoltEvent(
            'message.scheduled',
            'banter',
            {
              scheduled_message_id: scheduled.id,
              channel_id: id,
              channel_name: null,
              author_id: user.id,
              scheduled_at: scheduled.scheduled_at.toISOString(),
              defer_reason: scheduled.defer_reason,
              org: { id: user.org_id },
            },
            user.org_id,
            user.id,
            'user',
          ).catch(() => {});
          return reply.status(202).send({
            data: {
              scheduled: true,
              scheduled_message_id: scheduled.id,
              scheduled_at: scheduled.scheduled_at.toISOString(),
              defer_reason: scheduled.defer_reason,
            },
          });
        } catch (err) {
          if (err instanceof ScheduledPostError) {
            const status =
              err.code === 'SCHEDULED_AT_IN_PAST' || err.code === 'INVALID_SCHEDULED_AT'
                ? 400
                : err.code === 'SCHEDULED_AT_HORIZON_EXCEEDED'
                  ? 400
                  : 500;
            return reply.status(status).send({
              error: {
                code: err.code,
                message: err.message,
                details: [],
                request_id: request.id,
              },
            });
          }
          throw err;
        }
      }

      // ── Immediate path: evaluate quiet hours ──────────────────────────
      if (policy && isInsideQuietHours(policy, now)) {
        const policyAllowsOverride = policy.urgency_override === true;
        const callerUrgent = body.urgency_override === true;
        if (callerUrgent && policyAllowsOverride) {
          // Post immediately — fall through.
        } else if (body.defer_if_quiet) {
          const nextAt = nextAllowedTime(policy, now);
          try {
            const scheduled = await scheduleMessage({
              org_id: user.org_id,
              channel_id: id,
              author_id: user.id,
              content: sanitizedContent,
              content_format: body.content_format,
              thread_parent_id: body.thread_parent_id ?? null,
              metadata: body.metadata ?? {},
              scheduled_at: nextAt,
              defer_reason: 'quiet_hours',
            });
            // Bolt events (fire-and-forget)
            void publishBoltEvent(
              'message.scheduled',
              'banter',
              {
                scheduled_message_id: scheduled.id,
                channel_id: id,
                channel_name: null,
                author_id: user.id,
                scheduled_at: scheduled.scheduled_at.toISOString(),
                defer_reason: scheduled.defer_reason,
                org: { id: user.org_id },
              },
              user.org_id,
              user.id,
              'user',
            ).catch(() => {});
            void publishBoltEvent(
              'message.quiet_hours_deferred',
              'banter',
              {
                original_requested_at: now.toISOString(),
                new_scheduled_at: scheduled.scheduled_at.toISOString(),
                channel_id: id,
                policy: {
                  timezone: policy.timezone,
                  allowed_hours: policy.allowed_hours,
                },
              },
              user.org_id,
              user.id,
              'user',
            ).catch(() => {});
            return reply.status(202).send({
              data: {
                scheduled: true,
                scheduled_message_id: scheduled.id,
                scheduled_at: scheduled.scheduled_at.toISOString(),
                defer_reason: scheduled.defer_reason,
              },
            });
          } catch (err) {
            if (err instanceof ScheduledPostError) {
              return reply.status(500).send({
                error: {
                  code: err.code,
                  message: err.message,
                  details: [],
                  request_id: request.id,
                },
              });
            }
            throw err;
          }
        } else {
          // Rejection — either caller did not request override, or policy
          // forbids override, or neither flag was set.
          return reply.status(409).send({
            error: {
              code: 'QUIET_HOURS',
              message: 'Channel is currently in a quiet-hours window',
              details: [
                {
                  field: 'channel',
                  issue: 'quiet_hours',
                  next_allowed_at: nextAllowedTime(policy, now).toISOString(),
                  timezone: policy.timezone,
                },
              ],
              request_id: request.id,
            },
          });
        }
      }

      // Issue #156: each attachment key must be the poster's own unposted upload
      // (its grant is consumed here), or already originally attached in THIS
      // channel. Anything else is a key the poster saw somewhere and may not
      // re-share; refuse before anything is written.
      //
      // Issue #168: the grant claim, the message row, its attachment rows, the
      // attachment_count stamp and the channel/thread denormalization are ONE
      // transaction. A failure (or a crash, or a dropped connection) anywhere
      // before commit rolls every one of them back, grants included, so a retry
      // finds the grants intact and no stray text-only message is left behind.
      // The broadcast and notification fan-out stay after commit.
      let message: typeof banterMessages.$inferSelect | undefined;
      let createdAttachments: Array<{
        id: string;
        filename: string;
        mime_type: string;
        size: number;
        url: string;
      }> = [];
      let realSizes = new Map<string, number>();
      const attachmentKeys = (body.attachments ?? []).map((a) => a.key);
      const leaseToken = randomUUID();
      let leasedKeys: string[] = [];
      try {
        // #493: a presigned upload's bytes sit at a staging key its URL can still overwrite; they
        // are moved to the write-once final key when the message is posted.
        // #499: that move (object-storage stat + copy, each bounded) runs BEFORE the transaction
        // opens, following Bin's completion order, so a slow or stalled object store never holds
        // a pooled connection or the grant row lock. The poster first takes a short promotion
        // lease on each of their own live grants (its own statement), which serializes concurrent
        // posts of one key across the copy, as the grant row lock used to. A key another post is
        // promoting right now is a 409. The transaction below then claims only grants this post
        // leased (or unleased ones), so the copy and the claim belong to the same post.
        if (attachmentKeys.length > 0) {
          const storage = getBanterStorageDriver();
          if (storage) {
            const lease = await leaseGrantsForPromotion({
              keys: attachmentKeys,
              orgId: user.org_id,
              userId: user.id,
              token: leaseToken,
            });
            leasedKeys = lease.leased;
            if (lease.busy.length > 0) throw new UploadBusy(lease.busy, lease.retryAfterSeconds);
            if (leasedKeys.length > 0) {
              // #506: the lease is short and kept alive. A heartbeat renews every leased key while
              // the promotion runs, and the promotion renews (and re-checks) a key's lease before
              // copying it and before any delete, so it stops, and deletes nothing, once another
              // post has taken the key over. A pod that dies here frees the keys within
              // MATERIALIZE_LEASE_SECONDS.
              const held = leasedKeys;
              const heartbeat = setInterval(() => {
                renewGrantLeases(held, leaseToken).catch((renewErr) =>
                  request.log.warn({ err: renewErr }, 'banter post: renewing upload grant leases failed'),
                );
              }, MATERIALIZE_LEASE_HEARTBEAT_MS);
              heartbeat.unref?.();
              try {
                // #496: the staged object's real size is checked against the org limit before it
                // is copied, and the attachment rows record what was actually stored.
                realSizes = await materializeStagedUploads(storage, leasedKeys, {
                  maxBytes: await getOrgMaxFileSizeBytes(user.org_id),
                  ownsKey: async (key) => (await renewGrantLeases([key], leaseToken)).includes(key),
                });
              } finally {
                clearInterval(heartbeat);
              }
            }
          }
        }

        await db.transaction(async (tx) => {
          if (attachmentKeys.length > 0) {
            const result = await claimAttachmentKeys(
              {
                keys: attachmentKeys,
                orgId: user.org_id,
                userId: user.id,
                channelId: id,
                leaseToken,
                // #506: a key this post promoted is claimed only while its grant still carries
                // this post's token; otherwise another post owns it and this one must not commit.
                leasedKeys,
              },
              tx,
            );
            if (!result.ok) {
              if ('lost' in result) throw new UploadLeaseLost(result.lost);
              throw new AttachmentNotAllowed(result.rejected);
            }
          }

          [message] = await tx
            .insert(banterMessages)
            .values({
              channel_id: id,
              author_id: user.id,
              thread_parent_id: body.thread_parent_id ?? null,
              content: sanitizedContent,
              content_plain: contentPlain,
              content_format: body.content_format,
              metadata: body.metadata ?? {},
              edit_permission: body.edit_permission ?? 'own',
            })
            .returning();

          // Persist any uploaded attachments now that we have the message id.
          // Each descriptor came from POST /v1/files/upload (storage key +
          // metadata). We insert one banter_message_attachments row per file and
          // stamp attachment_count so list/read endpoints can surface them.
          if (message && body.attachments && body.attachments.length > 0) {
            const messageId = message.id;
            const inserted = await tx
              .insert(banterMessageAttachments)
              .values(
                body.attachments.map((a) => ({
                  message_id: messageId,
                  uploader_id: user.id,
                  filename: a.filename,
                  content_type: a.content_type,
                  size_bytes: realSizes.get(a.key) ?? a.size_bytes,
                  storage_key: a.key,
                })),
              )
              .returning();

            await tx
              .update(banterMessages)
              .set({ attachment_count: inserted.length })
              .where(eq(banterMessages.id, messageId));

            createdAttachments = inserted.map((a) => ({
              id: a.id,
              filename: a.filename,
              mime_type: a.content_type,
              size: a.size_bytes,
              url: attachmentDownloadUrl(id, a.id),
            }));
          }

          // Update channel denormalized fields
          await tx
            .update(banterChannels)
            .set({
              last_message_at: new Date(),
              last_message_preview: contentPlain.slice(0, 200),
              message_count: sql`${banterChannels.message_count} + 1`,
            })
            .where(eq(banterChannels.id, id));

          // If this is a thread reply, update the parent message
          if (body.thread_parent_id) {
            await tx
              .update(banterMessages)
              .set({
                reply_count: sql`${banterMessages.reply_count} + 1`,
                last_reply_at: new Date(),
                reply_user_ids: sql`(
                  SELECT array_agg(DISTINCT uid) FROM (
                    SELECT unnest(reply_user_ids) AS uid FROM banter_messages WHERE id = ${body.thread_parent_id}
                    UNION SELECT ${user.id}::uuid
                  ) sub LIMIT 5
                )`,
              })
              .where(eq(banterMessages.id, body.thread_parent_id));
          }
        });
      } catch (err) {
        if (err instanceof AttachmentNotAllowed) {
          return reply.status(400).send({
            error: {
              code: 'ATTACHMENT_NOT_ALLOWED',
              message:
                'One or more attachments were not uploaded by you for this message. Upload the file again and attach the new upload.',
              details: err.rejected.map((key) => ({ field: 'attachments', issue: 'not_your_upload', key })),
              request_id: request.id,
            },
          });
        }
        if (err instanceof StagedObjectTooLargeError) {
          // #496: the presigned PUT carried more than the org allows. The staged object is
          // already deleted, nothing was copied and nothing was posted (the transaction never
          // opened); a smaller file uploaded again can be attached.
          return reply.status(413).send({
            error: {
              code: 'FILE_TOO_LARGE',
              message: `An attached file is ${err.size} bytes, over this workspace's maximum of ${err.maxBytes} bytes. Upload a smaller file.`,
              details: [{ field: 'attachments', issue: 'too_large', key: err.finalKey, max_size_bytes: err.maxBytes }],
              request_id: request.id,
            },
          });
        }
        if (err instanceof StagedUploadChangedError) {
          // #493: the presigned upload was overwritten while it was being attached. Nothing was
          // posted and the grant is intact, so posting again attaches the bytes as they are now.
          return reply.status(409).send({
            error: {
              code: 'CONFLICT',
              message: 'An attached file changed while the message was being posted. Post the message again.',
              details: [{ field: 'attachments', issue: 'upload_changed', key: err.key }],
              request_id: request.id,
            },
          });
        }
        if (err instanceof UploadBusy) {
          // #499: another post of the same upload is moving its bytes right now. #506: Retry-After
          // is the time left on that post's lease: when it is still running it renews the lease
          // and finishes sooner; when its pod died, the key is free once the lease lapses.
          reply.header('Retry-After', String(err.retryAfterSeconds));
          return reply.status(409).send({
            error: {
              code: 'CONFLICT',
              message: `An attached file is still being attached to another message. Check whether that message was posted, or try again in ${err.retryAfterSeconds} seconds.`,
              details: err.keys.map((key) => ({
                field: 'attachments',
                issue: 'upload_in_progress',
                key,
                retry_after_seconds: err.retryAfterSeconds,
              })),
              request_id: request.id,
            },
          });
        }
        if (err instanceof UploadLeaseLost || err instanceof UploadLeaseLostError) {
          // #506: this post took too long and another post of the same upload took it over. This
          // post committed nothing and removed nothing; the other post owns the file now.
          const keys = err instanceof UploadLeaseLost ? err.keys : [err.key];
          return reply.status(409).send({
            error: {
              code: 'CONFLICT',
              message:
                'This message was not posted: another post of the same file took over while it was being attached. Check whether that message was posted before posting again.',
              details: keys.map((key) => ({ field: 'attachments', issue: 'upload_lease_lost', key })),
              request_id: request.id,
            },
          });
        }
        if (
          err instanceof StorageTimeoutError ||
          err instanceof StagedObjectNotLandedError ||
          err instanceof StagedCopyUnsupportedError
        ) {
          // #499: object storage is slow, down, or cannot copy. Only posts that attach a
          // presigned upload are affected; nothing was posted, and posting again retries.
          request.log.error({ err }, 'banter post: attaching a presigned upload failed in object storage');
          return reply.status(err.statusCode).send({
            error: {
              code: err.code,
              message: 'An attached file could not be stored right now. Post the message again in a moment.',
              details: [],
              request_id: request.id,
            },
          });
        }
        throw err;
      } finally {
        // #499: a successful post deleted the leased grants (a no-op here); a failed one frees
        // them so the uploader can post again at once. Best effort: a lease also lapses on its own.
        if (leasedKeys.length > 0) {
          await releaseGrantLeases(leasedKeys, leaseToken).catch((releaseErr) =>
            request.log.warn({ err: releaseErr }, 'banter post: releasing upload grant leases failed'),
          );
        }
      }

      broadcastToChannel(id, {
        type: 'message.created',
        data: {
          message: {
            ...message,
            attachment_count: createdAttachments.length,
            attachments: createdAttachments,
            author: {
              id: user.id,
              display_name: user.display_name,
              avatar_url: user.avatar_url,
            },
          },
        },
        timestamp: new Date().toISOString(),
      });

      // ── Dispatch notifications (async, non-blocking) ─────────────
      (async () => {
        try {
          if (!message) return;
          // Get channel info for notification context
          const [ch] = await db
            .select({
              name: banterChannels.name,
              slug: banterChannels.slug,
              type: banterChannels.type,
              org_id: banterChannels.org_id,
            })
            .from(banterChannels)
            .where(eq(banterChannels.id, id))
            .limit(1);
          if (!ch) return;

          // Track everyone we notified so thread-reply doesn't double-fire
          // on top of an @mention.
          const notified = new Set<string>([user.id]);

          // ── @mention notifications (highest priority) ──
          const mentionedNames = extractMentions(body.content);
          if (mentionedNames.length > 0) {
            const mentionedUsers = await resolveMentionsToUsers(ch.org_id, mentionedNames);
            for (const mu of mentionedUsers) {
              if (notified.has(mu.id)) continue;
              notified.add(mu.id);
              const deep_link = body.thread_parent_id
                ? threadDeepLink(ch.slug, body.thread_parent_id, message.id)
                : ch.type === 'dm' || ch.type === 'group_dm'
                  ? dmDeepLink(id, message.id)
                  : channelDeepLink(ch.slug, message.id);
              await emitNotification({
                user_id: mu.id,
                org_id: ch.org_id,
                title: `${user.display_name} mentioned you in #${ch.name}`,
                body: contentPlain,
                category: 'mention',
                deep_link,
                metadata: {
                  channel_id: id,
                  channel_name: ch.name,
                  channel_slug: ch.slug,
                  message_id: message.id,
                  thread_parent_id: body.thread_parent_id ?? null,
                },
              });
            }
          }

          // ── DM notifications ──
          if (ch.type === 'dm' || ch.type === 'group_dm') {
            const members = await db
              .select({ user_id: banterChannelMemberships.user_id })
              .from(banterChannelMemberships)
              .where(eq(banterChannelMemberships.channel_id, id));
            for (const m of members) {
              if (notified.has(m.user_id)) continue;
              notified.add(m.user_id);
              await emitNotification({
                user_id: m.user_id,
                org_id: ch.org_id,
                title: `New message from ${user.display_name}`,
                body: contentPlain,
                category: 'dm',
                deep_link: dmDeepLink(id, message.id),
                metadata: {
                  channel_id: id,
                  message_id: message.id,
                },
              });
            }
          }

          // ── Thread reply notifications ──
          // Notify the thread STARTER plus everyone who has already
          // posted in the thread (minus the current author and anyone
          // already notified via @mention above).
          if (body.thread_parent_id) {
            const [parentMsg] = await db
              .select({ author_id: banterMessages.author_id })
              .from(banterMessages)
              .where(eq(banterMessages.id, body.thread_parent_id))
              .limit(1);
            if (!parentMsg) return;

            // Prior posters in the thread (distinct authors).
            const priorPosters = await db
              .select({ author_id: banterMessages.author_id })
              .from(banterMessages)
              .where(
                and(
                  eq(banterMessages.thread_parent_id, body.thread_parent_id),
                  eq(banterMessages.is_deleted, false),
                ),
              );

            const recipients = new Set<string>([parentMsg.author_id]);
            for (const p of priorPosters) recipients.add(p.author_id);

            for (const rid of recipients) {
              if (notified.has(rid)) continue;
              notified.add(rid);
              await emitNotification({
                user_id: rid,
                org_id: ch.org_id,
                title: `${user.display_name} replied to a thread in #${ch.name}`,
                body: contentPlain,
                category: 'thread_reply',
                deep_link: threadDeepLink(ch.slug, body.thread_parent_id, message.id),
                metadata: {
                  channel_id: id,
                  channel_name: ch.name,
                  channel_slug: ch.slug,
                  message_id: message.id,
                  thread_parent_id: body.thread_parent_id,
                },
              });
            }
          }
        } catch {
          // Non-critical: don't let notification failures affect message delivery
        }
      })();

      // ── Banter Feed fan-in (async, non-blocking) ─────────────────
      // Enqueue one fan-in job per channel message. The worker resolves
      // channel followers (Path B) and writes the per-user feed entries; the
      // direct recipients (mentions + thread participants) are resolved here.
      // DMs route to the DM view and never enter the Feed (§12.2).
      (async () => {
        try {
          if (!message) return;
          const [fch] = await db
            .select({
              type: banterChannels.type,
              org_id: banterChannels.org_id,
              project_id: banterChannels.project_id,
            })
            .from(banterChannels)
            .where(eq(banterChannels.id, id))
            .limit(1);
          if (!fch) return;
          if (fch.type === 'dm' || fch.type === 'group_dm') return; // DMs excluded

          const isThreadReply = !!body.thread_parent_id;
          const directRecipients: FeedDirectRecipient[] = [];

          // @mentioned users → banter.mention (direct, highest priority).
          const mentionedNames = extractMentions(body.content);
          const mentionedIds: string[] = [];
          if (mentionedNames.length > 0) {
            const mentionedUsers = await resolveMentionsToUsers(fch.org_id, mentionedNames);
            for (const mu of mentionedUsers) {
              if (mu.id === user.id) continue;
              mentionedIds.push(mu.id);
              directRecipients.push({
                user_id: mu.id,
                relationship_flags: RELATIONSHIP_FLAGS.MENTIONED,
                category: 'banter.mention',
              });
            }
          }

          // Thread participants → banter.thread.reply (direct).
          if (isThreadReply && body.thread_parent_id) {
            const [parent] = await db
              .select({ author_id: banterMessages.author_id })
              .from(banterMessages)
              .where(eq(banterMessages.id, body.thread_parent_id))
              .limit(1);
            if (parent && parent.author_id !== user.id) {
              directRecipients.push({
                user_id: parent.author_id,
                relationship_flags: RELATIONSHIP_FLAGS.AUTHOR,
                category: 'banter.thread.reply',
              });
            }
            const priorPosters = await db
              .select({ author_id: banterMessages.author_id })
              .from(banterMessages)
              .where(
                and(
                  eq(banterMessages.thread_parent_id, body.thread_parent_id),
                  eq(banterMessages.is_deleted, false),
                ),
              );
            for (const p of priorPosters) {
              if (p.author_id === user.id) continue;
              directRecipients.push({
                user_id: p.author_id,
                relationship_flags: RELATIONSHIP_FLAGS.COMMENTER,
                category: 'banter.thread.reply',
              });
            }
          }

          const createdAtIso =
            message.created_at instanceof Date
              ? message.created_at.toISOString()
              : new Date(message.created_at as unknown as string).toISOString();

          await enqueueFeedFanin({
            entity_type: 'banter.message',
            entity_id: message.id,
            source: 'banter',
            org_id: fch.org_id,
            actor_id: user.id,
            root_entity_type: isThreadReply ? 'banter.message' : null,
            root_entity_id: body.thread_parent_id ?? null,
            channel_id: id,
            project_id: fch.project_id ?? null,
            published_at: createdAtIso,
            last_activity_at: createdAtIso,
            engagement_count: 0,
            direct_recipients: directRecipients,
            broad_category: isThreadReply ? 'banter.thread.reply' : 'banter.channel_post',
            broad_scope: 'channel',
            mentioned_user_ids: mentionedIds,
          });
        } catch {
          // Non-critical: feed fan-in must not affect message delivery.
        }
      })();

      // Bolt workflow event (fire-and-forget) — payload shape must match the
      // catalog declared in apps/bolt-api/src/services/event-catalog.ts so that
      // rule templates like {{ event.channel.handle }} or
      // {{ event.actor.email }} resolve correctly.
      (async () => {
        try {
          if (!message) return;
          const [enrichedChannel, enrichedActor, enrichedOrg] = await Promise.all([
            loadEnrichedChannel(id),
            loadEnrichedActor(user.id),
            loadEnrichedOrg(user.org_id),
          ]);

          const mentions = extractMentions(body.content);
          const messageUrl = buildMessageUrl(
            enrichedChannel,
            message.id,
            message.thread_parent_id,
          );

          await publishBoltEvent(
            'message.posted',
            'banter',
            {
              message: {
                id: message.id,
                content: message.content_plain ?? message.content,
                content_html: message.content,
                url: messageUrl,
                thread_parent_id: message.thread_parent_id,
                is_reply: !!message.thread_parent_id,
                mentions,
                // TODO: include attachments — banterMessageAttachments are
                // written separately after the message insert, so they
                // aren't yet attached when this producer fires.
                attachments: [],
                created_at: message.created_at,
              },
              channel: {
                id: enrichedChannel.id,
                name: enrichedChannel.name,
                handle: enrichedChannel.handle,
                type: enrichedChannel.type,
                url: enrichedChannel.url,
              },
              actor: enrichedActor,
              org: enrichedOrg,
            },
            user.org_id,
            user.id,
            'user',
          );

          // Fan out message.mentioned — once per successfully-resolved
          // mentioned user. We reuse the same extractMentions() tokens and
          // resolve them via the shared handle/display_name resolver (same
          // matching the notification + feed fan-in paths use above).
          if (mentions.length > 0) {
            const mentionedUsers = await resolveMentionsToUsers(user.org_id, mentions);
            for (const mu of mentionedUsers) {
              await publishBoltEvent(
                'message.mentioned',
                'banter',
                {
                  message: {
                    id: message.id,
                    content: message.content_plain ?? message.content,
                    url: messageUrl,
                  },
                  mentioned_user: {
                    id: mu.id,
                    name: mu.display_name,
                    email: mu.email,
                  },
                  channel: {
                    id: enrichedChannel.id,
                    name: enrichedChannel.name,
                    handle: enrichedChannel.handle,
                    type: enrichedChannel.type,
                    url: enrichedChannel.url,
                  },
                  actor: enrichedActor,
                  org: enrichedOrg,
                },
                user.org_id,
                user.id,
                'user',
              );
            }
          }
        } catch {
          // Fire-and-forget — never affect message delivery
        }
      })();

      return reply.status(201).send({
        data: {
          ...message,
          attachment_count: createdAttachments.length,
          attachments: createdAttachments,
        },
      });
    },
  );

  // GET /v1/messages/:id — single message with thread summary
  fastify.get(
    '/v1/messages/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const id = requireUuidParam(request, reply, 'id');
      if (id === null) return reply;
      const user = request.user!;

      const [row] = await db
        .select({
          message: banterMessages,
          author: {
            id: users.id,
            display_name: users.display_name,
            avatar_url: users.avatar_url,
          },
        })
        .from(banterMessages)
        .innerJoin(users, eq(banterMessages.author_id, users.id))
        .where(and(eq(banterMessages.id, id), eq(banterMessages.is_deleted, false)))
        .limit(1);

      if (!row) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Message not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Verify the user is a member of the message's channel
      const [channel] = await db
        .select()
        .from(banterChannels)
        .where(eq(banterChannels.id, row.message.channel_id))
        .limit(1);

      const [membership] = await db
        .select()
        .from(banterChannelMemberships)
        .where(
          and(
            eq(banterChannelMemberships.channel_id, row.message.channel_id),
            eq(banterChannelMemberships.user_id, user.id),
          ),
        )
        .limit(1);

      if (!membership) {
        const isDm = channel && (channel.type === 'dm' || channel.type === 'group_dm');
        const hasOrgOverride =
          !isDm &&
          channel &&
          channel.org_id === user.org_id &&
          (user.is_superuser || ['owner', 'admin'].includes(user.role));

        if (!hasOrgOverride) {
          return reply.status(404).send({
            error: {
              code: 'NOT_FOUND',
              message: 'Message not found',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      const attRows = await db
        .select({
          id: banterMessageAttachments.id,
          filename: banterMessageAttachments.filename,
          content_type: banterMessageAttachments.content_type,
          size_bytes: banterMessageAttachments.size_bytes,
          storage_key: banterMessageAttachments.storage_key,
        })
        .from(banterMessageAttachments)
        .where(eq(banterMessageAttachments.message_id, row.message.id));

      return reply.send({
        data: {
          ...row.message,
          author: row.author,
          attachments: attRows.map((a) => ({
            id: a.id,
            filename: a.filename,
            mime_type: a.content_type,
            size: a.size_bytes,
            url: attachmentDownloadUrl(row.message.channel_id, a.id),
          })),
        },
      });
    },
  );

  // PATCH /v1/messages/:id — edit (own only)
  fastify.patch(
    '/v1/messages/:id',
    { preHandler: [requireAuth, fastify.requireCan('banter.message.edit'), requireScope('read_write')] },
    async (request, reply) => {
      const id = requireUuidParam(request, reply, 'id');
      if (id === null) return reply;
      const user = request.user!;
      const body = updateMessageSchema.parse(request.body);

      const [existing] = await db
        .select({ message: banterMessages })
        .from(banterMessages)
        .innerJoin(banterChannels, eq(banterChannels.id, banterMessages.channel_id))
        .where(
          and(
            eq(banterMessages.id, id),
            eq(banterMessages.is_deleted, false),
            eq(banterChannels.org_id, user.org_id),
          ),
        )
        .limit(1)
        .then((rows) => rows.map((r) => r.message));

      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Message not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Message-level edit_permission controls who can mutate this row.
      //   - 'own' (default): only the author.
      //   - 'thread_starter': the author, plus the starter of the thread
      //     this message belongs to (if any).
      //   - 'none': nobody can edit (not even the author).
      // Org admins / owners / superusers can always edit (they have
      // moderation powers independent of the per-message setting).
      const editPermission = (existing.edit_permission ?? 'own') as
        | 'own'
        | 'thread_starter'
        | 'none';
      const isOrgStaff =
        user.is_superuser || ['owner', 'admin'].includes(user.role);

      let canEdit = false;
      if (isOrgStaff) {
        canEdit = true;
      } else if (editPermission === 'none') {
        canEdit = false;
      } else if (editPermission === 'own') {
        canEdit = existing.author_id === user.id;
      } else if (editPermission === 'thread_starter') {
        if (existing.author_id === user.id) {
          canEdit = true;
        } else if (existing.thread_parent_id) {
          const [threadRoot] = await db
            .select({ author_id: banterMessages.author_id })
            .from(banterMessages)
            .where(eq(banterMessages.id, existing.thread_parent_id))
            .limit(1);
          canEdit = !!threadRoot && threadRoot.author_id === user.id;
        } else {
          canEdit = false;
        }
      }

      if (!canEdit) {
        return reply.status(403).send({
          error: {
            code: 'FORBIDDEN',
            message:
              editPermission === 'none'
                ? 'Editing is disabled for this message'
                : editPermission === 'thread_starter'
                  ? 'Only the author or the thread starter can edit this message'
                  : 'Can only edit your own messages',
            details: [],
            request_id: request.id,
          },
        });
      }

      const sanitizedEditContent = sanitizeContent(body.content);
      const contentPlain = sanitizedEditContent.replace(/<[^>]*>/g, '').slice(0, 500);

      const [updated] = await db
        .update(banterMessages)
        .set({
          content: sanitizedEditContent,
          content_plain: contentPlain,
          is_edited: true,
          edited_at: new Date(),
        })
        .where(eq(banterMessages.id, id))
        .returning();

      broadcastToChannel(existing.channel_id, {
        type: 'message.updated',
        data: { message: updated },
        timestamp: new Date().toISOString(),
      });

      // Bolt workflow event (fire-and-forget) — payload shape must match the
      // catalog declared in apps/bolt-api/src/services/event-catalog.ts.
      (async () => {
        try {
          if (!updated) return;
          const [enrichedChannel, enrichedActor, enrichedOrg] = await Promise.all([
            loadEnrichedChannel(existing.channel_id),
            loadEnrichedActor(user.id),
            loadEnrichedOrg(user.org_id),
          ]);
          const messageUrl = buildMessageUrl(
            enrichedChannel,
            updated.id,
            updated.thread_parent_id,
          );
          await publishBoltEvent(
            'message.edited',
            'banter',
            {
              message: {
                id: updated.id,
                content: updated.content_plain ?? updated.content,
                content_html: updated.content,
                previous_content: existing.content_plain ?? existing.content,
                url: messageUrl,
                is_edited: updated.is_edited,
                edited_at: updated.edited_at,
              },
              channel: {
                id: enrichedChannel.id,
                name: enrichedChannel.name,
                handle: enrichedChannel.handle,
                type: enrichedChannel.type,
                url: enrichedChannel.url,
              },
              actor: enrichedActor,
              org: enrichedOrg,
            },
            user.org_id,
            user.id,
            'user',
          );
        } catch {
          // Fire-and-forget — never affect message edit
        }
      })();

      return reply.send({ data: updated });
    },
  );

  // DELETE /v1/messages/:id — soft delete (own or admin)
  fastify.delete(
    '/v1/messages/:id',
    { preHandler: [requireAuth, requireScope('read_write')] },
    async (request, reply) => {
      const id = requireUuidParam(request, reply, 'id');
      if (id === null) return reply;
      const user = request.user!;

      const [existing] = await db
        .select({ message: banterMessages })
        .from(banterMessages)
        .innerJoin(banterChannels, eq(banterChannels.id, banterMessages.channel_id))
        .where(
          and(
            eq(banterMessages.id, id),
            eq(banterMessages.is_deleted, false),
            eq(banterChannels.org_id, user.org_id),
          ),
        )
        .limit(1)
        .then((rows) => rows.map((r) => r.message));

      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Message not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      // Check permission: own message or admin/owner
      if (existing.author_id !== user.id && !['owner', 'admin'].includes(user.role)) {
        // Also check channel-level role
        const [membership] = await db
          .select()
          .from(banterChannelMemberships)
          .where(
            and(
              eq(banterChannelMemberships.channel_id, existing.channel_id),
              eq(banterChannelMemberships.user_id, user.id),
            ),
          )
          .limit(1);

        if (!membership || !['owner', 'admin'].includes(membership.role)) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'Insufficient permissions to delete this message',
              details: [],
              request_id: request.id,
            },
          });
        }
      }

      const [deleted] = await db
        .update(banterMessages)
        .set({
          is_deleted: true,
          deleted_at: new Date(),
          deleted_by: user.id,
        })
        .where(eq(banterMessages.id, id))
        .returning();

      broadcastToChannel(existing.channel_id, {
        type: 'message.deleted',
        data: { message_id: id, channel_id: existing.channel_id },
        timestamp: new Date().toISOString(),
      });

      return reply.send({ data: deleted });
    },
  );
}
