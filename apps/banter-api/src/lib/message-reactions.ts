import { asc, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { banterMessageReactions } from '../db/schema/index.js';

/** One emoji on one message, as the message lists return it. */
export interface ReactionSummary {
  emoji: string;
  count: number;
  /** User ids who reacted with this emoji, in reaction order. */
  users: string[];
  /** Whether the viewing user is one of them. */
  me: boolean;
}

/**
 * Reaction summaries for a page of messages, in one query. Emojis appear in
 * the order they were first used on each message.
 */
export async function loadReactionSummaries(
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, ReactionSummary[]>> {
  const byMessage = new Map<string, ReactionSummary[]>();
  if (messageIds.length === 0) return byMessage;

  const rows = await db
    .select({
      message_id: banterMessageReactions.message_id,
      user_id: banterMessageReactions.user_id,
      emoji: banterMessageReactions.emoji,
    })
    .from(banterMessageReactions)
    .where(inArray(banterMessageReactions.message_id, messageIds))
    .orderBy(asc(banterMessageReactions.created_at));

  for (const r of rows) {
    const list = byMessage.get(r.message_id) ?? [];
    let entry = list.find((e) => e.emoji === r.emoji);
    if (!entry) {
      entry = { emoji: r.emoji, count: 0, users: [], me: false };
      list.push(entry);
    }
    entry.count += 1;
    entry.users.push(r.user_id);
    if (r.user_id === viewerId) entry.me = true;
    byMessage.set(r.message_id, list);
  }
  return byMessage;
}
