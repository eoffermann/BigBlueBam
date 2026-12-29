import { describe, expect, it } from 'vitest';
import { resolveSmtpHierarchy } from './index.js';

// An org relay override only ever carries the org's own credentials. When the
// org sets its own host and leaves user/password blank, the resolved config
// has no credentials, whatever the platform layer (env vars or the
// system_settings smtp_* rows) holds. The platform credentials belong to the
// platform relay host and are used only when the platform relay is the one
// that resolves.

const PLATFORM_ENV = {
  SMTP_HOST: 'relay.platform.example',
  SMTP_PORT: 587,
  SMTP_USER: 'platform-env-user',
  SMTP_PASS: 'platform-env-pass',
  EMAIL_FROM: 'noreply@platform.example',
};

const PLATFORM_DB = {
  smtp_host: 'relay.platform.example',
  smtp_port: 587,
  smtp_user: 'platform-db-user',
  smtp_password: 'platform-db-pass',
};

describe('org SMTP override credentials', () => {
  it('an org host with blank credentials resolves with no credentials (env platform layer)', () => {
    const cfg = resolveSmtpHierarchy(
      { host: 'smtp.org-relay.example', port: 25, user: '', password: '' },
      {},
      PLATFORM_ENV,
    );
    expect(cfg).not.toBeNull();
    expect(cfg!.layer).toBe('org');
    expect(cfg!.host).toBe('smtp.org-relay.example');
    expect(cfg!.user).toBeNull();
    expect(cfg!.pass).toBeNull();
  });

  it('an org host with missing credential fields resolves with no credentials (env platform layer)', () => {
    const cfg = resolveSmtpHierarchy({ host: 'smtp.org-relay.example', port: 587 }, {}, PLATFORM_ENV);
    expect(cfg).not.toBeNull();
    expect(cfg!.host).toBe('smtp.org-relay.example');
    expect(cfg!.user).toBeNull();
    expect(cfg!.pass).toBeNull();
  });

  it('an org host with blank credentials resolves with no credentials (system_settings platform layer)', () => {
    const cfg = resolveSmtpHierarchy(
      { host: 'smtp.org-relay.example', port: 25, user: '', password: '' },
      PLATFORM_DB,
      {},
    );
    expect(cfg).not.toBeNull();
    expect(cfg!.layer).toBe('org');
    expect(cfg!.user).toBeNull();
    expect(cfg!.pass).toBeNull();
  });

  it('an org host never pairs a platform password with an org username', () => {
    const cfg = resolveSmtpHierarchy(
      { host: 'smtp.org-relay.example', port: 587, user: 'org-user', password: '' },
      PLATFORM_DB,
      PLATFORM_ENV,
    );
    expect(cfg!.user).toBe('org-user');
    expect(cfg!.pass).toBeNull();
  });

  it('keeps the org credentials when the org supplies them', () => {
    const cfg = resolveSmtpHierarchy(
      { host: 'smtp.org-relay.example', port: 587, user: 'org-user', password: 'org-pass' },
      PLATFORM_DB,
      PLATFORM_ENV,
    );
    expect(cfg!.layer).toBe('org');
    expect(cfg!.user).toBe('org-user');
    expect(cfg!.pass).toBe('org-pass');
  });

  it('still uses the platform credentials when no org override is set', () => {
    const cfg = resolveSmtpHierarchy(null, PLATFORM_DB, PLATFORM_ENV);
    expect(cfg!.layer).toBe('platform');
    expect(cfg!.host).toBe('relay.platform.example');
    expect(cfg!.user).toBe('platform-db-user');
    expect(cfg!.pass).toBe('platform-db-pass');
  });

  it('an org override with a blank host falls through to the platform relay and its credentials', () => {
    const cfg = resolveSmtpHierarchy({ host: '  ', user: '', password: '' }, {}, PLATFORM_ENV);
    expect(cfg!.layer).toBe('env');
    expect(cfg!.host).toBe('relay.platform.example');
    expect(cfg!.user).toBe('platform-env-user');
    expect(cfg!.pass).toBe('platform-env-pass');
  });
});
