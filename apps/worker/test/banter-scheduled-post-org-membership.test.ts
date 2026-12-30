import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type Redis from 'ioredis';

// The scheduled-post re-check decides org membership from
// organization_memberships (users.org_id is only the home org) and the
// org role from the org-scope group row (users.role no longer exists). A
// member whose home org is elsewhere still gets their scheduled post
// delivered in the channel's org; someone no longer in that org does not.

const { executed, membershipRow } = vi.hoisted(() => ({
  executed: [] as string[],
  membershipRow: { current: {} as Record<string, unknown> },
}));

function sqlToText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return String(q ?? '');
  return chunks
    .map((c) => {
      if (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)) {
        return (c as { value: string[] }).value.join('');
      }
      if (c && typeof c === 'object' && 'queryChunks' in (c as object)) return sqlToText(c);
      return '?';
    })
    .join('');
}

vi.mock('../src/utils/db.js', () => ({
  getDb: () => ({
    execute: vi.fn(async (q: unknown) => {
      const text = sqlToText(q);
      executed.push(text);
      if (text.includes('FROM banter_scheduled_messages')) {
        return [
          {
            id: 'sched-1',
            org_id: 'org-acme',
            channel_id: 'chan-1',
            author_id: 'user-alice',
            content: 'hello',
            content_format: 'plain',
            thread_parent_id: null,
            metadata: {},
            status: 'pending',
            scheduled_at: new Date(),
          },
        ];
      }
      if (text.includes('FROM banter_channels c')) return [membershipRow.current];
      if (text.includes('INSERT INTO banter_messages')) {
        return [{ id: 'msg-1', created_at: new Date() }];
      }
      return [];
    }),
  }),
}));

vi.mock('../src/utils/bolt-events.js', () => ({ publishBoltEvent: vi.fn(async () => {}) }));

import { processBanterScheduledPostJob } from '../src/jobs/banter-scheduled-post.job.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
const job = { id: 'job-1', data: { scheduled_message_id: 'sched-1' } } as unknown as Job<{
  scheduled_message_id: string;
}>;
const redis = { publish: vi.fn(async () => 1) } as unknown as Redis;

function delivered(): boolean {
  return executed.some((t) => t.includes("SET status = 'delivered'"));
}
function failed(): boolean {
  return executed.some((t) => t.includes("SET status = 'failed'"));
}

describe('scheduled post membership re-check uses org membership', () => {
  beforeEach(() => {
    executed.length = 0;
  });

  it('reads membership from organization_memberships and the role from group rows', async () => {
    membershipRow.current = { channel_role: 'member', org_role: 'member', is_superuser: false, in_org: true };
    await processBanterScheduledPostJob(job, redis, logger);
    const check = executed.find((t) => t.includes('FROM banter_channels c'))!;
    expect(check).toContain('organization_memberships');
    expect(check).toContain('account_group_memberships');
    expect(check).not.toMatch(/\bu\.role\b|\bu\.org_id\b/);
  });

  it('delivers for a channel member whose home org is a different org', async () => {
    membershipRow.current = { channel_role: 'member', org_role: 'member', is_superuser: false, in_org: true };
    await processBanterScheduledPostJob(job, redis, logger);
    expect(delivered()).toBe(true);
    expect(failed()).toBe(false);
  });

  it('delivers for an org admin of the channel org with no channel row', async () => {
    membershipRow.current = { channel_role: null, org_role: 'admin', is_superuser: false, in_org: true };
    await processBanterScheduledPostJob(job, redis, logger);
    expect(delivered()).toBe(true);
  });

  it('fails the post when the author is no longer a member of the channel org', async () => {
    membershipRow.current = { channel_role: 'member', org_role: null, is_superuser: false, in_org: false };
    await processBanterScheduledPostJob(job, redis, logger);
    expect(failed()).toBe(true);
    expect(delivered()).toBe(false);
  });
});
