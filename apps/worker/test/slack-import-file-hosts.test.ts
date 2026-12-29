// The Slack import downloads archive files (url_private_download /
// url_private, taken from the uploaded archive) only from Slack file hosts
// over https, and only with a Slack-shaped bearer token. Any other URL is
// never fetched and the attachment stays a stub.

import { describe, it, expect, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { Readable } from 'node:stream';
import JSZip from 'jszip';

vi.mock('../src/utils/db.js', () => ({
  getDb: vi.fn(),
}));

import { processSlackImportJob, type SlackImportJobData } from '../src/jobs/slack-import.job.js';
import { getDb } from '../src/utils/db.js';
import { buildMiniWorkspaceZip } from './fixtures/slack-mini-workspace.js';

// A made-up value in the accepted bot-token shape, assembled so it never looks
// like a real credential to secret scanners.
const SLACK_TOKEN = ['xoxb', 'test', 'token', 'not', 'real'].join('-');

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(() => mockLogger),
} as unknown as Logger;

// Minimal SQL-string-routed DB mock (same approach as slack-import.handler.test.ts).
function createMockDb(importRow: Record<string, unknown>) {
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;
  let status = 'pending';
  return {
    execute: vi.fn(async (q: unknown) => {
      const s = JSON.stringify(q);
      if (s.includes('FROM banter_slack_imports') && s.includes('WHERE id =')) {
        if (s.includes('SELECT status')) return [{ status }];
        return [{ ...importRow, status, totals_imported: {} }];
      }
      if (s.includes('UPDATE banter_slack_imports')) {
        if (s.includes('"running"')) status = 'running';
        return [];
      }
      if (s.includes('INSERT INTO users')) return [{ id: id('u') }];
      if (s.includes('INSERT INTO banter_channel_groups')) return [{ id: id('cg') }];
      if (s.includes('INSERT INTO projects')) return [{ id: id('proj') }];
      if (s.includes('INSERT INTO banter_channels')) return [{ id: id('chan') }];
      if (s.includes('INSERT INTO banter_messages')) return [{ id: id('msg') }];
      return [];
    }),
  };
}

type Fixture = Awaited<ReturnType<typeof buildMiniWorkspaceZip>>;

async function buildArchive(files: Array<Record<string, unknown>>): Promise<{ zip: Buffer; fixture: Fixture }> {
  const fixture = await buildMiniWorkspaceZip();
  const zip = await JSZip.loadAsync(fixture.zip);
  const path = 'engineering/2024-01-01.json';
  const messages = JSON.parse(await zip.file(path)!.async('string')) as Array<Record<string, unknown>>;
  // None of these file ids is embedded in the archive, so each one takes
  // the download branch.
  messages[0]!.files = files;
  zip.file(path, JSON.stringify(messages));
  return { zip: await zip.generateAsync({ type: 'nodebuffer' }), fixture };
}

async function runImport(zip: Buffer, fixture: Fixture, token: string | null, fetchImpl: typeof fetch) {
  const importRow = {
    id: 'import-hosts',
    org_id: 'org-1',
    project_id: 'proj-1',
    channel_group_id: null,
    initiated_by: 'user-1',
    workspace_name: fixture.workspaceName,
    source_filename: 'x.zip',
    source_size_bytes: zip.length,
    source_minio_key: 'slack-imports/org-1/import-hosts.zip',
    mapping: {
      users: fixture.users.map((u) => ({
        slack_user_id: u.id,
        action: 'stub',
        target_user_id: null,
        slack_email: u.email ?? null,
        slack_display_name: u.name,
      })),
      channels: fixture.channels.map((c) => ({
        slack_channel_id: c.id,
        slack_name: c.name,
        slack_type: 'public_channel',
        action: 'import_new',
        target_name: c.name,
        creator_slack_id: c.created_by,
        member_slack_ids: ['U001'],
        pins: [],
      })),
      project: { mode: 'use_existing', project_id: 'proj-1' },
      options: {
        preserve_timestamps: true,
        import_attachments: true,
        import_reactions: false,
        import_pins: false,
        import_dms: false,
        notify_on_completion: false,
        dry_run: false,
        daily_message_rate_cap: 5000,
        slack_bearer_token: token,
      },
    },
  };

  vi.mocked(getDb).mockReturnValue(createMockDb(importRow) as never);
  const minio = {
    getObject: vi.fn(async () => Readable.from(zip)),
    putObject: vi.fn(async () => ({ etag: 'mock', versionId: null })),
  };

  await processSlackImportJob(
    { id: 'bullmq:import-hosts', data: { import_id: 'import-hosts' }, name: 'slack-import' } as unknown as Job<SlackImportJobData>,
    mockLogger,
    {
      minio: minio as never,
      bucket: 'test-bucket',
      redis: { publish: vi.fn(async () => 1) } as never,
      emailQueue: { add: vi.fn(async () => undefined) } as never,
      cancelChecker: async () => false,
      fetchImpl,
    },
  );

  const fetchedUrls = vi.mocked(fetchImpl).mock.calls.map((c) => String((c as unknown[])[0]));
  const storedKeys = minio.putObject.mock.calls.map((c) => String((c as unknown[])[1]));
  return { fetchedUrls, storedKeys };
}

describe('Slack import file downloads', () => {
  it('never fetches metadata, internal or non-Slack URLs from the archive', async () => {
    const urls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://qdrant:6333/collections',
      'https://evil.example/x',
      'http://files.slack.com/plain-http',
    ];
    const { zip, fixture } = await buildArchive(
      urls.map((u, i) => ({ id: `F10${i}`, name: `f${i}.txt`, mimetype: 'text/plain', size: 1, url_private_download: u })),
    );
    const fetchImpl = vi.fn(async () => new Response('secret', { status: 200 })) as unknown as typeof fetch;

    const { fetchedUrls, storedKeys } = await runImport(zip, fixture, SLACK_TOKEN, fetchImpl);

    expect(fetchedUrls).toEqual([]);
    expect(storedKeys.some((k) => /\/F10\d$/.test(k))).toBe(false);
  });

  it('does not follow a redirect off the Slack file hosts', async () => {
    const { zip, fixture } = await buildArchive([
      { id: 'F200', name: 'a.png', mimetype: 'image/png', size: 1, url_private_download: 'https://files.slack.com/files-pri/T1/a.png' },
    ]);
    const fetchImpl = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'http://voice-agent:4003/' } }),
    ) as unknown as typeof fetch;

    const { fetchedUrls, storedKeys } = await runImport(zip, fixture, SLACK_TOKEN, fetchImpl);

    expect(fetchedUrls).toEqual(['https://files.slack.com/files-pri/T1/a.png']);
    expect(storedKeys.some((k) => k.endsWith('/F200'))).toBe(false);
  });

  it('does not download anything with a token that is not a Slack token', async () => {
    const { zip, fixture } = await buildArchive([
      { id: 'F300', name: 'a.png', mimetype: 'image/png', size: 1, url_private: 'https://files.slack.com/files-pri/T1/a.png' },
    ]);
    const fetchImpl = vi.fn(async () => new Response('png', { status: 200 })) as unknown as typeof fetch;

    const { fetchedUrls } = await runImport(zip, fixture, 'x', fetchImpl);

    expect(fetchedUrls).toEqual([]);
  });

  it('downloads a Slack-hosted file with a Slack token and stores it', async () => {
    const { zip, fixture } = await buildArchive([
      { id: 'F400', name: 'a.png', mimetype: 'image/png', size: 3, url_private: 'https://files.slack.com/files-pri/T1/a.png' },
    ]);
    const fetchImpl = vi.fn(async () => new Response('png', { status: 200 })) as unknown as typeof fetch;

    const { fetchedUrls, storedKeys } = await runImport(zip, fixture, SLACK_TOKEN, fetchImpl);

    expect(fetchedUrls).toEqual(['https://files.slack.com/files-pri/T1/a.png']);
    const init = vi.mocked(fetchImpl).mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${SLACK_TOKEN}`);
    expect(init.redirect).toBe('manual');
    expect(storedKeys).toContain('attachments/org-1/slack-imports/import-hosts/F400');
  });
});
