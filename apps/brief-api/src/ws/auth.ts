import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { briefDocuments } from '../db/schema/index.js';
import { computeDocumentAccess } from '../lib/document-access.js';

// ---------------------------------------------------------------------------
// WebSocket-specific document access checker
//
// The HTTP middleware (authorize.ts) couples tightly to FastifyRequest/Reply.
// This module returns a plain object so the WS handler can call it without
// fabricating a request envelope. The decision itself comes from the shared
// rule in lib/document-access.ts, the same one the REST guards use:
// visibility grants viewing only, and only SuperUser, org admin/owner, the
// creator or an 'edit' collaborator may send document updates.
// ---------------------------------------------------------------------------

export interface WsAccessResult {
  hasAccess: boolean;
  canEdit: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Determines whether the given user can connect to a document's collaboration
 * room and whether they have edit permissions.
 */
export async function checkDocumentAccessForWs(
  docIdOrSlug: string,
  userId: string,
  orgId: string,
  userRole: string,
  isSuperuser: boolean,
): Promise<WsAccessResult> {
  const deny: WsAccessResult = { hasAccess: false, canEdit: false };

  const isUuid = UUID_REGEX.test(docIdOrSlug);
  const condition = isUuid
    ? eq(briefDocuments.id, docIdOrSlug)
    : eq(briefDocuments.slug, docIdOrSlug);

  const [doc] = await db
    .select({
      id: briefDocuments.id,
      org_id: briefDocuments.org_id,
      project_id: briefDocuments.project_id,
      visibility: briefDocuments.visibility,
      created_by: briefDocuments.created_by,
      archived_at: briefDocuments.archived_at,
    })
    .from(briefDocuments)
    .where(condition)
    .limit(1);

  if (!doc) return deny;
  if (doc.archived_at) return deny;

  const access = await computeDocumentAccess(doc, {
    id: userId,
    org_id: orgId,
    role: userRole,
    is_superuser: isSuperuser,
  });

  // An org admin may edit a document they cannot otherwise view (REST allows
  // the same), so joining the room needs either right.
  return { hasAccess: access.canView || access.canEdit, canEdit: access.canEdit };
}
