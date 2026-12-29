#!/usr/bin/env node
/**
 * Regression test for scripts/check-sql-params.mjs: builds a tiny
 * TypeScript project in a temp dir and asserts the scanner reports exactly
 * the Date interpolations (direct, via a function result, nullable) and not
 * the safe forms (ISO strings, numbers, non-sql templates).
 * Run: node scripts/check-sql-params.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanProject } from './check-sql-params.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-date-check-'));
try {
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true }, include: ['src'] }),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'q.ts'),
    [
      'declare function sql(s: TemplateStringsArray, ...v: unknown[]): unknown;',
      'declare function other(s: TemplateStringsArray, ...v: unknown[]): unknown;',
      'const now = new Date();',
      'const maybe: Date | null = Math.random() > 0.5 ? now : null;',
      'function next(): Date { return now; }',
      'export const bad1 = sql`UPDATE t SET a = ${now}`;', // line 6
      'export const bad2 = sql`SELECT ${next()} AS v`;', // line 7
      'export const bad3 = sql`SELECT ${maybe}`;', // line 8
      'export const ok1 = sql`UPDATE t SET a = ${now.toISOString()}::timestamptz`;',
      'export const ok2 = sql`SELECT ${now.getTime()}`;',
      'export const ok3 = other`SELECT ${now}`;',
      "const ids: string[] = ['a'];",
      'declare function param(v: unknown): unknown;',
      'export const bad4 = sql`x = ANY(${ids}::uuid[])`;', // line 14
      'export const bad5 = sql`x <> ALL(${ids})`;', // line 15
      'export const bad6 = sql`SELECT ${ids}::text[]`;', // line 16
      'export const ok4 = sql`x IN ${ids}`;',
      'export const ok5 = sql`x = ANY(${param(ids)}::uuid[])`;',
      '',
    ].join('\n'),
  );
  const { files, findings } = scanProject(path.join(dir, 'tsconfig.json'), dir);
  assert.equal(files, 1);
  assert.deepEqual(
    findings.map((f) => [f.line, f.kind, f.expr]),
    [
      [6, 'date', 'now'],
      [7, 'date', 'next()'],
      [8, 'date', 'maybe'],
      [14, 'array', 'ids'],
      [15, 'array', 'ids'],
      [16, 'array', 'ids'],
    ],
  );
  console.log('check-sql-params.test: OK (3 Date + 3 array-context findings, 5 safe forms ignored)');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
