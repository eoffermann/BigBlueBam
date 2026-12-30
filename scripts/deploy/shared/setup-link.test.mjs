// Unit tests for setup-link.mjs.

import { describe, expect, it } from 'vitest';
import { planSetupLink } from './setup-link.mjs';

const TOKEN = 'a'.repeat(48);

describe('planSetupLink', () => {
  it('prints the link on Docker Compose, which rewrites .env every run', () => {
    expect(
      planSetupLink({
        platformName: 'Docker Compose',
        token: TOKEN,
        baseUrl: 'http://localhost/',
        hadPriorConfig: true,
      }),
    ).toEqual({ kind: 'link', url: `http://localhost/b3/bootstrap#setup_token=${TOKEN}` });
  });

  it('prints the link on the first Railway run, when the services get this token', () => {
    expect(
      planSetupLink({
        platformName: 'Railway',
        token: TOKEN,
        baseUrl: 'https://bbam.example.com',
        hadPriorConfig: false,
      }).kind,
    ).toBe('link');
  });

  it('does not print a link on a later Railway run, where the live token may differ', () => {
    const plan = planSetupLink({
      platformName: 'Railway',
      token: TOKEN,
      baseUrl: 'https://bbam.example.com',
      hadPriorConfig: true,
    });
    expect(plan).toEqual({
      kind: 'read-live',
      template: 'https://bbam.example.com/b3/bootstrap#setup_token=<BOOTSTRAP_TOKEN>',
    });
    expect(JSON.stringify(plan)).not.toContain(TOKEN);
  });

  it('reports no link when no token is configured', () => {
    expect(
      planSetupLink({ platformName: 'Railway', token: '', baseUrl: 'x', hadPriorConfig: false }).kind,
    ).toBe('none');
    expect(
      planSetupLink({
        platformName: 'Docker Compose',
        token: '[REDACTED]',
        baseUrl: 'x',
        hadPriorConfig: false,
      }).kind,
    ).toBe('none');
  });
});
