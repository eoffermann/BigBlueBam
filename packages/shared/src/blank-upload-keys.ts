import { splitObjectKey } from './file-serving.js';

// Blank form upload keys. The public upload route (blank-api POST
// /forms/:slug/upload) is the only writer of keys under blank/<org>/<form>/,
// so a key of that shape for a submission's own org and form is exactly "a
// file uploaded to this form". blank-api (submit route, submission service,
// file download route) and the worker blank-file-process job all check
// submission attachments with isBlankUploadKey.

/** Build the object key the Blank upload route stores a form upload under. */
export function buildBlankStorageKey(
  orgId: string,
  formId: string,
  uuid: string,
  filename: string,
): string {
  const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
  return `blank/${orgId}/${formId}/${uuid}-${safe}`;
}

/**
 * True when a key has the buildBlankStorageKey shape (blank/<org>/<form>/<file>)
 * for this org and, when given, this form. Keys with empty, '.' or '..'
 * segments, backslashes or control characters never match.
 */
export function isBlankUploadKey(key: unknown, orgId: string, formId?: string): boolean {
  const parts = splitObjectKey(key);
  if (parts === null || parts.length !== 4) return false;
  if (parts[0] !== 'blank' || parts[1] !== orgId) return false;
  return formId === undefined || parts[2] === formId;
}
