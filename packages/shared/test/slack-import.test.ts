import { describe, it, expect } from 'vitest';
import { isSlackBearerToken, isSlackFileHost } from '../src/slack-import.js';

describe('isSlackBearerToken', () => {
  it.each(['xoxb-1234567890-abcdefghij', 'xoxp-1234-5678-abcdefgh', 'xoxe.xoxp-1-abcdefghijk'])('accepts %s', (t) => {
    expect(isSlackBearerToken(t)).toBe(true);
  });

  it.each(['x', '', 'Bearer xoxb-123', 'xoxb-', 'xoxz-1234567890', 'xoxb-12345678 \n', null, 42])('refuses %s', (t) => {
    expect(isSlackBearerToken(t)).toBe(false);
  });
});

describe('isSlackFileHost', () => {
  it('accepts the Slack file hosts only', () => {
    expect(isSlackFileHost('files.slack.com')).toBe(true);
    expect(isSlackFileHost('FILES.SLACK.COM.')).toBe(true);
    expect(isSlackFileHost('slack.com')).toBe(false);
    expect(isSlackFileHost('files.slack.com.evil.example')).toBe(false);
    expect(isSlackFileHost('169.254.169.254')).toBe(false);
  });
});
