// The api's save-time URL checks (LLM provider endpoints, Slack webhooks,
// system settings, agent runner webhooks) apply the shared outbound rule:
// bare docker service names and every IPv6 spelling of an internal IPv4
// address are refused, public hosts are accepted.

import { describe, it, expect, afterEach } from 'vitest';
import { validateExternalUrl } from '../src/lib/url-validator.js';
import { validateWebhookUrl } from '../src/lib/webhook-url-validator.js';

const EXEMPTION_VARS = [
  'BBB_OUTBOUND_ALLOWED_HOSTS',
  'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
  'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
  'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
];

describe('operator exemptions in the api save-time checks', () => {
  afterEach(() => {
    for (const v of EXEMPTION_VARS) delete process.env[v];
  });

  it('an LLM host is accepted as an LLM provider endpoint only', () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    // LLM provider routes pass the 'llm' purpose.
    expect(validateExternalUrl('http://ollama:11434/v1', { operatorExemption: 'llm' }).safe).toBe(true);
    // Slack webhooks and system settings pass none.
    expect(validateExternalUrl('http://ollama:11434/v1').safe).toBe(false);
    expect(validateWebhookUrl('http://ollama:11434/hook', 'test').safe).toBe(false);
  });

  it('the former shared variable exempts nothing', () => {
    process.env.BBB_OUTBOUND_ALLOWED_HOSTS = 'ollama';
    expect(validateExternalUrl('http://ollama:11434/v1').safe).toBe(false);
    expect(validateExternalUrl('http://ollama:11434/v1', { operatorExemption: 'llm' }).safe).toBe(false);
    expect(validateWebhookUrl('http://ollama:11434/hook', 'test').safe).toBe(false);
  });
});

describe('outbound URL guard (api save-time checks)', () => {
  it('validateExternalUrl refuses a bare docker service hostname', () => {
    expect(validateExternalUrl('http://qdrant:6333/collections').safe).toBe(false);
    expect(validateExternalUrl('http://minio:9000/').safe).toBe(false);
    expect(validateExternalUrl('http://postgres.railway.internal:5432/').safe).toBe(false);
  });

  it('validateExternalUrl refuses the metadata address in IPv4-mapped IPv6 form', () => {
    // new URL() serializes this hostname as [::ffff:a9fe:a9fe].
    expect(new URL('http://[::ffff:169.254.169.254]/').hostname).toBe('[::ffff:a9fe:a9fe]');
    expect(validateExternalUrl('http://[::ffff:169.254.169.254]/latest/meta-data/').safe).toBe(false);
    expect(validateExternalUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/').safe).toBe(false);
  });

  it('validateWebhookUrl refuses loopback in IPv4-mapped IPv6 form in production', () => {
    expect(validateWebhookUrl('https://[::ffff:7f00:1]/', 'production').safe).toBe(false);
    expect(validateWebhookUrl('https://[::ffff:127.0.0.1]/', 'production').safe).toBe(false);
  });

  it('accepts public provider and webhook hosts', () => {
    expect(validateExternalUrl('https://api.openai.com').safe).toBe(true);
    expect(validateExternalUrl('https://hooks.slack.com/services/T000/B000/XXXX').safe).toBe(true);
    expect(validateWebhookUrl('https://runner.example.com/hook', 'production').safe).toBe(true);
  });
});
