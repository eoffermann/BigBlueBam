// ---------------------------------------------------------------------------
// Who may name another user as the asker
//
// Routes that build an answer from what an asker can see (expertise, for
// one) take an optional asker_user_id. docs/reference/agent-conventions.md
// section 3: an agent or service account acting for a human names that
// human, so the answer is limited to what the human can see.
//
// A human caller has no one to act for: their answer is always their own
// view. Letting a human name another user would hand them that user's view
// (an owner's, say). So only these callers may name someone else:
//   - agents and service accounts (users.kind 'agent' or 'service');
//   - SuperUsers, who can already read every org.
// The named user must still be a member of the caller's active org; each
// route checks that separately.
//
// can_access (POST /v1/visibility/can_access) does not use this rule: it
// answers only allowed/denied, and humans use it to ask why a bot did not
// surface something for a colleague.
// ---------------------------------------------------------------------------

import type { AuthUser } from '../plugins/auth.js';

export function mayNameAnotherAsker(
  caller: Pick<AuthUser, 'kind' | 'is_superuser'>,
): boolean {
  return caller.is_superuser === true || caller.kind === 'agent' || caller.kind === 'service';
}
