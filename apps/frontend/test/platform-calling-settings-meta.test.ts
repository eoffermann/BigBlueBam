import { describe, it, expect } from 'vitest';
import { CALLING_SETTING_META } from '@/pages/superuser/platform-calling-settings';

// The SuperUser calling settings page describes each key the way the api
// validates it (apps/api/src/routes/system-settings.routes.ts). The voice
// agent URL is a platform-internal service address (internalServiceUrlSchema),
// so the hint must not tell the operator it has to be public.

describe('calling settings hints', () => {
  it('describes the voice agent URL as an internal service address', () => {
    const meta = CALLING_SETTING_META['calling.voice_agent_url'];
    expect(meta.description).not.toMatch(/publicly reachable/i);
    expect(meta.description).toContain('http://voice-agent:4003');
    expect(meta.placeholder).toBe('http://voice-agent:4003');
  });
});
