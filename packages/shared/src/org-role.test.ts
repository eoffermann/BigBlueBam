import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { membershipOrgRole } from './org-role.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('membershipOrgRole', () => {
  it('is the built-in role, member for a custom group, and guest with no group row', () => {
    for (const role of ['owner', 'admin', 'member', 'viewer', 'guest']) {
      expect(membershipOrgRole(true, role)).toBe(role);
    }
    expect(membershipOrgRole(true, null)).toBe('member');
    expect(membershipOrgRole(false, null)).toBe('guest');
    expect(membershipOrgRole(false, undefined)).toBe('guest');
  });
});

// Every satellite auth plugin reads the caller's org role from the same
// rows; each must resolve it with membershipOrgRole, so a membership with no
// org-scope group row is a guest everywhere, not a member.
describe('satellite auth plugins resolve the org role with membershipOrgRole', () => {
  const plugins = readdirSync(join(REPO, 'apps'))
    .filter((app) => app.endsWith('-api'))
    .map((app) => join(REPO, 'apps', app, 'src', 'plugins', 'auth.ts'))
    .filter((file) => existsSync(file) && /permissionGroups\.legacy_role/.test(readFileSync(file, 'utf8')));

  it('finds the satellite plugins', () => {
    expect(plugins.length).toBeGreaterThanOrEqual(15);
  });

  for (const file of plugins) {
    const rel = file.slice(REPO.length + 1).replace(/\\/g, '/');
    it(`${rel} has no member default and calls membershipOrgRole with the group row`, () => {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/role:\s*r\.role\s*\?\?\s*'member'/);
      expect(src).toMatch(/group_id:\s*accountGroupMemberships\.group_id/);
      expect(src).toMatch(/membershipOrgRole\(\s*r\.group_id\s*!==\s*null\s*,\s*r\.role\s*\)/);
    });
  }
});
