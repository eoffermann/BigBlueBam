/**
 * Slack import rules shared by banter-api (which accepts the import
 * options) and the worker (which downloads archive files with them).
 */

/**
 * Slack API tokens: bot (xoxb-), user (xoxp-), app-level (xoxa-), legacy
 * workspace/session (xoxe-, xoxr-, xoxs-) and rotating tokens prefixed with
 * "xoxe.". Anything else is not a Slack token and is never sent anywhere.
 */
export const SLACK_BEARER_TOKEN_PATTERN = /^(?:xoxe\.)?xox[abeprs]-[A-Za-z0-9-]{8,}$/;

export function isSlackBearerToken(value: unknown): value is string {
  return typeof value === 'string' && SLACK_BEARER_TOKEN_PATTERN.test(value);
}

/**
 * The only hosts a Slack export's file URLs (url_private /
 * url_private_download) are downloaded from, on every redirect hop.
 *
 * These are the commercial Slack file hosts. GovSlack and other separately
 * hosted Slack tenants serve files from other domains, which are not
 * listed, so their files are not downloaded (the attachments stay stubs).
 * Add a tenant's file host here once that tenant type is supported.
 */
export const SLACK_FILE_HOSTS: ReadonlySet<string> = new Set([
  'files.slack.com',
  'files-origin.slack.com',
  'files-edge.slack.com',
]);

export function isSlackFileHost(host: string): boolean {
  return SLACK_FILE_HOSTS.has(host.toLowerCase().replace(/\.$/, ''));
}

/** Largest single file the Slack import downloads (bytes). */
export const SLACK_IMPORT_MAX_FILE_BYTES = 100 * 1024 * 1024;
