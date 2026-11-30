// The Bin worker's SQL form of Bin's own serving rule (#497).
//
// bin-transcode and bin-model-process only touch an asset whose bytes Bin would serve. That set
// of scan statuses is BIN_SERVE_READABLE_STATUSES in @bigbluebam/shared, derived from
// BIN_SERVE_READ_POLICY, so the sweep filter and the per-row check in bin-api can never disagree.
// The admin override is deliberately not part of this filter: the derivative jobs only process
// bytes whose verdict is readable on its own.

import { BIN_SERVE_READABLE_STATUSES } from '@bigbluebam/shared';
import { type SQL, sql } from 'drizzle-orm';

/**
 * `scan_status IN (<the readable statuses>)` as bound parameters, for a query on bin_assets.
 * Each status is its own parameter (never one array parameter, which `ANY` rejects untyped).
 */
export function binServeReadableScanFilter(): SQL {
  const list = sql.join(
    BIN_SERVE_READABLE_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  );
  return sql`scan_status IN (${list})`;
}
