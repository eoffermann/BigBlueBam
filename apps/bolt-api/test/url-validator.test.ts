import { describe, it, expect } from 'vitest';
import { validateExternalUrl } from '../src/lib/url-validator.js';

// Bolt's save-time check for send_webhook URLs applies the shared outbound
// rule: internal service names and every spelling of an internal address
// are refused, public hosts are accepted.

describe('bolt validateExternalUrl', () => {
  it.each([
    'http://api:4000/internal',
    'http://bolt-api.railway.internal/',
    'http://127.0.0.1/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://169.254.169.254/',
    'ftp://example.com/',
  ])('refuses %s', (url) => {
    expect(validateExternalUrl(url).safe).toBe(false);
  });

  it('ignores every operator exemption list (any rule author can set a send_webhook URL)', () => {
    const vars = [
      'BBB_OUTBOUND_ALLOWED_HOSTS',
      'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
      'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
    ];
    for (const v of vars) process.env[v] = 'ollama';
    try {
      expect(validateExternalUrl('http://ollama:11434/api/tags').safe).toBe(false);
    } finally {
      for (const v of vars) delete process.env[v];
    }
  });

  it('accepts a public webhook host', () => {
    expect(validateExternalUrl('https://hooks.example.com/bolt').safe).toBe(true);
  });
});
