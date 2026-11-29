import { z } from 'zod';
import { ORG_ROLES } from '../constants/index.js';
import { uuidSchema } from './common.js';
import { staleWriteFields } from './stale-write.js';

/**
 * PATCH /org body (org admins). The single definition: the api route parses
 * with it and every client types its body from it (#455).
 *
 * Every field's `.describe()` is a string literal on purpose:
 * scripts/extract-mcp-tool-schemas.mjs reads this file as text to build the
 * Bolt parameter picker for the MCP tools whose input spreads `.shape`.
 */
export const updateOrgSchema = z.object({
  name: z.string().max(255).optional().describe('New display name.'),
  logo_url: z.string().url().nullable().optional().describe('Logo URL, or null to remove it.'),
  /**
   * A JSON Merge Patch (RFC 7396, deep), never a whole-object replacement
   * (#444). Keys not sent are kept, nested objects merge key by key, arrays
   * and scalars replace, and an explicit null removes a key. Sending the full
   * object back still works, but a partial patch avoids the lost-update race
   * #444 fixed.
   */
  settings: z
    .record(z.unknown())
    .optional()
    .describe(
      'Deep JSON merge patch (RFC 7396) for organizations.settings: only the keys sent change. Keys you omit (smtp, permissions, other app settings) are kept, nested objects merge key by key, arrays and scalars replace, and an explicit null removes that key.',
    ),
  /** The suite stale-write guard (staleWriteFields in ./stale-write.ts). */
  expected_updated_at: staleWriteFields.expected_updated_at.describe(
    'Optional stale-write guard: the org updated_at you last read. If the org changed since, the update is rejected with 409 STALE_WRITE.',
  ),
});

/**
 * PATCH /v1/platform/orgs/:id body (SuperUser): the org-admin body plus the
 * billing plan, and a non-empty name because renaming regenerates the slug.
 * The api route, the frontend SuperUser client and the platform_update_org
 * MCP tool all use this (#455).
 */
export const platformUpdateOrgSchema = updateOrgSchema.extend({
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .optional()
    .describe('New display name. The slug is regenerated from this.'),
  plan: z.string().trim().max(50).optional().describe('Billing plan identifier.'),
});

export const inviteMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(ORG_ROLES),
  project_ids: z.array(uuidSchema).optional(),
});

export const updateMemberRoleSchema = z.object({
  role: z.enum(ORG_ROLES),
});
