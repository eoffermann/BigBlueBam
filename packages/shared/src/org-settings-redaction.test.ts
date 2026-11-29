import { describe, it, expect } from 'vitest';
import {
  SECRET_MASK,
  isSecretSettingsKey,
  publicOrgView,
  redactOrgSettings,
  stripMaskedSecrets,
} from './org-settings-redaction.js';

const SETTINGS = {
  smtp: {
    host: 'smtp.gilligantravel.example',
    port: 587,
    user: 'skipper',
    password: 'coconut-radio-42',
    from: 'ops@gilligantravel.example',
    secure: false,
  },
  permissions: { members_can_create_api_keys: true, members_can_invite_members: false },
  launchpad_apps: ['bam', 'banter'],
  av: { allow_unscanned_access: false },
};

describe('redactOrgSettings (#449)', () => {
  it('removes smtp.password and keeps every other smtp field', () => {
    const out = redactOrgSettings(SETTINGS);
    expect(out.smtp).toEqual({
      host: 'smtp.gilligantravel.example',
      port: 587,
      user: 'skipper',
      from: 'ops@gilligantravel.example',
      secure: false,
    });
    expect(JSON.stringify(out)).not.toContain('coconut-radio-42');
  });

  it('keeps permission flags, arrays and other non-secret keys verbatim', () => {
    const out = redactOrgSettings(SETTINGS);
    expect(out.permissions).toEqual(SETTINGS.permissions);
    expect(out.launchpad_apps).toEqual(SETTINGS.launchpad_apps);
    expect(out.av).toEqual(SETTINGS.av);
  });

  it('does not mutate the input', () => {
    const copy = structuredClone(SETTINGS);
    redactOrgSettings(SETTINGS);
    expect(SETTINGS).toEqual(copy);
  });

  it('removes secret-looking keys anywhere, including future ones', () => {
    const out = redactOrgSettings({
      oauth: { client_id: 'abc', client_secret: 'shh' },
      webhooks: [{ url: 'https://hooks.example/x', signing_secret: 'whsec' }],
      integrations: { slack: { access_token: 'xoxb', api_key: 'k', apiKey: 'k2' } },
      credentials: { user: 'u', pass: 'p' },
      sso: { private_key: '-----BEGIN', require_password: true },
    });
    expect(out).toEqual({
      oauth: { client_id: 'abc' },
      webhooks: [{ url: 'https://hooks.example/x' }],
      integrations: { slack: {} },
      sso: { require_password: true },
    });
  });

  it('leaves null, empty and non-object settings alone', () => {
    expect(redactOrgSettings(null)).toBeNull();
    expect(redactOrgSettings({})).toEqual({});
    expect(redactOrgSettings({ smtp: { password: '' } })).toEqual({ smtp: { password: '' } });
  });

  it('classifies keys on the whole name or suffix only', () => {
    for (const k of ['password', 'smtp_password', 'client_secret', 'access_token', 'api_key', 'apikey', 'credentials']) {
      expect(isSecretSettingsKey(k)).toBe(true);
    }
    for (const k of ['members_can_create_api_keys', 'host', 'token_ttl_seconds', 'password_policy']) {
      expect(isSecretSettingsKey(k)).toBe(false);
    }
  });
});

describe('publicOrgView', () => {
  it('redacts settings and keeps the rest of the row', () => {
    const row = { id: 'o1', name: 'Gilligan Travel', settings: SETTINGS, member_count: 7 };
    const out = publicOrgView(row);
    expect(out.id).toBe('o1');
    expect(out.member_count).toBe(7);
    expect((out.settings as typeof SETTINGS).smtp).not.toHaveProperty('password');
  });

  it('passes a row without settings through', () => {
    const row = { id: 'o1', name: 'x' };
    expect(publicOrgView(row)).toBe(row);
  });
});

describe('stripMaskedSecrets', () => {
  it('drops a secret key whose value is the mask sentinel', () => {
    expect(stripMaskedSecrets({ smtp: { host: 'h', password: SECRET_MASK } })).toEqual({ smtp: { host: 'h' } });
  });

  it('keeps a real new secret and a null that removes one', () => {
    expect(stripMaskedSecrets({ smtp: { password: 'new' } })).toEqual({ smtp: { password: 'new' } });
    expect(stripMaskedSecrets({ smtp: { password: null } })).toEqual({ smtp: { password: null } });
  });
});
