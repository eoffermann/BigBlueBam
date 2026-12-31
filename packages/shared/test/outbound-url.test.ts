import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  checkOutboundUrl,
  isBlockedAddress,
  safeFetch,
  readBodyCapped,
  createGuardedDispatcher,
  createGuardedLookup,
  OutboundUrlError,
  OutboundBodyTooLargeError,
  WEB_PORTS_ONLY,
} from '../src/outbound-url.js';

const EXEMPTION_VARS = [
  'BBB_OUTBOUND_ALLOWED_HOSTS',
  'BBB_OUTBOUND_ALLOWED_LLM_HOSTS',
  'BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS',
  'BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES',
];

afterEach(() => {
  for (const v of EXEMPTION_VARS) delete process.env[v];
});

// KEEP IN STEP: the voice agent has a Python port of these rules
// (apps/voice-agent/src/recording_source.py). Two checks keep the two
// implementations in step:
//   - test_recording_source.py diffs its copy of the two tables below
//     (BLOCKED_ADDRESSES / PUBLIC_ADDRESSES) against this file's text;
//   - both implementations are run over the generated corpus in
//     fixtures/outbound-address-corpus.json (scripts/gen-outbound-address-corpus.mjs),
//     here and in test_recording_source.py, so a behaviour change on either
//     side fails a test, not only a table edit.
describe('isBlockedAddress agrees with the shared address corpus', () => {
  it('gives the recorded answer for every corpus entry', () => {
    const corpus = JSON.parse(
      readFileSync(fileURLToPath(new URL('./fixtures/outbound-address-corpus.json', import.meta.url)), 'utf8'),
    ) as Array<{ address: string; blocked: boolean }>;
    expect(corpus.length).toBeGreaterThan(500);
    const mismatches = corpus.filter((e) => isBlockedAddress(e.address) !== e.blocked);
    expect(mismatches).toEqual([]);
  });
});

describe('isBlockedAddress', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.0.0.2',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:a9fe:a9fe::1',
    '2001::1',
    '2001:db8::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '[::1]',
    'not-an-ip',
  ])('refuses %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.15.255.255',
    '172.32.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '2001:4860:4860::8888',
    '2606:4700::1111',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    '2002:808:808::1',
  ])('allows public address %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('checkOutboundUrl', () => {
  it.each([
    'not a url',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://localhost/',
    'http://LOCALHOST./',
    'http://app.localhost/',
    'http://qdrant:6333/collections',
    'http://minio:9000/',
    'http://voice-agent:4003/',
    'http://api:4000/health',
    'http://postgres.railway.internal/',
    'http://host.docker.internal/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://printer.local/',
    'http://127.0.0.1:6379/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://10.1.2.3/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/',
    'https://[::ffff:7f00:1]/',
    'http://[fe80::1]/',
  ])('refuses %s', (url) => {
    expect(checkOutboundUrl(url).ok).toBe(false);
  });

  it.each([
    'https://example.com/',
    'http://example.com:8080/x?y=1',
    'https://user:pass@calendar.example.org/feed.ics',
    'https://93.184.216.34/',
    'https://[2606:4700::1111]/',
  ])('allows %s', (url) => {
    expect(checkOutboundUrl(url).ok).toBe(true);
  });

  it('requireHttps refuses http', () => {
    expect(checkOutboundUrl('http://example.com/', { requireHttps: true }).ok).toBe(false);
    expect(checkOutboundUrl('https://example.com/', { requireHttps: true }).ok).toBe(true);
  });

  it('allowHost restricts destinations', () => {
    const allowHost = (h: string) => h === 'files.slack.com';
    expect(checkOutboundUrl('https://files.slack.com/x', { allowHost }).ok).toBe(true);
    expect(checkOutboundUrl('https://evil.example/x', { allowHost }).ok).toBe(false);
  });

  it('allowedPorts: WEB_PORTS_ONLY keeps default and explicit 80/443, refuses others', () => {
    const p = { allowedPorts: WEB_PORTS_ONLY };
    expect(checkOutboundUrl('http://example.com/', p).ok).toBe(true);
    expect(checkOutboundUrl('https://example.com/', p).ok).toBe(true);
    expect(checkOutboundUrl('http://example.com:80/', p).ok).toBe(true);
    expect(checkOutboundUrl('https://example.com:443/', p).ok).toBe(true);
    expect(checkOutboundUrl('http://example.com:443/', p).ok).toBe(true);
    for (const url of ['http://example.com:22/', 'https://example.com:8443/', 'http://93.184.216.34:6379/']) {
      expect(checkOutboundUrl(url, p).ok).toBe(false);
    }
    // Without the option any port on a public host is still allowed.
    expect(checkOutboundUrl('https://example.com:8443/').ok).toBe(true);
  });

  it('allowedPorts does not apply to a host the operator exempted for the purpose', () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    const p = { allowedPorts: WEB_PORTS_ONLY, operatorExemption: 'llm' as const };
    expect(checkOutboundUrl('http://ollama:11434/api/tags', p).ok).toBe(true);
    // A public host on an odd port is still refused under the same policy.
    expect(checkOutboundUrl('https://llm.example:8443/', p).ok).toBe(false);
    // And the exemption does not leak to requests without the purpose.
    expect(checkOutboundUrl('http://ollama:11434/', { allowedPorts: WEB_PORTS_ONLY }).ok).toBe(false);
  });
});

describe('operator exemptions are scoped by purpose', () => {
  it('an LLM host exemption applies to LLM requests only', () => {
    expect(checkOutboundUrl('http://ollama:11434/v1', { operatorExemption: 'llm' }).ok).toBe(false);
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama, llm.corp.local';
    expect(checkOutboundUrl('http://ollama:11434/v1', { operatorExemption: 'llm' }).ok).toBe(true);
    expect(checkOutboundUrl('http://llm.corp.local/v1', { operatorExemption: 'llm' }).ok).toBe(true);
    expect(checkOutboundUrl('http://minio:9000/', { operatorExemption: 'llm' }).ok).toBe(false);
    // Link previews, link titles, ICS feeds and Slack import pass no purpose.
    expect(checkOutboundUrl('http://ollama:11434/v1').ok).toBe(false);
    expect(checkOutboundUrl('http://ollama:11434/v1', { operatorExemption: 'webhook' }).ok).toBe(false);
    expect(checkOutboundUrl('http://ollama:11434/v1', { operatorExemption: 'ics' }).ok).toBe(false);
  });

  it('a webhook host exemption applies to webhook requests only', () => {
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'mock-receiver';
    expect(checkOutboundUrl('http://mock-receiver:4000/hook', { operatorExemption: 'webhook' }).ok).toBe(true);
    expect(checkOutboundUrl('http://mock-receiver:4000/hook').ok).toBe(false);
    expect(checkOutboundUrl('http://mock-receiver:4000/hook', { operatorExemption: 'llm' }).ok).toBe(false);
  });

  it('the former shared variable exempts no request', () => {
    process.env.BBB_OUTBOUND_ALLOWED_HOSTS = 'ollama';
    expect(checkOutboundUrl('http://ollama:11434/v1').ok).toBe(false);
    for (const p of ['llm', 'webhook', 'ics'] as const) {
      expect(checkOutboundUrl('http://ollama:11434/v1', { operatorExemption: p }).ok).toBe(false);
    }
  });

  it('an exemption still honors requireHttps and allowHost', () => {
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'mock-receiver';
    expect(
      checkOutboundUrl('http://mock-receiver/hook', { operatorExemption: 'webhook', requireHttps: true }).ok,
    ).toBe(false);
    expect(
      checkOutboundUrl('https://mock-receiver/hook', { operatorExemption: 'webhook', allowHost: () => false }).ok,
    ).toBe(false);
  });

  it('an ICS exemption is an exact URL prefix, not a whole host', () => {
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'http://minio:9000/gilligan-feeds/';
    const ics = { operatorExemption: 'ics' } as const;
    expect(checkOutboundUrl('http://minio:9000/gilligan-feeds/rescue-watch-rota.ics', ics).ok).toBe(true);
    for (const url of [
      'http://minio:9000/other-bucket/x.ics',
      'http://minio:9000/gilligan-feeds',
      'http://minio:9000/gilligan-feeds-2/x.ics',
      'http://minio:9000/gilligan-feeds/../other/x.ics',
      'http://minio:9000/gilligan-feeds/%2e%2e/other/x.ics',
      'http://minio:9001/gilligan-feeds/x.ics',
      'https://minio:9000/gilligan-feeds/x.ics',
      'http://user:pw@minio:9000/gilligan-feeds/x.ics',
    ]) {
      expect(checkOutboundUrl(url, ics).ok, url).toBe(false);
    }
    expect(checkOutboundUrl('http://minio:9000/gilligan-feeds/x.ics').ok).toBe(false);
    expect(checkOutboundUrl('http://minio:9000/gilligan-feeds/x.ics', { operatorExemption: 'llm' }).ok).toBe(false);
  });

  it('a bare hostname in the ICS variable exempts nothing', () => {
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'minio';
    expect(checkOutboundUrl('http://minio:9000/gilligan-feeds/x.ics', { operatorExemption: 'ics' }).ok).toBe(false);
  });
});

function okResponse(body = 'ok', init: ResponseInit = {}) {
  return new Response(body, { status: 200, ...init });
}

describe('safeFetch', () => {
  it('never calls fetch for a refused URL', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called++;
      return okResponse();
    }) as unknown as typeof fetch;
    await expect(safeFetch('http://qdrant:6333/', {}, { fetchImpl })).rejects.toBeInstanceOf(OutboundUrlError);
    expect(called).toBe(0);
  });

  it('passes redirect manual to fetch', async () => {
    const inits: RequestInit[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      inits.push(init);
      return okResponse();
    }) as unknown as typeof fetch;
    const res = await safeFetch('https://93.184.216.34/', { method: 'POST', body: 'x' }, { fetchImpl });
    expect(res.status).toBe(200);
    expect(inits[0]!.redirect).toBe('manual');
  });

  it('refuses a redirect to an internal host', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(null, { status: 307, headers: { location: 'http://voice-agent:4003/x' } });
    }) as unknown as typeof fetch;
    await expect(safeFetch('https://93.184.216.34/', {}, { fetchImpl })).rejects.toBeInstanceOf(OutboundUrlError);
    expect(urls).toEqual(['https://93.184.216.34/']);
  });

  it('refuses a redirect to an exempt host when the request has no purpose', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    process.env.BBB_OUTBOUND_ALLOWED_WEBHOOK_HOSTS = 'ollama';
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(null, { status: 302, headers: { location: 'http://ollama:11434/api/tags' } });
    }) as unknown as typeof fetch;
    await expect(safeFetch('https://93.184.216.34/', {}, { fetchImpl })).rejects.toBeInstanceOf(OutboundUrlError);
    expect(urls).toEqual(['https://93.184.216.34/']);
  });

  it('follows a redirect to an exempt host for a request of that purpose', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'ollama';
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      if (urls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'http://ollama:11434/v1' } });
      }
      return okResponse('llm');
    }) as unknown as typeof fetch;
    const res = await safeFetch('https://93.184.216.34/', {}, { fetchImpl, operatorExemption: 'llm' });
    expect(await res.text()).toBe('llm');
    expect(urls).toEqual(['https://93.184.216.34/', 'http://ollama:11434/v1']);
  });

  it('uses a separate default dispatcher per purpose', async () => {
    const seen: unknown[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      seen.push((init as unknown as { dispatcher: unknown }).dispatcher);
      return okResponse();
    }) as unknown as typeof fetch;
    await safeFetch('https://93.184.216.34/', {}, { fetchImpl });
    await safeFetch('https://93.184.216.34/', {}, { fetchImpl, operatorExemption: 'llm' });
    await safeFetch('https://93.184.216.34/', {}, { fetchImpl, operatorExemption: 'llm' });
    await safeFetch('https://93.184.216.34/', {}, { fetchImpl, operatorExemption: 'webhook' });
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen[1]).toBe(seen[2]);
    expect(seen[3]).not.toBe(seen[1]);
    expect(seen[3]).not.toBe(seen[0]);
  });

  it('follows a public redirect and drops credentials across origins', async () => {
    const seen: Array<{ url: string; auth: string | null; method?: string }> = [];
    const fetchImpl = (async (u: string, init: RequestInit) => {
      seen.push({ url: u, auth: new Headers(init.headers).get('authorization'), method: init.method });
      if (seen.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://93.184.216.35/final' } });
      }
      return okResponse('final');
    }) as unknown as typeof fetch;
    const res = await safeFetch(
      'https://93.184.216.34/start',
      { method: 'POST', body: 'x', headers: { Authorization: 'Bearer t' } },
      { fetchImpl },
    );
    expect(await res.text()).toBe('final');
    expect(seen[0]!.auth).toBe('Bearer t');
    expect(seen[1]).toEqual({ url: 'https://93.184.216.35/final', auth: null, method: 'GET' });
  });

  it('returns the 3xx as-is when maxRedirects is 0', async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 307, headers: { location: 'http://10.0.0.1/' } })) as unknown as typeof fetch;
    const res = await safeFetch('https://93.184.216.34/', {}, { fetchImpl, maxRedirects: 0 });
    expect(res.status).toBe(307);
  });

  it('stops after maxRedirects hops', async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://93.184.216.34/again' } })) as unknown as typeof fetch;
    await expect(safeFetch('https://93.184.216.34/', {}, { fetchImpl, maxRedirects: 2 })).rejects.toThrow(
      'Too many redirects',
    );
  });
});

describe('guarded lookup (connect-time check)', () => {
  it('refuses a hostname whose DNS answer is private', async () => {
    const lookup = createGuardedLookup((_h, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]));
    const err = await new Promise<unknown>((resolve) => lookup('public.example', {}, (e) => resolve(e)));
    expect(err).toBeInstanceOf(OutboundUrlError);
  });

  it('refuses when any one of several answers is private', async () => {
    const lookup = createGuardedLookup((_h, cb) =>
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '::1', family: 6 },
      ]),
    );
    const err = await new Promise<unknown>((resolve) => lookup('public.example', { all: true }, (e) => resolve(e)));
    expect(err).toBeInstanceOf(OutboundUrlError);
  });

  it('lets an exempt host resolve to a private address only for its purpose', async () => {
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'local-llm.example';
    process.env.BBB_OUTBOUND_ALLOWED_ICS_URL_PREFIXES = 'http://minio:9000/gilligan-feeds/';
    const answer = (_h: string, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: '10.0.0.7', family: 4 }]);
    const run = (purpose: 'llm' | 'webhook' | 'ics' | undefined, host: string) =>
      new Promise<unknown>((resolve) => createGuardedLookup(answer, purpose)(host, {}, (e) => resolve(e)));
    expect(await run('llm', 'local-llm.example')).toBeNull();
    expect(await run(undefined, 'local-llm.example')).toBeInstanceOf(OutboundUrlError);
    expect(await run('webhook', 'local-llm.example')).toBeInstanceOf(OutboundUrlError);
    expect(await run('ics', 'minio')).toBeNull();
    expect(await run(undefined, 'minio')).toBeInstanceOf(OutboundUrlError);
    expect(await run('llm', 'minio')).toBeInstanceOf(OutboundUrlError);
  });

  it('hands back public answers in both calling conventions', async () => {
    const lookup = createGuardedLookup((_h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]));
    const single = await new Promise<unknown[]>((resolve) =>
      lookup('public.example', {}, (e, a, f) => resolve([e, a, f])),
    );
    expect(single).toEqual([null, '93.184.216.34', 4]);
    const all = await new Promise<unknown[]>((resolve) =>
      lookup('public.example', { all: true }, (e, a) => resolve([e, a])),
    );
    expect(all).toEqual([null, [{ address: '93.184.216.34', family: 4 }]]);
  });
});

describe('safeFetch with the real dispatcher', () => {
  let server: Server | null = null;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  async function startServer(): Promise<number> {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('internal-data');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    return (server!.address() as AddressInfo).port;
  }

  it('does not connect when the name resolves to loopback', async () => {
    const port = await startServer();
    const dispatcher = createGuardedDispatcher((_h, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    await expect(
      safeFetch(`http://rebind.example:${port}/`, {}, { dispatcher, timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(OutboundUrlError);
    await dispatcher.close();
  });

  it('connects to an operator-listed LLM host on the local network for an LLM request', async () => {
    const port = await startServer();
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'local-llm.example';
    const dispatcher = createGuardedDispatcher((_h, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), 'llm');
    const res = await safeFetch(
      `http://local-llm.example:${port}/`,
      {},
      { dispatcher, timeoutMs: 5000, operatorExemption: 'llm' },
    );
    expect(await res.text()).toBe('internal-data');
    await dispatcher.close();
  });

  it('does not connect to an operator-listed LLM host for a request with no purpose', async () => {
    const port = await startServer();
    process.env.BBB_OUTBOUND_ALLOWED_LLM_HOSTS = 'local-llm.example';
    const dispatcher = createGuardedDispatcher((_h, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    await expect(
      safeFetch(`http://local-llm.example:${port}/`, {}, { dispatcher, timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(OutboundUrlError);
    await dispatcher.close();
  });
});

describe('readBodyCapped', () => {
  it('reads a body under the cap', async () => {
    const buf = await readBodyCapped(okResponse('hello'), 10);
    expect(buf.toString()).toBe('hello');
  });

  it('throws once the body passes the cap', async () => {
    await expect(readBodyCapped(okResponse('x'.repeat(100)), 10)).rejects.toBeInstanceOf(
      OutboundBodyTooLargeError,
    );
  });

  it('throws early on a declared oversize content-length', async () => {
    const res = okResponse('x', { headers: { 'content-length': '999999' } });
    await expect(readBodyCapped(res, 10)).rejects.toBeInstanceOf(OutboundBodyTooLargeError);
  });
});
