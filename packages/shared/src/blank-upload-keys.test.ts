import { describe, expect, it } from 'vitest';
import { buildBlankStorageKey, isBlankUploadKey } from './blank-upload-keys.js';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FORM = 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0';

describe('Blank upload keys', () => {
  it('accepts every key the upload route builds for the same org and form', () => {
    const key = buildBlankStorageKey(ORG, FORM, '11111111-1111-4111-8111-111111111111', 'my file (1).pdf');
    expect(key).toBe(`blank/${ORG}/${FORM}/11111111-1111-4111-8111-111111111111-my_file__1_.pdf`);
    expect(isBlankUploadKey(key, ORG, FORM)).toBe(true);
    expect(isBlankUploadKey(key, ORG)).toBe(true);
  });

  it('refuses other forms, other orgs, other prefixes and malformed keys', () => {
    expect(isBlankUploadKey(`blank/${ORG}/other-form/x.pdf`, ORG, FORM)).toBe(false);
    expect(isBlankUploadKey(`blank/other-org/${FORM}/x.pdf`, ORG, FORM)).toBe(false);
    expect(isBlankUploadKey('backups/platform/x.dump', ORG, FORM)).toBe(false);
    expect(isBlankUploadKey(`blank/${ORG}/${FORM}/../x.pdf`, ORG, FORM)).toBe(false);
    expect(isBlankUploadKey(`blank/${ORG}/${FORM}/a/b.pdf`, ORG, FORM)).toBe(false);
    expect(isBlankUploadKey(undefined, ORG, FORM)).toBe(false);
  });
});
