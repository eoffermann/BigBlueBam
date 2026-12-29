import { splitObjectKey } from '@bigbluebam/shared';

/**
 * True when a key has the buildBlankStorageKey shape (blank/<org>/<form>/<file>)
 * for this org and, when given, this form. Submitted attachment descriptors
 * and stored processed_files entries are checked against it, so a submission
 * can only ever reference files uploaded to its own form.
 */
export function isBlankUploadKey(key: unknown, orgId: string, formId?: string): boolean {
  const parts = splitObjectKey(key);
  if (parts === null || parts.length !== 4) return false;
  if (parts[0] !== 'blank' || parts[1] !== orgId) return false;
  return formId === undefined || parts[2] === formId;
}
