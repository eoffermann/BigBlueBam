# Banter mobile parity checklist

A point-in-time map of what web Banter does and the API behind it, for the native mobile client (eoffermann/bigbluebam-mobile). Source: read-only pass over main `f6266202` (2026-12-28, after the device-token, ws-bearer and universal-links merges); paths are repo-relative. All REST paths are as a client calls them: `/banter/api` + the `/v1/...` route (nginx strips `/banter/api/`, `infra/nginx/nginx.conf:121-123`). WS is `/banter/ws` (`nginx.conf:133-134`). Line numbers drift as code changes; treat them as pointers.

**IN PROGRESS** below means work that was not yet on main when this was written: per-channel mute and level (`PATCH /v1/channels/:id/me`, `channel.membership_updated`, `packages/shared/src/banter-notification-level.ts`), on branch `feat/channel-notify-prefs`. Line numbers in `channel.routes.ts` past ~160 are from that branch, about 8 lines below main's.

**Mark used below:** INFERRED means I reasoned it from the code without running anything.

---

## Summary table

| Area | Status | Mobile notes |
|---|---|---|
| Presence | Partial, effectively broken on web | Three systems overlap. Web's WS `presence.update` frame is ignored by the server. DM dots come from `users.last_seen_at`, which only **Bam api** requests bump. Mobile must ping `/b3/api` at least every 5 min, or call `POST /v1/me/presence`. |
| Typing | Complete (server), web sends start only | Send `typing.start` at most every 3 s. Expire after 5 s. Filter out your own user_id. It counts toward the 100 frames/10 s WS limit. |
| Read state / unread | Server complete. Web never marks read. | Mobile must call `POST /v1/channels/:id/mark-read` itself. The count includes your own messages and there is no mention count. There are no read receipts. |
| Notification prefs | Prefs stored but not consumed. Per-channel mute is IN PROGRESS. | No push infrastructure exists anywhere. Quiet hours are channel posting policy, not a user DND. |
| Channels / DMs | Mostly complete API. Web UI is thin. | Use `type: 'private'`, because web sends `is_private`, which is ignored. Group DM has no web UI. A new DM sends no WS event to the other user. |
| Mentions / feed / bell | @user works. @channel and user-group mentions are not implemented. Feed is complete. | The bell is two sources merged client-side, and Banter bell rows are poll-only (no realtime). |
| Search | Messages complete. Channels and transcripts are API only. | Rate limit is 20/min. Results carry `<mark>` snippets. |
| Attachments | Partial | Multipart upload to Banter's own MinIO, not Bin. Downloads are `/files/<key>` on the **Bam api** with auth. There are no thumbnails or image viewer. Thread replies cannot carry files. |
| Pins / bookmarks | Complete API. Web has no pins panel. | Pinning needs channel admin. Bookmark notes are API only. |
| People / profiles | Partial | Directory is `/b3/api/org/members` or `/v1/users/search`. There is no profile endpoint; the web popover has no presence. |
| Profile / avatar edit | Bam api only | `PATCH /b3/api/auth/me`, `POST /b3/api/auth/me/avatar`. Web Banter shows the profile read-only. |
| Emoji / reactions | Web reactions are broken | Web posts to a nonexistent path, and the list returns `reactions: []`. Use `POST /v1/messages/:id/reactions` plus `reaction_counts`. There is no custom emoji UI and no skin tones. |
| Formatting / previews / edit / threads | Partial | Stored content is DOMPurify-sanitized markdown-ish text that may hold allowlisted HTML. `has_link_preview` is never set, so web previews never show. |
| Slash cmds, polls, reminders | Not implemented | Nothing to port. |
| Huddles / calls | Moved to Bureau | Token comes from `POST /bureau/api/v1/surface-huddle/token`, and it requires a live Bureau presence `location_update` on that surface first. Banter call writes return 410. |
| Scheduled messages | API complete, no web UI | `scheduled_at` on post returns 202. List and cancel endpoints exist. |
| Cross-product embeds / bots | Partial | Client-side regex plus Bam/Bond fetches. Bot and share posts are `is_system` markdown, and web renders them as raw text. |
| Admin, Slack import, groups, agents | Complete (web/MCP) | Skip on mobile. |

---

## 0. Cross-cutting client contract

- **Auth and org.** The Bearer `bbs_` token is resolved after the cookie check. A device session never has SuperUser powers (`apps/banter-api/src/plugins/auth.ts:298-327`). The org comes from `X-Org-Id`, then the session's `active_org_id` (`auth.ts:323`, `ws/handler.ts:284-302`). Send `X-Org-Id` on the WS upgrade too. The sliding expiry is exposed through CORS as `X-Session-Expires-At` (`server.ts:84-88`, `packages/shared/src/device-session.ts:18-22`). TTL is 30 days.
- **Rate limits.** The global limit is keyed per token hash (`server.ts:94-102`). Per-route limits (`server.ts:137-156`): post message 30/min, upload 10/min, search 20/min, reaction 60/min, channel create 5/hr, bulk create 10/hr.
- **Error envelope.** `{error:{code,message,details,request_id}}`. Unknown routes return 404 `NOT_FOUND` (`server.ts:72-81`). Several web calls hit 404 silently (see below).
- **WebSocket protocol** (`apps/banter-api/src/ws/handler.ts`):
  - On connect the server auto-joins `banter:user:<id>` and `banter:org:<orgId>` and sends `{type:'connected', data:{user_id, org_id}}` (`:100-125`).
  - Client to server frames: `{type:'subscribe', room:'banter:channel:<id>'}`. Only that prefix is honored. Membership is checked, and the reply is `subscribed` or `error {code:'FORBIDDEN'}` (`:144-205`). Others: `{type:'unsubscribe', room}`, `{type:'typing.start'|'typing.stop', channel_id}` (these require that you are subscribed to the room), and `{type:'ping'}`, answered with `pong` (`:258-260`). Any other type is dropped silently (`:262`).
  - Server frames are `{type, data, timestamp}`. Web aliases `data` to `payload` (`apps/banter/src/lib/websocket.ts:88-94`).
  - Limits: 100 frames per 10 s, then close 4029 (`:111-139`). Max inbound payload 8 KB (`server.ts:104-106`). Up to 100 frames queued before auth (`WS_EARLY_FRAME_LIMIT`).
  - Device sockets re-check the token every 5 min and close 4001 on revoke (`:89-98`, `device-session.ts:175-185`). Close codes: 4001 unauthorized, 4003 not a member, 4029 rate limited.
- **Fan-out is room-scoped.** `message.*`, `reaction.*`, `pin.*`, `thread.reply`, `typing.*`, `member.*`, `channel.updated` and `call.*` go only to `banter:channel:<id>` (`services/realtime.ts:23-25`). Web subscribes only to the open channel (`hooks/use-realtime.ts:37-38`), so it gets no realtime for other channels. Mobile must subscribe to every member channel to drive badges. Each subscribe is one frame and two DB queries. A user with 100+ channels hits the 4029 limit unless subscribes are paced (INFERRED).
- **Web reconnect.** Backoff 1 s, doubling to 30 s. Re-subscribes all rooms on open. App-level ping every 30 s (`lib/websocket.ts:23-77, 233-245`).

## 1. Presence

1. **Web behaviour.** `usePresence` marks you online on mouse, key, touch or scroll. It marks you idle after 5 min of inactivity and does not override DND (`hooks/use-presence.ts:5-62`). It "sends" this as WS `{type:'presence.update', status}` (`:22`). **The server has no handler for that frame** (`ws/handler.ts:143-264`), so it does nothing. The sidebar and DM dots read `dm_other_participant.presence` (`components/sidebar/banter-sidebar.tsx:537`). The profile popover always shows `offline` because no presence is passed (`components/common/user-profile-popover.tsx:22`, `message-item.tsx:243-247`).
2. **API.**
   - Derived presence: `derivePresence(users.last_seen_at)` gives online under 5 min, idle under 30 min, otherwise offline. It appears only on DM `dm_other_participant` in `GET /banter/api/v1/channels` and `GET /v1/channels/:id` (`routes/channel.routes.ts:32-39, 263-300, 923-957`). `last_seen_at` is bumped only by **Bam api** auth, at most once per 5 min (`apps/api/src/plugins/auth.ts:392-404, 451-459`). Banter-api requests never bump it (INFERRED from grep: no other writer).
   - Explicit presence: `GET /v1/me/presence` and `POST /v1/me/presence` with `{status?: online|idle|in_call|dnd|offline, in_call_channel_id?, custom_status_text? (max 200), custom_status_emoji? (max 10)}`. An empty body is an "online" heartbeat (`routes/presence.routes.ts:13-65`). The server broadcasts `presence.changed` `{user_id, status, in_call_channel_id, custom_status_text, custom_status_emoji, updated_at}` to the org room (`services/presence.service.ts:166-182`). `GET /v1/channels/:id/presence` lists non-offline members (`presence.routes.ts:68-76`). Web uses none of these.
   - Bureau presence is a third system with statuses available, busy, dnd, focus, away and in_meeting. It is mirrored as `user.presence` on `bigbluebam:events`, not to Banter (`apps/bureau-api/src/services/presence-publisher.service.ts:134-173`).
3. **Re-implement.** Idle timer (5 min) and online/idle/offline thresholds (5 and 30 min) if you show dots yourself.
4. **Mobile differences.** Map foreground to `POST /v1/me/presence {status:'online'}` and background to `idle` or `offline`. Keep any Bam api call alive at least every 5 min while foregrounded, for example `GET /b3/api/auth/me`; otherwise you show as offline to every web DM list. Listen for `presence.changed` on the org room. Status message and emoji are API only, with no web UI.
5. **Status.** Partial. Three overlapping models, and the web path is dead. Custom status has an API but no UI.

## 2. Typing indicators

1. **Web.** On each keystroke it sends `typing.start`, throttled to once per 3 s (`hooks/use-typing.ts:4-26`). It never sends `typing.stop`. Received typists expire 5 s after their last event, swept every 1 s (`:38-77`). Rendered by `components/messages/typing-indicator.tsx`.
2. **API.** Client frame `{type:'typing.start', channel_id}`. Server frame `typing.start` `{channel_id, user_id, display_name}` and `typing.stop` `{channel_id, user_id}` go to the room, excluding the sending socket. A Redis key with 5 s TTL is set but nothing reads it (`ws/handler.ts:220-257`).
3. **Re-implement.** The 3 s throttle, the 5 s expiry, and sending `typing.stop` on send or blur, which is better than web.
4. **Mobile.** Filter out your own `user_id`: only the sending socket is excluded, so your other devices echo you. Honor `show_typing_indicators`, which web stores but never reads (grep: only `pages/preferences.tsx`). Typing frames count toward the 4029 limit.
5. **Status.** Complete.

## 3. Read state, unread counts, read receipts

1. **Web.** Opening a channel only clears the local Zustand count (`pages/channel-view.tsx:31-37`). **Web Banter never calls mark-read** (grep `mark-read` in `apps/banter/src`: none). The only callers are the shared bell's item click and "Clear all" (`packages/ui/notifications-bell.tsx:466-505`). Sidebar badges read `unreadCounts`, filled from `GET /me/unreads`, which **404s** because the route is `/me/unread` (`hooks/use-unread.ts:18` vs `routes/preference.routes.ts:104-105`). They also listen for an `unread.updated` event that is never emitted (`use-realtime.ts:74-82`). Net effect: web sidebar badges never light up (INFERRED). The help claim that "Opening a channel clears its unread badge … syncs across devices" is not backed by the SPA (`docs/apps/banter/help.md:203-205`).
2. **API.**
   - `GET /v1/channels` returns `unread_count` per channel: top-level, non-deleted messages after the `created_at` of `last_read_message_id`. Thread replies are excluded. **Your own messages are not excluded.** No mention count (`channel.routes.ts:302-344`).
   - `GET /v1/me/unread` returns `{total_unread, channels:[{channel_id, unread_count}]}` with non-zero entries only (`preference.routes.ts:104-167`).
   - `POST /v1/channels/:id/mark-read {message_id}` sets `last_read_message_id` and `last_read_at`, marks bell `notifications` rows for that channel read, caches in Redis, and broadcasts `channel.read_cursor_synced` `{channel_id, message_id, read_at}` to the user room (`channel.routes.ts:1607-1670`).
3. **Re-implement.** All unread logic: optimistic zeroing, incrementing on `message.created` for non-active channels, and a mention count if you want one (the server has none). Also mark read after sending your own message.
4. **Mobile.** Call mark-read with the newest **top-level** message id when the channel is viewed and on resume. Listen for `channel.read_cursor_synced`. Re-fetch `GET /v1/channels` on foreground. Per-user read receipts ("seen by") are **not implemented**: no table and no route (grep `read_receipt|seen_by`: none).
5. **Status.** Server complete. Web client broken. Receipts not implemented.

## 4. Notification preferences

1. **Web.** The Preferences page toggles `notification_sound`, `desktop_notifications`, `enter_sends_message`, `show_typing_indicators` and `compact_mode`, and saves via PATCH (`pages/preferences.tsx:11-70`). **None of them is read anywhere else** (grep). Theme is stored only in localStorage (`:49-59`). The channel header's Feed button sets following, unfollowed or muted, and affects **only the Feed** (`components/channels/channel-follow-button.tsx:10-33`).
2. **API.**
   - `GET /v1/me/preferences` and `PATCH /v1/me/preferences`. Fields include `default_notification_level` (all, mentions or none; default mentions), `sidebar_sort`, `sidebar_collapsed_groups`, `auto_join_huddles` and `noise_suppression` (`preference.routes.ts:13-101`).
   - Bell gating today is `users.notification_prefs.banter.{mentions,dms,thread_replies}`, set through `PATCH /b3/api/auth/me {notification_prefs}` (`lib/notify.ts:38-83`, `packages/shared/src/schemas/auth.ts:35-55`). That field is a whole record, so mobile should send it merged (replace semantics INFERRED).
   - **IN PROGRESS (uncommitted):** `PATCH /v1/channels/:id/me {is_muted?, notifications?: default|all|mentions|none}`, which emits `channel.membership_updated` `{channel_id, is_muted, notifications}` to the user room (`channel.routes.ts:165-170, 1554-1605`). Alongside it, `notify.ts` gains `channelAllows()` and the shared `effectiveChannelNotificationLevel` / `bellAllows` (`packages/shared/src/banter-notification-level.ts`). Its comment says "later, push (worker)".
   - `GET /v1/channels` already returns `is_muted` and `notifications` per membership (`channel.routes.ts:337-338`).
   - Feed follow: `GET /v1/channels/:id/follow` and `PUT /v1/channels/:id/follow {state}` (`routes/feed.routes.ts:388-420`).
   - Quiet hours are a **channel posting policy** (`banter_channels.quiet_hours_policy`). A post inside the window returns 409 `QUIET_HOURS` with `details[0].next_allowed_at`, unless `defer_if_quiet` (202 scheduled) or `urgency_override` is set (`routes/message.routes.ts:434-527`). It is not a per-user DND, and no route sets it (MCP or DB only, INFERRED).
3. **Re-implement.** Everything the web toggles claim: sound, enter-to-send, compact mode, the typing toggle.
4. **Mobile.** **No push exists.** There is no device push-token table or route anywhere in `apps/` (grep `push_token|apns|fcm|expo_push`: none). Backgrounded delivery needs new server work. Skip `noise_suppression` and `auto_join_huddles`, which are Bureau's.
5. **Status.** Partial. Per-channel levels are in flight. Push is not implemented.

## 5. Channels, DMs, group DMs

1. **Web.** The sidebar lists public and private channels in server order (`last_message_at` desc), then DMs, plus every org member not yet DM'd, where a click starts a DM (`banter-sidebar.tsx:56-98, 213-291`). Create is name-only (`:80-90`). Hover menu: rename, leave, delete. Channel settings: name, topic, description, allow bots and huddles, add a member by email or handle, remove, delete (`components/channels/channel-settings.tsx`). Browse lists public channels and offers join (`pages/channel-browser.tsx`). Its search box sends `?search=`, which the server ignores (`use-channels.ts:107-115` vs `channel.routes.ts:771-792`). There is **no group-DM creation UI** and **no channel-group sections** (grep: none).
2. **API.**
   - `GET /v1/channels`: auto-creates #general on first call. Returns member channels and DMs in the active org, non-archived, with `role`, `is_muted`, `notifications`, `last_read_message_id`, `unread_count`, `dm_other_participant` (`channel.routes.ts:166-348`).
   - `POST /v1/channels {name /^[a-z0-9][a-z0-9-]*$/ max 80, type: public|private, topic?, description?, channel_group_id?}`. Gated by org `allow_channel_creation`. The first channel in an org is force-named `general` (`:41-51, 350-527`). Emits org event `channel.created` `{channel}`.
   - `POST /v1/channels/bulk` (admin). `GET /v1/channels/browse`. `GET /v1/channels/by-name/:name`. `GET /v1/channels/:id`, which takes a UUID or slug; a private non-member gets 404.
   - `PATCH /v1/channels/:id` (channel admin): name, display_name, topic, description, icon, channel_group_id, allow_bots, allow_huddles, message_retention_days. Emits channel-room `channel.updated` `{channel}`.
   - `DELETE /v1/channels/:id` archives (channel owner or org admin). Emits org `channel.archived` `{channel}`.
   - `POST /v1/channels/:id/join` (public only). Emits `member.joined` `{channel_id, user_id, display_name}`.
   - `POST /v1/channels/:id/leave`. Returns 400 `LAST_OWNER_CANNOT_LEAVE` when needed. Emits `member.left`.
   - `GET /v1/channels/:id/members`, which has `email` and `is_muted` but no presence, despite the web type (`:1260-1285`).
   - `POST /v1/channels/:id/members {user_ids[] | identifier, role?}` (channel admin). `DELETE /v1/channels/:id/members/:userId`. `PATCH /v1/channels/:id/members/:userId {role: admin|member|viewer}` (owner), which emits `member.role_updated`.
   - Viewer role is read-only: 403 on post (`message.routes.ts:309-328`).
   - DMs (`routes/dm.routes.ts`): `POST /v1/dm {user_id}` creates or reuses and returns the channel. `POST /v1/group-dm {user_ids: 2-7}` allows 3-8 total and is org-policy gated. `GET /v1/dm` has **no org filter and no `dm_other_participant`** (`:264-296`), so prefer `GET /v1/channels` filtered by type. DM target and mention resolution use `users.org_id` (home org) (`dm.routes.ts:48`, `services/notification-queue.ts:160-168`), so cross-org members may not be DM-able or mentionable (INFERRED).
   - Channel groups: `GET /v1/admin/channel-groups` and `/:id` (any authed user). Org events `channel_group.created|updated|deleted` and `channel_groups.reordered` (`routes/admin.routes.ts:649-863`).
3. **Re-implement.** DM label from `dm_other_participant.display_name` (`hooks/use-channels.ts:48-53`); for group DMs use the stored `name`. Slug normalisation for create. Sidebar sort and sections if wanted (`sidebar_sort` and `sidebar_collapsed_groups` exist in prefs).
4. **Mobile.** **Creating a DM broadcasts nothing** to the recipient (`dm.routes.ts:122-150`), and new memberships are not pushed either. Re-list `GET /v1/channels` on foreground, poll it, or treat the first `message.created` in an unknown channel as a hint. Note that you only get that event if you are subscribed, so you will not. Send `type:'private'`: web's `is_private` is not in the server schema (`use-channels.ts:131` vs `channel.routes.ts:41-51`). Skip bulk create and bulk add members.
5. **Status.** API complete. Web lacks group DM, channel sections and working browse search.

## 6. Mentions, activity feed, notifications bell

1. **Web.** In the composer, `@` plus word characters opens a member picker filtered by display name, and selection inserts `@<slug>`: lowercase, whitespace to `-`, `[^a-z0-9-]` stripped (`components/messages/message-compose.tsx:74-83, 170-198`). Rendering highlights `@[a-zA-Z0-9_.-]+` (`lib/markdown.ts:48`). The Feed page is a ranked list with filters, mark seen, dismiss and a 60 s poll (`hooks/use-feed.ts:92-139`, `pages/feed.tsx`). The bell is the shared `NotificationsBell` (`pages/banter-layout.tsx:161`).
2. **API.**
   - The server extracts `@([a-zA-Z0-9_.-]+)` and resolves it to org users by slug or lowercased display name (`services/notification-queue.ts:89-175`). On post it writes bell rows (`notifications` table, categories mention, dm, thread_reply) with deep links `/banter/channels/<slug>?message=`, `/banter/dm/<id>?message=` and `?thread=` (`message.routes.ts:628-752`, `lib/notify.ts:89-145`). It also enqueues feed fan-in, which skips DMs (`:754-852`).
   - **@channel, @here and user-group handle mentions are not implemented** (grep: none). The help claims group handles notify members (`help.md:276-286`).
   - Feed: `GET /v1/feed?limit&cursor&category&source&unseen&explain` returns `{data: FeedEntry[], next_cursor}`. `POST /v1/feed/seen {entry_ids? | before_seq?}`. `POST /v1/feed/:entryId/dismiss`. `GET /v1/feed/:entryId` (`feed.routes.ts:117-213`). There is no feed WS event.
   - Bell: `GET /b3/api/me/notifications?unread_only=true`, where the badge uses `meta.unread_count` and rows have `is_read`. `POST /b3/api/me/notifications/:id/read` and `/mark-all-read` (`notifications-bell.tsx:341-352, 491-505`). Realtime comes from `/b3/ws` `{type:'subscribe', room:'user:<id>'}` and then `{type:'notification'}` frames (`:207-312`). **Banter's `emitNotification` only INSERTs and never publishes** (`notify.ts:100-118`), so Banter bell rows arrive through the 30 s poll only.
3. **Re-implement.** Mention slug transform (it must match the server). Member picker. The bell merge: persistent unread plus Banter `unread_count`, de-duplicated on `metadata.channel_id`; badge = unread minus suppressed plus Banter total (`notifications-bell.tsx:381-451`). Deep-link parsing of `?message=` and `?thread=`.
4. **Mobile.** Map the bell deep links to native screens. `GET /v1/user-groups` could feed autocomplete, but the server will not notify group members.
5. **Status.** @user complete. Group and channel mentions not implemented. Feed complete. Bell realtime is partial.

## 7. Search

1. **Web.** Messages only, needing 2 or more characters, with filters for channel, author (from `/b3/api/org/members`), date range and has_attachments. Snippets are rendered through markdown (`pages/search.tsx:28-68, 274`).
2. **API.**
   - `GET /v1/search/messages?q&channel_id&author_id&before&after&has_attachments&limit≤50&offset` returns `{data:[{id, channel_id, author_id, thread_parent_id, created_at, attachment_count, content, snippet (<mark>…</mark>), channel_name, channel_slug, author_display_name, author_avatar_url, rank}], pagination:{total, limit, offset}}`. It is Postgres FTS on `content_plain` (the first 500 characters only) (`routes/search.routes.ts:42-161`; truncation at `message.routes.ts:334`).
   - `GET /v1/search/channels?q` covers name, display name, topic and description (`:164-207`).
   - `GET /v1/search/transcripts?q&channel_id` (`:210-299`).
   - People: `GET /v1/users/search?q&limit≤20` (`routes/user.routes.ts:147-…`).
3. **Re-implement.** Rendering `<mark>` in snippets. Offset paging. Debounce, which web lacks because it searches on submit.
4. **Mobile.** Mind the 20/min limit when you add type-ahead. Long messages are only searchable in their first 500 characters (INFERRED).
5. **Status.** Messages complete. Channels, transcripts and people exist in the API with no web UI.

## 8. Attachments

1. **Web.** The paperclip picks any number of files and uploads each one; there is no progress indicator, only "Uploading…" (`message-compose.tsx:116-137`). Descriptors are sent with the post. Attachments render as filename and KB links only, with **no inline image and no viewer** (`message-item.tsx:339-357`).
2. **API.**
   - `POST /v1/files/upload` is multipart with field `file`. It returns `{data:{url:'/files/banter/uploads/<uuid>-<name>', key, filename, content_type, size_bytes}}` (`routes/file.routes.ts:67-140`). Size cap is the org `max_file_size_mb`, default 25 (`:10-19`). Allowed types: `image/*`, `audio/*`, `video/*` except SVG, plus pdf, doc/x, xls/x, ppt/x, txt, csv, zip, gzip (`:21-42`). The org `allowed_file_types` setting is ignored (INFERRED).
   - Then `POST /v1/channels/:id/messages {content, attachments:[{key, filename, content_type, size_bytes, url?, thumbnail_key?}] ≤20}`. Content may be empty if there are attachments (`message.routes.ts:51-93, 543-582`).
   - Lists return `attachments:[{id, filename, mime_type, size, url}]` (`:239-284`).
   - `POST /v1/files/presigned-upload` returns a MinIO presigned PUT built from internal `S3_ENDPOINT`, which is likely unreachable from a phone (INFERRED, `file.routes.ts:143-201`).
   - Download: `/files/*` is proxied to the **Bam api** `GET /files/*`, which requires auth (`nginx.conf:588-592`, `apps/api/src/routes/upload.routes.ts`). Its access rules and caching headers are being revised; send the Bearer token and do not rely on shared caching.
   - Banter does **not** use Bin.
   - Thread replies: `POST /v1/messages/:id/thread` takes no attachments, and the GET returns `attachments: []` (`routes/thread.routes.ts:25-29, 154-166`).
   - No thumbnails are generated; `thumbnail_key` is only what the client passes.
3. **Re-implement.** Pre-checking type and size against the org limit (`GET /v1/admin/settings` is admin-gated, so hard-code the 25 MB default; INFERRED). Image viewer. Thumbnails.
4. **Mobile.** Add `Authorization` to image and file loads (RN `Image` `source.headers`), because `/files/` is authenticated. Watch the 10 uploads/min limit. Multipart with `fetch` and FormData. Do not cache `public` responses in a shared cache.
5. **Status.** Partial.

## 9. Pins and bookmarks

1. **Web.** Row actions toggle pin (a channel-admin 403 is shown as "channel admins only") and bookmark, with a short confirmation pill (`message-item.tsx:74-163`). The Bookmarks page lists and removes bookmarks (`pages/bookmarks.tsx`). The header **Pin button has no handler**, so there is no pins panel (`pages/channel-view.tsx:80`).
2. **API.**
   - `GET /v1/channels/:id/pins` returns `[{...pin, message:{...row, author}}]`. `POST /v1/channels/:id/pins {message_id}` is idempotent, returning `already_pinned`. `DELETE /v1/channels/:id/pins/:messageId`. Both writes need channel admin. Events `pin.added` `{pin, channel_id, message_id}` and `pin.removed` `{channel_id, message_id}` (`routes/pin.routes.ts:20-130`).
   - `GET /v1/bookmarks` returns flat `{id, message_id, note, created_at, channel_id, channel_name, channel_slug, message_content, message_author_display_name}`. `POST /v1/bookmarks {message_id, note? ≤500}` is idempotent. `DELETE /v1/bookmarks/:id` and `/by-message/:messageId` (`routes/bookmark.routes.ts:14-160`).
   - The list carries `is_pinned` and `is_bookmarked` per message (`message.routes.ts:196-279`). Thread replies always return `is_pinned:false` and have no `is_bookmarked`.
3. **Re-implement.** Hide pin for non-admins, or handle the 403.
4. **Mobile.** No differences. Bookmarks have no WS event, so refetch.
5. **Status.** API complete. Pins panel missing on web. Bookmark notes are API only.

## 10. People directory and profiles

1. **Web.** The DM roster comes from `GET /b3/api/org/members` (`banter-sidebar.tsx:65-78`). The profile popover shows name, avatar and presence (always offline) (`user-profile-popover.tsx`). Its `onStartDM` is never passed (`message-item.tsx:243`).
2. **API.** `GET /b3/api/org/members` returns `id, email, display_name, avatar_url, is_active, created_at, last_seen_at, role`. Guests see only co-project members (`apps/api/src/routes/org.routes.ts:379-…`). Banter resolvers: `GET /v1/users/search`, `/v1/users/by-email?email=`, `/v1/users/by-handle/:handle` (`user.routes.ts`). There is no `GET /v1/users/:id` profile route.
3. **Re-implement.** Presence from `last_seen_at` with the same 5 and 30 min thresholds.
4. **Mobile.** Cache the member list. Org members list size is unbounded (no paging seen, INFERRED).
5. **Status.** Partial.

## 11. Profile and avatar edit

1. **Web Banter.** Read-only profile card (`pages/preferences.tsx:90-106`). Editing lives in the Bam SPA.
2. **API (Bam).** `PATCH /b3/api/auth/me {display_name?, avatar_url? (http(s), /avatars/ or /files/ path, or null), timezone?, notification_prefs?}` (`apps/api/src/routes/auth.routes.ts:926-951`, `packages/shared/src/schemas/auth.ts:35-55`). `POST /b3/api/auth/me/avatar` is multipart: PNG, JPEG, GIF or WebP, magic-byte checked, and it sets `avatar_url` server-side (`upload.routes.ts:121-185`). Bundled defaults are at `/avatars/` with no auth (`nginx.conf:594-600`). Email change: `POST /b3/api/auth/me/email`.
3. **Re-implement.** Image picking and cropping.
4. **Mobile.** None beyond sending the Bearer token.
5. **Status.** Complete, through Bam.

## 12. Custom emoji and reactions

1. **Web.** Six quick emoji on hover. The composer has a 24-emoji grid (`message-item.tsx:42, 406-433`, `message-compose.tsx:18-22`). **Reactions do not work on web**: the toggle POSTs `/channels/:cid/messages/:mid/reactions`, which does not exist (`hooks/use-reactions.ts:17` vs `routes/reaction.routes.ts:30`). The list endpoint hard-codes `reactions: []` (`message.routes.ts:283`, `thread.routes.ts:164`). Web listens for `reaction.toggled`, which is never emitted (`use-realtime.ts:68`).
2. **API.** `POST /v1/messages/:id/reactions {emoji ≤50 chars}` toggles and returns `{action:'added'|'removed', emoji}`. Events `reaction.added` `{message_id, user_id, display_name, emoji}` and `reaction.removed` `{message_id, user_id, emoji}`. `GET /v1/messages/:id/reactions` returns `[{emoji, count, users:[{id, display_name, avatar_url}]}]` (`reaction.routes.ts:28-324`). Each message row also carries `reaction_counts` JSONB `{emoji: n}` (`db/schema/messages.ts:42`), spread into list responses.
3. **Re-implement.** Building chips from `reaction_counts`. Working out "me" means `GET …/reactions` per message, or tracking your own toggles; there is no `me` flag in the list. Optimistic toggle.
4. **Mobile.** Use the native emoji keyboard or picker. Skin tones are whatever Unicode the picker emits; the server stores the string as-is. There is no custom emoji UI or route; `banter_settings.custom_emoji` exists as a column only (`db/schema/settings.ts:48`).
5. **Status.** Server complete. Web broken. Custom emoji only planned (column).

## 13. Formatting, link previews, edit/delete, threads

1. **Web.**
   - Textarea composer. Enter sends and Shift+Enter adds a newline, always; `enter_sends_message` is ignored (`message-compose.tsx:109-114`). Toolbar inserts `**`, `*`, backticks and `[text](url)`.
   - Drafts are kept per channel **in memory only** (`stores/channel.store.ts:41-48`).
   - Rendering is a custom `markdownToHtml`: it escapes `& < >`, then handles code blocks, inline code, images, links, bold, italic, @mentions, the `PREFIX-123` link to `/b3/tasks/ref/…`, `#` headings, `-`/`*` lists and newlines to `<br>`. A small regex sanitizer follows (`lib/markdown.ts:7-125`).
   - Grouping: same author within 5 min. Date separators. Chronological sort (`components/messages/message-timeline.tsx:33-35, 114-123`).
   - Inline edit with Enter to save and Esc to cancel. Delete only on your own messages (`message-item.tsx:90-121, 473-492`).
   - Thread side panel with "also send to channel" (`components/threads/thread-panel.tsx`). The thread panel has no live updates; there is no `thread.reply` listener (grep).
2. **API.**
   - Post: `content ≤40000`, `content_format` (html, markdown or plain; default **html**), `thread_parent_id?`, `metadata?`, `edit_permission?` (own, thread_starter or none). Content is **DOMPurify-sanitized** to b, i, em, strong, a, code, pre, br, p, ul, ol, li, blockquote with only `href` and `class` attributes (`lib/sanitize.ts`). `content_plain` is tags stripped, sliced to 500 (`message.routes.ts:60-93, 330-334`). Response 201 `{data: row + attachments}`. WS `message.created` `{message:{...row, attachments, author:{id, display_name, avatar_url}}}` (`:611-626`). That shape differs from the list shape (`author_display_name`, `is_pinned`, `thread_reply_count`, …).
   - Edit: `PATCH /v1/messages/:id {content}`. Author per `edit_permission`; org owners, admins and SuperUsers can always edit. Event `message.updated` `{message: row}` with no author (`:1058-1214`).
   - Delete: `DELETE /v1/messages/:id`, soft. Allowed for the author, org owner or admin, or channel owner or admin. Event `message.deleted` `{message_id, channel_id}` (`:1216-1294`). No edit history.
   - History: `GET /v1/channels/:id/messages?cursor|before&after&limit≤100` is newest-first, with `next_cursor` set to the last id. The `after` direction returns ascending (`:100-298`).
   - Threads: `GET /v1/messages/:id/thread?before&after&limit` (newest-first, `meta.has_more`). `POST /v1/messages/:id/thread {content, content_format?, also_send_to_channel?}` emits `thread.reply` `{parent_id, message}`, plus `message.created` when mirrored (`thread.routes.ts:33-302`). There is no "all threads" view.
   - Link previews: `GET /v1/link-preview?url=` returns `{data:{url, title, description, image, site_name, favicon}|null}`. It has a 10 min in-memory cache (`routes/link-preview.routes.ts`). It ignores `enable_link_previews` (INFERRED). Web only fetches when `message.has_link_preview`, and **no code ever sets that column true** (grep: schema default false only). So previews never render on web.
3. **Re-implement.**
   - A renderer that accepts **both** markdown syntax and the allowlisted HTML. MCP and agent posts can contain real `<p>` and `<strong>`, while bot and share posts are markdown.
   - Entity decoding: sanitizing user text turns `&` into `&amp;` and `<` into `&lt;`, and web then escapes again. Web probably shows `&amp;` literally (INFERRED).
   - Task-ref autolinking. Mention highlight. 5 min grouping.
   - URL extraction for previews, first 3 external URLs only, excluding suite paths (`components/messages/link-preview.tsx:8-51`).
   - Draft persistence (AsyncStorage). Client-side edit gating.
4. **Mobile.** Normalise the WS `message.created` shape before patching the cache; web just refetches (`use-realtime.ts:47-54`). Fetch link previews on demand.
5. **Status.** Partial. Link previews are effectively off. Threads have no attachments or reactions.

## 14. Slash commands, polls, calls/huddles, scheduled messages, reminders

- **Slash commands, polls, reminders:** not implemented. No routes, no composer handling (grep `slash|poll|remind` in `banter-api/src`: only Slack-import internals).
- **Huddles and calls:**
  - Moved to the Bureau docked box. Every Banter call write returns **410 `GONE`** with `X-Deprecated-Replacement: bureau-docked-box`. Only history reads remain: `GET /v1/channels/:id/calls`, `/v1/calls/:id`, `/participants`, `/transcript` (`routes/call.routes.ts:1-146`).
  - The web huddle room is `huddle-banter-<channel_id>`. The token comes from `POST /bureau/api/v1/surface-huddle/token {surface_app:'banter', surface_id:<channel_id>}` (`packages/bureau-client/src/active-room.ts:12-35, 755-759`).
  - **The server refuses with 403 `NOT_ON_SURFACE` unless the caller has a live org-scoped Bureau presence session whose `locationApp` is `banter` and whose `locationUrl` contains the channel id** (`apps/bureau-api/src/routes/livekit.routes.ts:198-262`). Mobile must open the Bureau WS and send a `location_update` (via bureau-client's `describeLocation` contract, `apps/banter/src/main.tsx:62-105`) before minting. Then it joins with the LiveKit RN SDK.
  - Legacy `call.*` WS events (`call.ended`, `call.participant_left`, `call.transcript_segment`) still fire only for old `banter_calls` rooms (`routes/webhook.routes.ts:343-409`). Web listens for `call.started` and `call.participant_joined`, which are never emitted.
  - Web Banter has no in-channel call UI.
- **Scheduled messages:** `POST /v1/channels/:id/messages {scheduled_at ISO (≤30 days)}` returns **202** `{scheduled:true, scheduled_message_id, scheduled_at, defer_reason}` (`message.routes.ts:363-432`). `GET /v1/channels/:id/scheduled-messages?status&limit`. `DELETE /v1/scheduled-messages/:id` (author or org staff; 409 if not pending) (`routes/scheduled-messages.routes.ts`). The worker delivers and publishes `message.created` (`apps/worker/src/jobs/banter-scheduled-post.job.ts:50-68`). No web UI (help says "automation and agents"). Mobile must handle 202 and 409 `QUIET_HOURS` on every post.
- **Bookmarks:** see section 9.

## 15. Cross-product embeds and bot/agent messages

1. **Web.**
   - Regexes over the content and its hrefs match `/b3/tasks|board/(ref/)PREFIX-n`, `/b3/tasks/<uuid>`, `/bond/deals|contacts|companies/<uuid>`. Matches fetch `GET /b3/api/tasks/by-ref/:ref` or `/b3/api/tasks/:id`, and `GET /bond/api/v1/{deals,contacts,companies}/:id`, then render cards (`components/messages/cross-product-embed.tsx:8-200`). Beacon, Brief and others are not embedded.
   - Bot posts are written by the worker and by `services/activity-feed.ts` (shares from `POST /v1/internal/share`, which produces markdown "**X** shared a Task: **T** — [View in Bam](url)"). They carry `is_system:true, is_bot:true, content_format:'markdown'` (`apps/worker/src/utils/banter-post.ts:68-109`, `services/activity-feed.ts:52-57`, `routes/internal.routes.ts:116-148`).
   - Web renders **every `is_system` message as centered italic plain text**, guessing call icons from words, so bot markdown appears raw (`message-item.tsx:174-205`, INFERRED visual). `is_bot` rows that are not system get a BOT badge (`:252-257`).
2. **API.** No server-side unfurl. `metadata.entity_type` and `entity_id` exist on share posts.
3. **Re-implement.** URL matchers and per-product fetches, each needing Bearer and X-Org-Id against the other services. Distinguish call or system notices from bot markdown.
4. **Mobile.** Deep-link `/b3/tasks/ref/…` into the Bam mobile surface or a webview.
5. **Status.** Partial.

## 16. Other web Banter surfaces

- **Admin settings** (`pages/admin.tsx`, `pages/admin-calling-settings.tsx`): `GET` and `PATCH /v1/admin/settings` plus test-livekit, test-stt, test-tts and push-voice-config (`routes/admin.routes.ts:200-600`). Emits org `settings.updated`. **Skip.**
- **Channel groups admin, user groups admin** (`/v1/user-groups*`, which emit `user_group.*`), **Slack import** (`/v1/admin/import/slack/*`), **agent pattern subscriptions** (`/v1/channels/:id/agent-subscriptions`, `/v1/agent-subscriptions`), **feed weights** (`/v1/feed/weights*`, `pages/feed-settings.tsx`), **bulk channels and members**: all **skip.**
- **Call playback** `/banter/calls/:id` (`pages/call-playback.tsx`): participants, transcript, `recording_url` download. Optional read-only screen on mobile.
- **`/banter/go/:channelId` resolver** (`App.tsx:58-65, 96-115`). Mobile universal links should accept the same patterns: `/banter/channels/:slug`, `/banter/dm/:id`, `/banter/go/:id`, `?message=`, `?thread=`.
- **Keyboard shortcuts** (`hooks/use-keyboard-shortcuts.ts`): Ctrl+K and Ctrl+Shift+M dispatch window events nobody handles (grep). **Skip.**
- **Org switcher, Launchpad, Help, impersonation banner** (`pages/banter-layout.tsx`). Impersonation is SuperUser-only, and device tokens are never SuperUser. **Skip.**

---

## Mobile must do differently

1. Authenticate every REST call, both WS upgrades (`/banter/ws`, `/b3/ws`) and every `/files/…` image load with `Authorization: Bearer bbs_…` and `X-Org-Id`. On WS close 4001, re-auth rather than looping.
2. Subscribe to **every** member channel room (`banter:channel:<id>`), not just the open one, and pace subscribes to stay under 100 frames per 10 s. Re-subscribe on reconnect.
3. Call `POST /v1/channels/:id/mark-read` on view, on resume and after sending. Zero the badge optimistically. Handle `channel.read_cursor_synced` (and `channel.membership_updated` once it lands).
4. Keep presence honest: send a heartbeat through `POST /v1/me/presence` and touch any `/b3/api` endpoint at least every 5 min while foregrounded (otherwise you look offline to web). Set idle or offline on background.
5. Re-fetch `GET /v1/channels` on foreground and on an interval. New DMs, new memberships and DMs from others emit nothing to you.
6. Poll the bell (`/b3/api/me/notifications?unread_only=true`) as well as listening for `/b3/ws` `notification`. Banter bell rows are never published in realtime.
7. Background delivery has no server support (no push tokens). Either build push server-side first, or accept foreground-only realtime plus polling.
8. Use the correct reaction endpoint `POST /v1/messages/:id/reactions` and render from `reaction_counts`.
9. Render content as sanitized markdown plus allowlisted HTML, decoding entities once. Render `is_system && is_bot` rows as markdown cards.
10. Treat the WS `message.created` shape as different from the REST list shape, or just refetch the page tail.
11. Persist drafts on the device. Honor `enter_sends_message`, `show_typing_indicators` and `compact_mode`. Send `typing.stop`.
12. Handle 202 (scheduled or deferred) and 409 `QUIET_HOURS` (`details[0].next_allowed_at`) on post, plus 403 for viewer role.
13. For huddles, report a Bureau `location_update` for the channel before `POST /bureau/api/v1/surface-huddle/token`, then join with LiveKit RN. Expect `NOT_ON_SURFACE` 403 races and retry once, as bureau-client does.
14. Create private channels with `type:'private'`. Filter the browse list client-side, or use `/v1/search/channels`.

## Skip on mobile

- Banter admin settings, LiveKit/STT/TTS tests, voice-agent config, channel-group and user-group admin, Slack import, agent subscriptions, feed weights and preview, bulk channel create, bulk add members.
- Legacy call write endpoints (all 410) and the `call.started` and `call.participant_joined` listeners (never emitted).
- Desktop keyboard shortcuts, the quick switcher event, theme in localStorage, Launchpad, the impersonation banner.
- `presence.update` WS frames, `GET /me/unreads`, the `unread.updated` and `reaction.toggled` listeners, the `global` room subscribe (`use-realtime.ts:128`): web bugs, not features.
- `POST /v1/files/presigned-upload` (internal MinIO host, INFERRED unusable off-network).
- `GET /v1/dm` (no org scoping, no counterparty). Use `GET /v1/channels`.

## Web bugs found along the way (not parity targets, worth tickets)

- Reactions path 404 and list `reactions: []` (`use-reactions.ts:17`, `message.routes.ts:283`).
- `/me/unreads` 404, so sidebar badges are dead (`use-unread.ts:18`).
- No mark-read from the SPA. The help text overstates it (`help.md:203-205`).
- `presence.update` frame ignored. Popover presence always offline.
- `has_link_preview` never set, so previews are dead.
- Browse `?search=` ignored by the server. `is_private` ignored on create.
- `is_system` bot markdown rendered raw. Possible `&amp;` double-escaping (INFERRED).
- Header Pin button has no handler. Preference toggles are never consumed.
