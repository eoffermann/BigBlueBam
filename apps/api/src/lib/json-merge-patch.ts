/**
 * JSON Merge Patch (RFC 7396) for JSONB settings columns.
 *
 * Semantics (deep, recursive):
 * - A key whose patch value is `null` is REMOVED from the target.
 * - A key whose patch value is a plain object is merged recursively into the
 *   target's value at that key (a non-object target value is treated as `{}`),
 *   so `{ smtp: { host } }` changes only `smtp.host` and keeps every sibling.
 * - Any other patch value (string, number, boolean, array) REPLACES the target
 *   value at that key. Arrays are never merged element-wise.
 * - Keys absent from the patch are left untouched.
 *
 * Inputs are never mutated. Keys are written with defineProperty so a JSON body
 * carrying an own `__proto__` key is stored as data, never as a prototype change.
 */

export type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setOwn(target: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function applyJsonMergePatch(target: unknown, patch: JsonObject): JsonObject {
  const base: JsonObject = isPlainObject(target) ? target : {};
  const result: JsonObject = {};
  for (const key of Object.keys(base)) setOwn(result, key, base[key]);

  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value === null) {
      delete result[key];
    } else if (isPlainObject(value)) {
      setOwn(result, key, applyJsonMergePatch(result[key], value));
    } else {
      setOwn(result, key, value);
    }
  }
  return result;
}
