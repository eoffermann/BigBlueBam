/**
 * True when a key has the buildBlankStorageKey shape (blank/<org>/<form>/<file>)
 * for this org and, when given, this form. Submitted attachment descriptors
 * and stored processed_files entries are checked against it, so a submission
 * can only ever reference files uploaded to its own form.
 */
export function isBlankUploadKey(key: unknown, orgId: string, formId?: string): boolean {
  if (typeof key !== 'string' || /[\\\u0000-\u001f\u007f]/.test(key)) return false;
  const parts = key.split('/');
  if (parts.length !== 4 || parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  if (parts[0] !== 'blank' || parts[1] !== orgId) return false;
  return formId === undefined || parts[2] === formId;
}
