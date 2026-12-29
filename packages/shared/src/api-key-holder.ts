/**
 * The user an API key authenticates as, for every service that accepts
 * bbam_ API keys (the Bam api and each product api).
 *
 * A key minted for the user by someone else (api_keys.minted_by set to a
 * different user, for example an org admin through
 * POST /org/members/:id/api-keys) carries no SuperUser powers, even when its
 * user is a SuperUser now: whoever minted it holds the token, and minting
 * one never granted platform authority. Keys a user minted for themselves
 * (minted_by NULL or equal to the user) are unchanged.
 */
export function apiKeyHolder<U extends { id: string; is_superuser: boolean }>(
  user: U,
  apiKey: { minted_by?: string | null },
): U {
  if (apiKey.minted_by && apiKey.minted_by !== user.id) {
    return { ...user, is_superuser: false };
  }
  return user;
}
