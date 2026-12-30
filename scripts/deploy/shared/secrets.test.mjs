// Unit tests for the LiveKit part of buildEnvConfig.
//
// docker compose needs LIVEKIT_API_KEY / LIVEKIT_API_SECRET (it no longer
// falls back to LiveKit's public development pair), and the bundled
// LiveKit container runs whatever the operator picks. So every
// docker-compose choice, "Skip for now" included, writes a real pair.

import { describe, expect, it } from 'vitest';
import { buildEnvConfig, generateSecrets } from './secrets.mjs';

function choices(livekit, extra = {}) {
  return {
    secrets: generateSecrets(),
    storage: { storageProvider: 'minio' },
    vectorDb: { vectorProvider: 'qdrant-local' },
    livekit,
    integrations: {},
    domain: 'localhost',
    portMapping: null,
    tlsConfig: null,
    ...extra,
  };
}

describe('buildEnvConfig LiveKit keys', () => {
  it('built-in LiveKit gets the generated pair', () => {
    const c = choices({ livekitProvider: 'livekit-local' });
    const env = buildEnvConfig(c);
    expect(env.LIVEKIT_API_KEY).toBe(c.secrets.LIVEKIT_API_KEY);
    expect(env.LIVEKIT_API_SECRET).toBe(c.secrets.LIVEKIT_API_SECRET);
  });

  it('skipping LiveKit on docker-compose still writes a generated pair', () => {
    const c = choices({ livekitProvider: 'skip' });
    const env = buildEnvConfig(c);
    expect(env.LIVEKIT_API_KEY).toBe(c.secrets.LIVEKIT_API_KEY);
    expect(env.LIVEKIT_API_SECRET).toBe(c.secrets.LIVEKIT_API_SECRET);
    expect(env.LIVEKIT_API_KEY).not.toBe('devkey');
    expect(env.LIVEKIT_API_SECRET).toMatch(/^[0-9a-f]{64}$/);
  });

  it('skipping LiveKit on Railway (no bundled LiveKit) leaves the keys unset', () => {
    const env = buildEnvConfig(choices({ livekitProvider: 'skip' }, { bundledLiveKit: false }));
    expect(env).not.toHaveProperty('LIVEKIT_API_KEY');
    expect(env).not.toHaveProperty('LIVEKIT_API_SECRET');
  });

  it('LiveKit Cloud uses the pair the operator entered', () => {
    const env = buildEnvConfig(
      choices({
        livekitProvider: 'livekit-cloud',
        LIVEKIT_URL: 'wss://example.livekit.cloud',
        LIVEKIT_API_KEY: 'APIcloudkey',
        LIVEKIT_API_SECRET: 'cloud-secret-value',
      }),
    );
    expect(env.LIVEKIT_API_KEY).toBe('APIcloudkey');
    expect(env.LIVEKIT_API_SECRET).toBe('cloud-secret-value');
  });
});
