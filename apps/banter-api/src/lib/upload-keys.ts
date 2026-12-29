/**
 * Object keys for Banter file uploads. Keys carry the uploader's org
 * (banter/uploads/<org>/<uuid>-<name>) so the api's GET /files/* serves an
 * object only to members of that org.
 */

export function buildBanterUploadKey(orgId: string, uuid: string, filename: string): string {
  const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `banter/uploads/${orgId}/${uuid}-${safeFilename}`;
}

/**
 * True when a client-supplied key names an object this org uploaded through
 * POST /v1/files/upload (or the presigned-upload route).
 */
export function isOwnBanterUploadKey(orgId: string, key: string): boolean {
  if (typeof key !== 'string' || /[\\\u0000-\u001f\u007f]/.test(key)) return false;
  const parts = key.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  return parts.length === 4 && parts[0] === 'banter' && parts[1] === 'uploads' && parts[2] === orgId;
}
