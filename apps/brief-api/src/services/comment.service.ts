import { eq, and, asc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { briefComments, briefCommentReactions, briefDocuments, users } from '../db/schema/index.js';
import { computeDocumentAccess, type DocumentAccessSubject } from '../lib/document-access.js';

export class CommentError extends Error {
  code: string;
  statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'CommentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface CreateCommentInput {
  body: string;
  parent_id?: string | null;
  anchor_start?: Record<string, unknown> | null;
  anchor_end?: Record<string, unknown> | null;
  anchor_text?: string | null;
}

export async function createComment(
  documentId: string,
  data: CreateCommentInput,
  userId: string,
) {
  // If parent_id is set, verify it belongs to the same document
  if (data.parent_id) {
    const [parent] = await db
      .select({ document_id: briefComments.document_id })
      .from(briefComments)
      .where(eq(briefComments.id, data.parent_id))
      .limit(1);

    if (!parent || parent.document_id !== documentId) {
      throw new CommentError('NOT_FOUND', 'Parent comment not found', 404);
    }
  }

  const [comment] = await db
    .insert(briefComments)
    .values({
      document_id: documentId,
      parent_id: data.parent_id ?? null,
      author_id: userId,
      body: data.body,
      anchor_start: data.anchor_start ?? null,
      anchor_end: data.anchor_end ?? null,
      anchor_text: data.anchor_text ?? null,
    })
    .returning();

  return comment!;
}

export async function listComments(documentId: string) {
  const comments = await db
    .select({
      comment: briefComments,
      author_name: users.display_name,
      author_avatar: users.avatar_url,
    })
    .from(briefComments)
    .leftJoin(users, eq(users.id, briefComments.author_id))
    .where(eq(briefComments.document_id, documentId))
    .orderBy(asc(briefComments.created_at));

  // Build threaded structure
  const topLevel: any[] = [];
  const childMap = new Map<string, any[]>();

  for (const row of comments) {
    const item = {
      ...row.comment,
      author_name: row.author_name ?? null,
      author_avatar: row.author_avatar ?? null,
      replies: [] as any[],
    };

    if (!row.comment.parent_id) {
      topLevel.push(item);
    } else {
      const siblings = childMap.get(row.comment.parent_id) ?? [];
      siblings.push(item);
      childMap.set(row.comment.parent_id, siblings);
    }
  }

  // Attach replies to parents
  for (const parent of topLevel) {
    parent.replies = childMap.get(parent.id) ?? [];
  }

  return topLevel;
}

/**
 * Load a comment the caller may act on: its document must be one the caller
 * can view under the Brief document access rule (lib/document-access.ts,
 * the same rule requireDocumentAccess applies to GET /documents/:id and its
 * comment list). A comment on a document in another org, or on a document
 * the caller cannot view, is reported as not found. Returns the comment.
 */
async function verifyCommentAccess(commentId: string, user: DocumentAccessSubject) {
  const [existing] = await db
    .select()
    .from(briefComments)
    .where(eq(briefComments.id, commentId))
    .limit(1);

  if (!existing) throw new CommentError('NOT_FOUND', 'Comment not found', 404);

  const [doc] = await db
    .select({
      id: briefDocuments.id,
      org_id: briefDocuments.org_id,
      project_id: briefDocuments.project_id,
      visibility: briefDocuments.visibility,
      created_by: briefDocuments.created_by,
    })
    .from(briefDocuments)
    .where(eq(briefDocuments.id, existing.document_id))
    .limit(1);

  if (!doc) throw new CommentError('NOT_FOUND', 'Comment not found', 404);
  const access = await computeDocumentAccess(doc, user);
  if (!access.canView) throw new CommentError('NOT_FOUND', 'Comment not found', 404);

  return existing;
}

export async function updateComment(
  commentId: string,
  body: string,
  user: DocumentAccessSubject,
) {
  const existing = await verifyCommentAccess(commentId, user);

  if (existing.author_id !== user.id) {
    throw new CommentError('FORBIDDEN', 'You can only edit your own comments', 403);
  }

  const [comment] = await db
    .update(briefComments)
    .set({
      body,
      updated_at: new Date(),
    })
    .where(eq(briefComments.id, commentId))
    .returning();

  return comment!;
}

export async function deleteComment(commentId: string, user: DocumentAccessSubject, isAdmin: boolean) {
  const existing = await verifyCommentAccess(commentId, user);

  if (existing.author_id !== user.id && !isAdmin) {
    throw new CommentError('FORBIDDEN', 'You can only delete your own comments', 403);
  }

  const [deleted] = await db
    .delete(briefComments)
    .where(eq(briefComments.id, commentId))
    .returning();

  return deleted!;
}

export async function toggleResolve(commentId: string, user: DocumentAccessSubject) {
  const existing = await verifyCommentAccess(commentId, user);

  const newResolved = !existing.resolved;

  const [comment] = await db
    .update(briefComments)
    .set({
      resolved: newResolved,
      resolved_by: newResolved ? user.id : null,
      updated_at: new Date(),
    })
    .where(eq(briefComments.id, commentId))
    .returning();

  return comment!;
}

export async function addReaction(commentId: string, user: DocumentAccessSubject, emoji: string) {
  // Only on a comment whose document the caller can view
  await verifyCommentAccess(commentId, user);

  const [reaction] = await db
    .insert(briefCommentReactions)
    .values({
      comment_id: commentId,
      user_id: user.id,
      emoji,
    })
    .onConflictDoNothing({
      target: [
        briefCommentReactions.comment_id,
        briefCommentReactions.user_id,
        briefCommentReactions.emoji,
      ],
    })
    .returning();

  return reaction ?? null;
}

export async function removeReaction(commentId: string, user: DocumentAccessSubject, emoji: string) {
  // Only on a comment whose document the caller can view
  await verifyCommentAccess(commentId, user);

  const [deleted] = await db
    .delete(briefCommentReactions)
    .where(
      and(
        eq(briefCommentReactions.comment_id, commentId),
        eq(briefCommentReactions.user_id, user.id),
        eq(briefCommentReactions.emoji, emoji),
      ),
    )
    .returning();

  return deleted ?? null;
}
