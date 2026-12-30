#!/usr/bin/env node
/**
 * bolt-skipped-execution-scrub.test.mjs
 *
 * Skipped Bolt executions no longer store the triggering event's payload or
 * the values their conditions read from it. Rows written before that change
 * still did, so a migration removes them from existing skipped rows. This
 * test checks that such a migration exists and covers every place a skipped
 * row kept event content: trigger_event, condition_log `actual`, and
 * evaluation_trace condition `actual`. It also checks the statement only
 * touches skipped rows and leaves rows already carrying the marker alone.
 *
 * It reads the SQL text; it does not run it against Postgres.
 *
 * Run via:  node --test scripts/bolt-skipped-execution-scrub.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(__dirname, '..', 'infra', 'postgres', 'migrations');

/** SQL without `--` comments, whitespace collapsed, lower-cased. */
function normalize(sqlText) {
  return sqlText
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function findScrubStatement() {
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    const body = normalize(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    for (const stmt of body.split(';')) {
      if (stmt.includes('update bolt_executions') && stmt.includes("status = 'skipped'")) {
        return { file, stmt };
      }
    }
  }
  return null;
}

test('a migration removes event content from existing skipped executions', () => {
  const found = findScrubStatement();
  assert.ok(found, 'no migration updates skipped bolt_executions rows');
  const { stmt } = found;

  // trigger_event becomes the marker ingest now writes for skipped runs.
  assert.match(stmt, /trigger_event = case/);
  assert.match(stmt, /'_payload_omitted', true/);
  for (const key of ['_event_id', '_source', '_event_type']) {
    assert.ok(stmt.includes(`'${key}', trigger_event -> '${key}'`), `keeps ${key}`);
  }

  // Condition values read from the event are cleared in both logs.
  assert.match(stmt, /condition_log = case/);
  assert.ok(stmt.includes(`'{"actual": null, "actual_omitted": true}'::jsonb`));
  assert.match(stmt, /evaluation_trace = case/);
  assert.ok(stmt.includes(`'{"actual": null}'::jsonb`));

  // Only skipped rows, and not those already scrubbed.
  assert.match(stmt, /where status = 'skipped'/);
  assert.ok(stmt.includes("trigger_event ? '_payload_omitted'"), 'skips rows already carrying the marker');
});
