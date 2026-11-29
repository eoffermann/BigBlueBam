import postgres from 'postgres';
import { findOrgFkOrphans } from '../../../../scripts/lib/org-fk-orphans.mjs';
import { dbTestsRefusal } from '../../../../vitest.db-policy.mjs';
import { installFaultTriggers, removeFaultTriggers } from './fault-injection.js';

// Runs once for the db project, before any DB-backed test file starts and after the last one ends
// (#320): the only DDL the suites need is done here, while nothing else is writing.
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  const url = process.env.DATABASE_URL;
  if (!url) return undefined;
  // Never DDL a database that is not disposable (#466); the workspace already ran no file.
  if (dbTestsRefusal()) return undefined;
  const started = Date.now();
  console.log('[bastion-api db globalSetup] installing the test fault-injection triggers...');
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await installFaultTriggers(sql);
  } finally {
    await sql.end();
  }
  console.log(`[bastion-api db globalSetup] fault-injection triggers installed (${Date.now() - started} ms)`);
  return async () => {
    const down = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await removeFaultTriggers(down);
      // #466: after every Bastion DB suite has cleaned up, no row anywhere may point at a missing
      // organization (wipeOrg once left 211 behind by deleting orgs with the cascades disabled).
      console.log('[bastion-api db globalSetup] checking no row references a missing organization...');
      const orphans = await findOrgFkOrphans(down);
      if (orphans.length > 0) {
        throw new Error(
          `rows reference a missing organization after the Bastion DB suites: ${orphans
            .map((o) => `${o.table}.${o.column} x${o.count}`)
            .join(', ')}`,
        );
      }
    } finally {
      await down.end();
    }
  };
}
