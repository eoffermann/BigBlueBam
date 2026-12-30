import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { systemSettings } from '../db/schema/system-settings.js';

/**
 * The first-run setup token (BOOTSTRAP_TOKEN) works once. After it has
 * created the first SuperUser, its SHA-256 digest is recorded here and
 * POST /auth/bootstrap refuses that token from then on, even if every
 * SuperUser is later removed. An operator who needs website setup again
 * configures a new BOOTSTRAP_TOKEN (or uses `cli create-admin`).
 */
export const SETUP_TOKEN_SPENT_KEY = 'bootstrap.setup_token_spent';

function digest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** True when this configured token has already created a SuperUser. */
export async function isSetupTokenSpent(configured: string): Promise<boolean> {
  const [row] = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, SETUP_TOKEN_SPENT_KEY))
    .limit(1);
  const value = row?.value as { token_sha256?: unknown } | undefined;
  return typeof value?.token_sha256 === 'string' && value.token_sha256 === digest(configured);
}

/** Record that this configured token has created the first SuperUser. */
export async function markSetupTokenSpent(configured: string, userId: string): Promise<void> {
  const value = { token_sha256: digest(configured), spent_at: new Date().toISOString() };
  await db
    .insert(systemSettings)
    .values({ key: SETUP_TOKEN_SPENT_KEY, value, updated_by: userId })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value, updated_by: userId, updated_at: new Date() },
    });
}
