import { describe, it, expect } from 'vitest';
import { applyJsonMergePatch } from '../src/lib/json-merge-patch.js';

// #444: organizations.settings is patched with RFC 7396 semantics (deep merge,
// null removes, arrays and scalars replace), never replaced wholesale.

describe('applyJsonMergePatch', () => {
  const settings = {
    smtp: { host: 'smtp.example', port: 587, user: 'ops', password: 'pw', from: 'ops@example.com' },
    permissions: { members_can_create_projects: true, allowed_api_key_scopes: ['read', 'read_write'] },
    launchpad_apps: ['bam', 'bond'],
  };

  it('keeps every key the patch does not mention', () => {
    const out = applyJsonMergePatch(settings, { beacon: { allow_public: true } });
    expect(out.smtp).toEqual(settings.smtp);
    expect(out.permissions).toEqual(settings.permissions);
    expect(out.launchpad_apps).toEqual(['bam', 'bond']);
    expect(out.beacon).toEqual({ allow_public: true });
  });

  it('merges nested objects key by key and keeps sibling fields', () => {
    const out = applyJsonMergePatch(settings, { smtp: { host: 'relay.example' } });
    expect(out.smtp).toEqual({ ...settings.smtp, host: 'relay.example' });
  });

  it('removes a top-level key on null', () => {
    const out = applyJsonMergePatch(settings, { smtp: null });
    expect('smtp' in out).toBe(false);
    expect(out.permissions).toEqual(settings.permissions);
  });

  it('removes a nested key on null and keeps its siblings', () => {
    const out = applyJsonMergePatch(settings, { smtp: { password: null } });
    expect(out.smtp).toEqual({ host: 'smtp.example', port: 587, user: 'ops', from: 'ops@example.com' });
  });

  it('replaces arrays and scalars instead of merging them', () => {
    const out = applyJsonMergePatch(settings, {
      launchpad_apps: ['bam'],
      permissions: { allowed_api_key_scopes: ['read'] },
    });
    expect(out.launchpad_apps).toEqual(['bam']);
    expect(out.permissions).toEqual({ members_can_create_projects: true, allowed_api_key_scopes: ['read'] });
  });

  it('replaces a non-object value with the merged object', () => {
    expect(applyJsonMergePatch({ a: 5 }, { a: { b: 1, c: null } })).toEqual({ a: { b: 1 } });
  });

  it('treats a null or non-object target as empty', () => {
    expect(applyJsonMergePatch(null, { a: 1, b: null })).toEqual({ a: 1 });
    expect(applyJsonMergePatch(['x'], { a: 1 })).toEqual({ a: 1 });
  });

  it('does not mutate its inputs', () => {
    const target = { a: { b: 1 } };
    const patch = { a: { c: 2 } };
    applyJsonMergePatch(target, patch);
    expect(target).toEqual({ a: { b: 1 } });
    expect(patch).toEqual({ a: { c: 2 } });
  });

  it('stores a __proto__ key as data, never as a prototype change', () => {
    const patch = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    const out = applyJsonMergePatch({}, patch);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(out)).toEqual(['__proto__']);
  });
});
