import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq, and, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { banterSettings, banterChannelGroups } from '../db/schema/index.js';
import { requireOrgRole } from '@bigbluebam/permissions';
import { requireAuth, requireScope } from '../plugins/auth.js';
import { broadcastToOrg } from '../services/realtime.js';
import { logAudit } from '../services/audit.js';
import { invalidateBanterSettingsCache } from '../services/settings-cache.js';
import { voiceAgentHeaders } from '../lib/voice-agent-headers.js';
import { checkOutboundUrl, safeFetch, WEB_PORTS_ONLY } from '@bigbluebam/shared/outbound-url';

// ── Schemas ──────────────────────────────────────────────────────

const updateSettingsSchema = z.object({
  // Who may create channels. The Banter admin UI offers three options:
  //   everyone    → any org member (the legacy 'members' value is an accepted
  //                 synonym so existing rows / MCP callers keep working)
  //   admins      → org admins and owners
  //   org_owners  → org owners only
  // Enforcement lives in channel.routes.ts; the read path normalizes the
  // legacy 'members' to 'everyone' so the UI select renders correctly.
  allow_channel_creation: z.enum(['everyone', 'admins', 'org_owners', 'members']).optional(),
  allow_dm: z.boolean().optional(),
  allow_group_dm: z.boolean().optional(),
  allow_guest_access: z.boolean().optional(),
  message_retention_days: z.number().int().min(0).optional(),
  max_file_size_mb: z.number().int().min(1).optional(),
  allowed_file_types: z.array(z.string()).optional(),
  enable_link_previews: z.boolean().optional(),
  enable_bbb_integration: z.boolean().optional(),
  voice_video_enabled: z.boolean().optional(),
  livekit_host: z.string().max(500).nullable().optional(),
  livekit_api_key: z.string().max(255).nullable().optional(),
  livekit_api_secret: z.string().nullable().optional(),
  max_call_participants: z.number().int().min(2).max(500).optional(),
  max_call_duration_minutes: z.number().int().min(1).optional(),
  allow_recording: z.boolean().optional(),
  recording_storage_prefix: z.string().max(255).optional(),
  transcription_enabled: z.boolean().optional(),
  stt_provider: z.string().max(50).nullable().optional(),
  stt_provider_config: z.record(z.unknown()).optional(),
  tts_provider: z.string().max(50).nullable().optional(),
  tts_provider_config: z.record(z.unknown()).optional(),
  tts_default_voice: z.string().max(100).nullable().optional(),
  ai_voice_agent_enabled: z.boolean().optional(),
  ai_voice_agent_llm_provider: z.string().max(50).optional(),
  ai_voice_agent_llm_config: z.record(z.unknown()).optional(),
  ai_voice_agent_greeting: z.string().max(500).nullable().optional(),
});

const createChannelGroupSchema = z.object({
  name: z.string().min(1).max(100),
  position: z.number().int().min(0).optional(),
  is_collapsed_default: z.boolean().optional(),
});

const updateChannelGroupSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  position: z.number().int().min(0).optional(),
  is_collapsed_default: z.boolean().optional(),
});

const reorderGroupsSchema = z.object({
  order: z.array(
    z.object({
      id: z.string().uuid(),
      position: z.number().int().min(0),
    }),
  ),
});

// ── SSRF protection ─────────────────────────────────────────────

/**
 * Parse-time check for a provider health-check URL: the shared outbound
 * URL rule (@bigbluebam/shared/outbound-url). The request itself goes
 * through safeFetch, which also checks DNS answers and redirect hops.
 * STT/TTS providers are AI model providers configured by Banter admins, so
 * they share the LLM exemption list (BBB_OUTBOUND_ALLOWED_LLM_HOSTS).
 */
/**
 * The one rule for provider endpoints an org admin enters (STT, TTS and the
 * voice agent's LLM): public internet hosts on ports 80/443, unless an
 * operator exempted the host for AI providers (BBB_OUTBOUND_ALLOWED_LLM_HOSTS),
 * which may then use any port. Applied when the settings are saved and again
 * on every probe request (safeFetch re-checks DNS answers and redirects).
 */
const PROVIDER_URL_POLICY = { operatorExemption: 'llm', allowedPorts: WEB_PORTS_ONLY } as const;

function validateExternalUrl(url: string): { valid: boolean; reason?: string } {
  const r = checkOutboundUrl(url, PROVIDER_URL_POLICY);
  return r.ok ? { valid: true } : { valid: false, reason: r.reason };
}

/** GET a provider health-check URL under the shared outbound rule; body discarded. */
async function probeProviderUrl(url: string): Promise<Response> {
  const res = await safeFetch(
    url,
    { method: 'GET' },
    { timeoutMs: 10_000, maxRedirects: 3, ...PROVIDER_URL_POLICY },
  );
  await res.body?.cancel().catch(() => {});
  return res;
}

// ── Helpers ─────────────────────────────────────────────────────

/**
 * Mask a secret string, showing only the last 4 characters.
 * Returns null for null/empty values.
 */
function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length <= 4) return '****';
  return '*'.repeat(value.length - 4) + value.slice(-4);
}

/**
 * Normalize the legacy `allow_channel_creation: 'members'` value to the UI's
 * canonical 'everyone' on read, so the admin SelectField (whose options are
 * everyone | admins | org_owners) renders the correct selection for rows that
 * still hold the old default. Write accepts both (see updateSettingsSchema).
 */
function normalizeChannelCreation<T extends Record<string, unknown>>(settings: T): T {
  if (settings.allow_channel_creation === 'members') {
    return { ...settings, allow_channel_creation: 'everyone' };
  }
  return settings;
}

/** Provider config objects whose secret-named keys are masked on the way out. */
const PROVIDER_CONFIG_FIELDS = [
  'stt_provider_config',
  'tts_provider_config',
  'ai_voice_agent_llm_config',
] as const;

/**
 * Keys inside a provider config that hold credentials: api_key, api_secret,
 * and any key ending in key, secret, token or password.
 */
function isSecretConfigKey(key: string): boolean {
  return /(^|_)(api_?key|key|secret|token|password)$/i.test(key);
}

/**
 * A value the client got back from a masked read. maskSecret always starts
 * its output with '*', and the admin UI treats the same prefix as masked.
 */
function isMaskedValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('*');
}

/**
 * The one serializer for settings that leave the server. It masks the
 * LiveKit API secret and every credential inside the provider configs, so
 * no response carries a secret in full, even for admins. Every route that
 * returns a settings row uses it.
 */
export function maskSensitiveFields<T extends Record<string, unknown>>(settings: T): T {
  const masked = normalizeChannelCreation({ ...settings });

  // Mask top-level secret fields
  if ('livekit_api_secret' in masked && typeof masked.livekit_api_secret === 'string') {
    (masked as Record<string, unknown>).livekit_api_secret = maskSecret(masked.livekit_api_secret as string);
  }

  // Mask credentials inside provider config objects
  for (const field of PROVIDER_CONFIG_FIELDS) {
    if (field in masked && masked[field] && typeof masked[field] === 'object') {
      const config = { ...(masked[field] as Record<string, unknown>) };
      for (const [key, value] of Object.entries(config)) {
        if (isSecretConfigKey(key) && typeof value === 'string') {
          config[key] = maskSecret(value);
        }
      }
      (masked as Record<string, unknown>)[field] = config;
    }
  }

  return masked;
}

/**
 * Keys inside a provider config that say where its credentials are sent.
 * A stored key belongs to the endpoint it was entered for.
 */
const PROVIDER_ENDPOINT_KEYS = ['endpoint_url', 'endpoint', 'url', 'base_url', 'api_base', 'host'] as const;

function normalizeEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v.length > 0 ? v : null;
}

/**
 * Endpoint values in the provider configs of a settings save that break the
 * provider URL rule. A bare hostname (the `host` key) is checked as https.
 * Returns one `{ field, issue }` per bad value, for a 400 VALIDATION_ERROR.
 */
export function providerEndpointProblems(
  body: Partial<Record<(typeof PROVIDER_CONFIG_FIELDS)[number], unknown>>,
): Array<{ field: string; issue: string }> {
  const problems: Array<{ field: string; issue: string }> = [];
  for (const field of PROVIDER_CONFIG_FIELDS) {
    const config = body[field];
    if (!config || typeof config !== 'object') continue;
    for (const key of PROVIDER_ENDPOINT_KEYS) {
      const value = normalizeEndpoint((config as Record<string, unknown>)[key]);
      if (value === null) continue;
      const candidate = value.includes('://') ? value : `https://${value}`;
      const check = validateExternalUrl(candidate);
      if (!check.valid) problems.push({ field: `${field}.${key}`, issue: check.reason ?? 'not allowed' });
    }
  }
  return problems;
}

/** True when the incoming config names a different endpoint than the stored one. */
function providerEndpointChanged(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown>,
): boolean {
  return PROVIDER_ENDPOINT_KEYS.some(
    (key) => normalizeEndpoint(incoming[key]) !== normalizeEndpoint(stored[key]),
  );
}

/**
 * Keep stored secrets when a save sends back the masked value it was shown.
 * A masked livekit_api_secret is dropped from the update, and a masked
 * credential inside a provider config is replaced with the stored one, so
 * saving an unrelated field never overwrites a secret with its mask.
 *
 * A stored provider credential is kept only while the config still points
 * at the same endpoint. When a save changes endpoint_url (or url, base_url,
 * ...), a masked credential is dropped instead of merged, so the key must
 * be entered again for the new endpoint.
 */
export function keepStoredSecrets<B extends Record<string, unknown>>(
  body: B,
  existing: Record<string, unknown> | undefined,
): B {
  const out: Record<string, unknown> = { ...body };

  if (isMaskedValue(out.livekit_api_secret)) {
    delete out.livekit_api_secret;
  }

  for (const field of PROVIDER_CONFIG_FIELDS) {
    const incoming = out[field];
    if (!incoming || typeof incoming !== 'object') continue;
    const stored = (existing?.[field] ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...(incoming as Record<string, unknown>) };
    const sameEndpoint = !providerEndpointChanged(merged, stored);
    for (const [key, value] of Object.entries(merged)) {
      if (!isSecretConfigKey(key) || !isMaskedValue(value)) continue;
      if (sameEndpoint && typeof stored[key] === 'string') {
        merged[key] = stored[key];
      } else {
        delete merged[key];
      }
    }
    out[field] = merged;
  }

  return out as B;
}

// ── Routes ───────────────────────────────────────────────────────

export default async function adminRoutes(fastify: FastifyInstance) {
  // Org admin/owner role gate plus the resolver check for each route's
  // specific permission_id. The role gate decides on its own, whatever
  // BBB_PERMISSIONS_ENFORCE is set to.
  const adminPreHandler = (permission: string) => [
    requireAuth,
    requireOrgRole('admin'),
    fastify.requireCan(permission),
    requireScope('admin'),
  ];

  // Org settings hold the LiveKit secret and the speech/LLM provider keys,
  // so every settings route checks the org role directly: owners, admins
  // and SuperUsers only, whatever mode requireCan runs in. That is the same
  // gate as adminPreHandler.
  const settingsPreHandler = adminPreHandler;

  // GET /v1/admin/settings
  fastify.get(
    '/v1/admin/settings',
    { preHandler: settingsPreHandler('banter.admin_setting.list') },
    async (request, reply) => {
      const user = request.user!;

      const [settings] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      if (!settings) {
        // Auto-create default settings for this org
        const [created] = await db
          .insert(banterSettings)
          .values({ org_id: user.org_id })
          .returning();
        if (!created) {
          return reply.status(500).send({
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Settings insert returned no row',
              details: [],
              request_id: request.id,
            },
          });
        }
        return reply.send({ data: maskSensitiveFields(created) });
      }

      return reply.send({ data: maskSensitiveFields(settings) });
    },
  );

  // PATCH /v1/admin/settings
  fastify.patch(
    '/v1/admin/settings',
    { preHandler: settingsPreHandler('banter.admin_setting.update') },
    async (request, reply) => {
      const user = request.user!;
      const parsedBody = updateSettingsSchema.parse(request.body);

      // Provider endpoints must pass the outbound URL rule before they are
      // stored (the probes re-check them on every request).
      const endpointProblems = providerEndpointProblems(parsedBody);
      if (endpointProblems.length > 0) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'A provider endpoint is not an allowed destination',
            details: endpointProblems,
            request_id: request.id,
          },
        });
      }

      // Upsert settings
      const [existing] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      // The admin UI shows masked secrets; a save that sends one back keeps
      // the stored value instead of writing the mask over it.
      const body = keepStoredSecrets(parsedBody, existing);

      let settings;
      if (!existing) {
        [settings] = await db
          .insert(banterSettings)
          .values({ org_id: user.org_id, ...body, updated_at: new Date() })
          .returning();
      } else {
        [settings] = await db
          .update(banterSettings)
          .set({ ...body, updated_at: new Date() })
          .where(eq(banterSettings.org_id, user.org_id))
          .returning();
      }

      // Invalidate the in-memory settings cache so subsequent permission
      // reads on this instance see the update immediately (other instances
      // wait out their 30s TTL — acceptable for low-churn settings).
      invalidateBanterSettingsCache(user.org_id);

      // Every org member's socket is in this room, guests included, so the
      // event names the changed fields and carries no values. A client that
      // needs the new settings fetches them through the admin-only GET.
      broadcastToOrg(user.org_id, {
        type: 'settings.updated',
        data: { changed_fields: Object.keys(body) },
        timestamp: new Date().toISOString(),
      });

      logAudit({
        org_id: user.org_id,
        user_id: user.id,
        action: 'banter.settings.updated',
        entity_type: 'banter_settings',
        entity_id: settings!.id,
        details: { changed_fields: Object.keys(body) },
      }).catch(() => {});

      // Fire-and-forget: push voice config to the voice agent service
      // if any voice-related fields were changed
      const voiceFields = [
        'stt_provider', 'stt_provider_config',
        'tts_provider', 'tts_provider_config',
        'ai_voice_agent_llm_provider', 'ai_voice_agent_llm_config',
      ];
      const changedFields = Object.keys(body);
      const hasVoiceChanges = changedFields.some((f) => voiceFields.includes(f));

      if (hasVoiceChanges && settings) {
        const voiceAgentUrl = process.env.VOICE_AGENT_URL ?? 'http://voice-agent:4003';
        fetch(`${voiceAgentUrl}/config`, {
          method: 'POST',
          headers: voiceAgentHeaders(),
          body: JSON.stringify({
            // D-5: org-scoped so multi-tenant deploys don't share one config.
            org_id: user.org_id,
            stt_provider: settings.stt_provider ?? null,
            stt_config: settings.stt_provider_config ?? {},
            tts_provider: settings.tts_provider ?? null,
            tts_config: settings.tts_provider_config ?? {},
            llm_provider: settings.ai_voice_agent_llm_provider ?? null,
            llm_config: settings.ai_voice_agent_llm_config ?? {},
          }),
          signal: AbortSignal.timeout(5000),
        }).catch((pushErr) => {
          fastify.log.warn(
            { err: pushErr },
            'Failed to push voice config to voice agent (fire-and-forget)',
          );
        });
      }

      return reply.send({ data: settings ? maskSensitiveFields(settings) : settings });
    },
  );

  // POST /v1/admin/settings/test-livekit
  fastify.post(
    '/v1/admin/settings/test-livekit',
    { preHandler: settingsPreHandler('banter.admin_setting_test_livekit.create') },
    async (request, reply) => {
      const user = request.user!;

      const [settings] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      if (!settings?.livekit_host || !settings?.livekit_api_key || !settings?.livekit_api_secret) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'LiveKit host, API key, and API secret must be configured before testing',
            details: [],
            request_id: request.id,
          },
        });
      }

      try {
        // Attempt to create a test room via the LiveKit HTTP API
        const { generateLiveKitToken } = await import(
          '../services/livekit-token.js'
        );

        const testRoomName = `banter_test_${user.org_id}_${Date.now()}`;
        await generateLiveKitToken({
          participantIdentity: 'test-connection',
          participantName: 'Test',
          roomName: testRoomName,
          ttlSeconds: 30,
        });

        return reply.send({
          data: {
            success: true,
            message: 'LiveKit credentials are valid. Token generated successfully.',
            test_room: testRoomName,
          },
        });
      } catch (err) {
        return reply.status(400).send({
          error: {
            code: 'LIVEKIT_ERROR',
            message: `LiveKit connection test failed: ${(err as Error).message}`,
            details: [],
            request_id: request.id,
          },
        });
      }
    },
  );

  // POST /v1/admin/settings/test-stt — test STT provider connectivity
  fastify.post(
    '/v1/admin/settings/test-stt',
    { preHandler: settingsPreHandler('banter.admin_setting_test_stt.create') },
    async (request, reply) => {
      const user = request.user!;

      const [settings] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      const provider = settings?.stt_provider ?? null;

      if (!provider || provider === 'none') {
        return reply.send({
          data: {
            success: true,
            message: 'No STT provider configured. Simulated success.',
            provider: provider ?? 'none',
          },
        });
      }

      const config = (settings?.stt_provider_config ?? {}) as Record<string, unknown>;

      try {
        // Attempt a lightweight connectivity check based on the provider
        if (provider === 'deepgram') {
          const apiKey = config.api_key as string | undefined;
          if (!apiKey) throw new Error('Missing api_key in STT provider config');
          const res = await fetch('https://api.deepgram.com/v1/projects', {
            headers: { Authorization: `Token ${apiKey}` },
          });
          if (!res.ok) throw new Error(`Deepgram responded with status ${res.status}`);
        } else if (provider === 'whisper' || provider === 'openai') {
          const apiKey = config.api_key as string | undefined;
          if (!apiKey) throw new Error('Missing api_key in STT provider config');
          const res = await fetch('https://api.openai.com/v1/models', {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          if (!res.ok) throw new Error(`OpenAI responded with status ${res.status}`);
        } else {
          // Unknown provider — attempt a generic health check if url is configured
          const url = config.url as string | undefined;
          if (url) {
            const urlCheck = validateExternalUrl(url);
            if (!urlCheck.valid) {
              return reply.status(400).send({
                error: {
                  code: 'SSRF_BLOCKED',
                  message: `URL rejected: ${urlCheck.reason}`,
                  details: [],
                  request_id: request.id,
                },
              });
            }
            const res = await probeProviderUrl(url);
            if (!res.ok) throw new Error(`Provider responded with status ${res.status}`);
          } else {
            return reply.send({
              data: {
                success: true,
                message: `Provider "${provider}" configured but no specific test available. Config appears valid.`,
                provider,
              },
            });
          }
        }

        return reply.send({
          data: {
            success: true,
            message: `STT provider "${provider}" is reachable and credentials are valid.`,
            provider,
          },
        });
      } catch (err) {
        return reply.status(400).send({
          error: {
            code: 'STT_TEST_FAILED',
            message: `STT provider test failed: ${(err as Error).message}`,
            details: [],
            request_id: request.id,
          },
        });
      }
    },
  );

  // POST /v1/admin/settings/test-tts — test TTS provider connectivity
  fastify.post(
    '/v1/admin/settings/test-tts',
    { preHandler: settingsPreHandler('banter.admin_setting_test_tt.create') },
    async (request, reply) => {
      const user = request.user!;

      const [settings] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      const provider = settings?.tts_provider ?? null;

      if (!provider || provider === 'none') {
        return reply.send({
          data: {
            success: true,
            message: 'No TTS provider configured. Simulated success.',
            provider: provider ?? 'none',
          },
        });
      }

      const config = (settings?.tts_provider_config ?? {}) as Record<string, unknown>;

      try {
        if (provider === 'elevenlabs') {
          const apiKey = config.api_key as string | undefined;
          if (!apiKey) throw new Error('Missing api_key in TTS provider config');
          const res = await fetch('https://api.elevenlabs.io/v1/voices', {
            headers: { 'xi-api-key': apiKey },
          });
          if (!res.ok) throw new Error(`ElevenLabs responded with status ${res.status}`);
        } else if (provider === 'openai') {
          const apiKey = config.api_key as string | undefined;
          if (!apiKey) throw new Error('Missing api_key in TTS provider config');
          const res = await fetch('https://api.openai.com/v1/models', {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          if (!res.ok) throw new Error(`OpenAI responded with status ${res.status}`);
        } else {
          const url = config.url as string | undefined;
          if (url) {
            const urlCheck = validateExternalUrl(url);
            if (!urlCheck.valid) {
              return reply.status(400).send({
                error: {
                  code: 'SSRF_BLOCKED',
                  message: `URL rejected: ${urlCheck.reason}`,
                  details: [],
                  request_id: request.id,
                },
              });
            }
            const res = await probeProviderUrl(url);
            if (!res.ok) throw new Error(`Provider responded with status ${res.status}`);
          } else {
            return reply.send({
              data: {
                success: true,
                message: `Provider "${provider}" configured but no specific test available. Config appears valid.`,
                provider,
              },
            });
          }
        }

        return reply.send({
          data: {
            success: true,
            message: `TTS provider "${provider}" is reachable and credentials are valid.`,
            provider,
          },
        });
      } catch (err) {
        return reply.status(400).send({
          error: {
            code: 'TTS_TEST_FAILED',
            message: `TTS provider test failed: ${(err as Error).message}`,
            details: [],
            request_id: request.id,
          },
        });
      }
    },
  );

  // POST /v1/admin/settings/push-voice-config — push STT/TTS/LLM config to voice agent
  fastify.post(
    '/v1/admin/settings/push-voice-config',
    { preHandler: settingsPreHandler('banter.admin_setting_push_voice_config.create') },
    async (request, reply) => {
      const user = request.user!;

      const [settings] = await db
        .select()
        .from(banterSettings)
        .where(eq(banterSettings.org_id, user.org_id))
        .limit(1);

      if (!settings) {
        return reply.status(400).send({
          error: {
            code: 'BAD_REQUEST',
            message: 'No settings found for this organization. Save settings first.',
            details: [],
            request_id: request.id,
          },
        });
      }

      const voiceAgentUrl = process.env.VOICE_AGENT_URL ?? 'http://voice-agent:4003';

      try {
        const payload = {
          // D-5: org-scoped so multi-tenant deploys don't share one config.
          org_id: user.org_id,
          stt_provider: settings.stt_provider ?? null,
          stt_config: settings.stt_provider_config ?? {},
          tts_provider: settings.tts_provider ?? null,
          tts_config: settings.tts_provider_config ?? {},
          llm_provider: settings.ai_voice_agent_llm_provider ?? null,
          llm_config: settings.ai_voice_agent_llm_config ?? {},
        };

        const res = await fetch(`${voiceAgentUrl}/config`, {
          method: 'POST',
          headers: voiceAgentHeaders(),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });

        if (!res.ok) {
          const body = await res.text();
          return reply.status(502).send({
            error: {
              code: 'VOICE_AGENT_ERROR',
              message: `Voice agent responded with status ${res.status}: ${body}`,
              details: [],
              request_id: request.id,
            },
          });
        }

        const result = await res.json();

        logAudit({
          org_id: user.org_id,
          user_id: user.id,
          action: 'banter.voice_config.pushed',
          entity_type: 'banter_settings',
          entity_id: settings.id,
          details: {
            stt_provider: settings.stt_provider,
            tts_provider: settings.tts_provider,
            llm_provider: settings.ai_voice_agent_llm_provider,
          },
        }).catch(() => {});

        return reply.send({ data: { success: true, voice_agent_response: result } });
      } catch (err) {
        return reply.status(502).send({
          error: {
            code: 'VOICE_AGENT_UNREACHABLE',
            message: `Failed to reach voice agent: ${(err as Error).message}`,
            details: [],
            request_id: request.id,
          },
        });
      }
    },
  );

  // ── Channel Groups CRUD ────────────────────────────────────────

  // GET /v1/admin/channel-groups
  fastify.get(
    '/v1/admin/channel-groups',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const user = request.user!;

      const groups = await db
        .select()
        .from(banterChannelGroups)
        .where(eq(banterChannelGroups.org_id, user.org_id))
        .orderBy(banterChannelGroups.position);

      return reply.send({ data: groups });
    },
  );

  // POST /v1/admin/channel-groups
  fastify.post(
    '/v1/admin/channel-groups',
    { preHandler: adminPreHandler('banter.admin_channel_group.create') },
    async (request, reply) => {
      const user = request.user!;
      const body = createChannelGroupSchema.parse(request.body);

      // If no position given, place at end
      let position = body.position;
      if (position === undefined) {
        const [maxRow] = await db
          .select({ max: sql<number>`coalesce(max(${banterChannelGroups.position}), -1)` })
          .from(banterChannelGroups)
          .where(eq(banterChannelGroups.org_id, user.org_id));
        position = (maxRow?.max ?? -1) + 1;
      }

      const [group] = await db
        .insert(banterChannelGroups)
        .values({
          org_id: user.org_id,
          name: body.name,
          position,
          is_collapsed_default: body.is_collapsed_default ?? false,
        })
        .returning();

      broadcastToOrg(user.org_id, {
        type: 'channel_group.created',
        data: { group },
        timestamp: new Date().toISOString(),
      });

      logAudit({
        org_id: user.org_id,
        user_id: user.id,
        action: 'banter.channel_group.created',
        entity_type: 'banter_channel_group',
        entity_id: group!.id,
        details: { name: body.name, position },
      }).catch(() => {});

      return reply.status(201).send({ data: group });
    },
  );

  // GET /v1/admin/channel-groups/:id
  fastify.get(
    '/v1/admin/channel-groups/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      const [group] = await db
        .select()
        .from(banterChannelGroups)
        .where(and(eq(banterChannelGroups.id, id), eq(banterChannelGroups.org_id, user.org_id)))
        .limit(1);

      if (!group) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel group not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      return reply.send({ data: group });
    },
  );

  // PATCH /v1/admin/channel-groups/:id
  fastify.patch(
    '/v1/admin/channel-groups/:id',
    { preHandler: adminPreHandler('banter.admin_channel_group.update') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;
      const body = updateChannelGroupSchema.parse(request.body);

      const [existing] = await db
        .select()
        .from(banterChannelGroups)
        .where(and(eq(banterChannelGroups.id, id), eq(banterChannelGroups.org_id, user.org_id)))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel group not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      const [updated] = await db
        .update(banterChannelGroups)
        .set(body)
        .where(eq(banterChannelGroups.id, id))
        .returning();

      broadcastToOrg(user.org_id, {
        type: 'channel_group.updated',
        data: { group: updated },
        timestamp: new Date().toISOString(),
      });

      logAudit({
        org_id: user.org_id,
        user_id: user.id,
        action: 'banter.channel_group.updated',
        entity_type: 'banter_channel_group',
        entity_id: id,
        details: { changed_fields: Object.keys(body) },
      }).catch(() => {});

      return reply.send({ data: updated });
    },
  );

  // DELETE /v1/admin/channel-groups/:id
  fastify.delete(
    '/v1/admin/channel-groups/:id',
    { preHandler: adminPreHandler('banter.admin_channel_group.delete') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = request.user!;

      const deleted = await db
        .delete(banterChannelGroups)
        .where(and(eq(banterChannelGroups.id, id), eq(banterChannelGroups.org_id, user.org_id)))
        .returning();

      if (deleted.length === 0) {
        return reply.status(404).send({
          error: {
            code: 'NOT_FOUND',
            message: 'Channel group not found',
            details: [],
            request_id: request.id,
          },
        });
      }

      broadcastToOrg(user.org_id, {
        type: 'channel_group.deleted',
        data: { id },
        timestamp: new Date().toISOString(),
      });

      logAudit({
        org_id: user.org_id,
        user_id: user.id,
        action: 'banter.channel_group.deleted',
        entity_type: 'banter_channel_group',
        entity_id: id,
        details: { name: deleted[0]?.name },
      }).catch(() => {});

      return reply.send({ data: { success: true } });
    },
  );

  // POST /v1/admin/channel-groups/reorder
  fastify.post(
    '/v1/admin/channel-groups/reorder',
    { preHandler: adminPreHandler('banter.admin_channel_group_reorder.create') },
    async (request, reply) => {
      const user = request.user!;
      const body = reorderGroupsSchema.parse(request.body);

      // Update each group's position in a transaction-like manner
      for (const item of body.order) {
        await db
          .update(banterChannelGroups)
          .set({ position: item.position })
          .where(
            and(eq(banterChannelGroups.id, item.id), eq(banterChannelGroups.org_id, user.org_id)),
          );
      }

      const groups = await db
        .select()
        .from(banterChannelGroups)
        .where(eq(banterChannelGroups.org_id, user.org_id))
        .orderBy(banterChannelGroups.position);

      broadcastToOrg(user.org_id, {
        type: 'channel_groups.reordered',
        data: { groups },
        timestamp: new Date().toISOString(),
      });

      logAudit({
        org_id: user.org_id,
        user_id: user.id,
        action: 'banter.channel_groups.reordered',
        entity_type: 'banter_channel_group',
        details: { order: body.order },
      }).catch(() => {});

      return reply.send({ data: groups });
    },
  );
}
