/**
 * The disable record on a users row (disabled_at, disabled_by) says who
 * turned the account off and when. assertNotDisabledBySuperuser reads
 * disabled_by to decide whether an org admin may turn the account back on,
 * so the record must describe the disable that is actually in force.
 *
 * Rule: turning off an account that is already off keeps its existing
 * record, unless the caller is a SuperUser (a SuperUser's disable replaces
 * the record, which places a SuperUser lock on the account). Every path that
 * turns an account off on behalf of a caller builds its SET values here.
 */
import { sql } from 'drizzle-orm';
import { users } from '../db/schema/users.js';

export function disableAccountValues(opts: { callerUserId: string; callerIsSuperuser: boolean }) {
  const now = new Date();
  if (opts.callerIsSuperuser) {
    return {
      is_active: false,
      disabled_at: now,
      disabled_by: opts.callerUserId,
      updated_at: now,
    };
  }
  // SET expressions see the row as it was before the UPDATE, so
  // users.is_active here is the pre-update value.
  return {
    is_active: false,
    disabled_at: sql`CASE WHEN ${users.is_active} THEN now() ELSE COALESCE(${users.disabled_at}, now()) END`,
    disabled_by: sql`CASE WHEN ${users.is_active} THEN ${opts.callerUserId}::uuid ELSE COALESCE(${users.disabled_by}, ${opts.callerUserId}::uuid) END`,
    updated_at: now,
  };
}
