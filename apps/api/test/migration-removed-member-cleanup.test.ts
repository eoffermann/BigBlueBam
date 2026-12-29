import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Migration 0417 clears access left behind by members removed before the
// removal path cleaned up after itself: for every (user, org) pair with no
// organization_memberships row, it deletes the user's project and channel
// memberships, API keys pinned to the org, and group and per-account
// permission rows inside the org. Current members and SuperUsers are never
// touched. There is no in-process Postgres in this repo, so this checks the
// statements' shape; the migration runner applies the file on boot.

const FILE = resolve(
  __dirname,
  '..',
  '..',
  '..',
  'infra',
  'postgres',
  'migrations',
  '0417_clear_access_of_removed_org_members.sql',
);

function statements(): string[] {
  const body = readFileSync(FILE, 'utf8')
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');
  return body
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('migration 0417 clears access of removed members only', () => {
  const stmts = statements();

  it.each([
    'project_memberships',
    'banter_channel_memberships',
    'api_keys',
    'account_group_memberships',
    'account_permissions',
  ])('deletes leftover %s rows', (table) => {
    expect(stmts.some((s) => s.includes(`DELETE FROM ${table} `))).toBe(true);
  });

  it('every delete is limited to non-members and skips SuperUsers', () => {
    const deletes = stmts.filter((s) => s.includes('DELETE FROM'));
    expect(deletes.length).toBe(7);
    for (const s of deletes) {
      expect(s).toMatch(/NOT EXISTS \( SELECT 1 FROM organization_memberships om WHERE om\.user_id = \w+\.user_id AND om\.org_id = \w+\.(org_id|scope_id) \)/);
      expect(s).toContain('u.is_superuser = false');
    }
  });

  it('keeps banter member_count in step, subtracting the removed rows', () => {
    const channel = stmts.find((s) => s.includes('DELETE FROM banter_channel_memberships'))!;
    expect(channel).toContain('UPDATE banter_channels');
    expect(channel).toContain('SELECT count(*) FROM removed r WHERE r.channel_id = c.id');
  });

  it('only deletes pinned API keys', () => {
    const keys = stmts.find((s) => s.includes('DELETE FROM api_keys'))!;
    expect(keys).toContain('k.org_id IS NOT NULL');
  });
});
