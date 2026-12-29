#!/usr/bin/env node
/**
 * check-sql-params: find JS Date values interpolated into drizzle
 * sql`...` templates.
 *
 * Why: with the postgres-js driver, a Date bound as a parameter of a raw
 * sql`` template (db.execute, or a sql fragment inside the query builder
 * that drizzle cannot map to a column) reaches postgres.js untyped, and its
 * text serializer throws ERR_INVALID_ARG_TYPE ("Received an instance of
 * Date"), even with an explicit ::timestamptz cast. Callers that swallow
 * the error silently lose the write. Pass `.toISOString()` with a
 * ::timestamptz cast, or use the query builder's column-typed
 * .set()/.where(eq(col, date)) instead.
 *
 * Uses the TypeScript checker, so it sees the type of every interpolated
 * expression (variables, fields, function results), not just names. Needs
 * the workspace packages built (their types come from dist/).
 *
 * Usage: node scripts/check-sql-params.mjs [--json]
 * Exits 1 when any Date interpolation is found, 2 when packages are unbuilt.
 * Regression test: scripts/check-sql-params.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');

const t0 = Date.now();
const log = (m) => process.stderr.write(`[check-sql-params ${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}\n`);

function projects() {
  const out = [];
  for (const base of ['apps', 'packages']) {
    const dir = path.join(root, base);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const tsconfig = path.join(dir, name, 'tsconfig.json');
      if (fs.existsSync(tsconfig) && fs.existsSync(path.join(dir, name, 'src'))) out.push(tsconfig);
    }
  }
  return out;
}

function isDateType(type) {
  if (type.isUnion()) return type.types.some((t) => isDateType(t));
  const sym = type.getSymbol() ?? type.aliasSymbol;
  return !!sym && sym.getName() === 'Date';
}

function isArrayType(checker, type) {
  if (type.isUnion()) return type.types.some((t) => isArrayType(checker, t));
  return checker.isArrayType(type) || checker.isTupleType(type);
}

// A raw array in drizzle's sql`` expands to a parenthesized parameter list
// ($1, $2), which is right for `IN ${arr}` but wrong where Postgres expects
// ONE array value: ANY(...) / ALL(...) or an explicit ::type[] cast.
function inArrayContext(before, after) {
  return /\b(ANY|ALL)\s*\(\s*$/i.test(before) || /^\s*::\s*[a-z_][\w ]*\[\]/i.test(after);
}

function isSqlTag(tag) {
  // sql`...` (also sql<T>`...`, whose tag is still the identifier), and
  // aliases such as drizzleSql.
  return ts.isIdentifier(tag) && /^(sql|.*Sql)$/.test(tag.text);
}

/**
 * Scan one TypeScript project's src/ (tests excluded). Returns findings with
 * file paths relative to `relTo`.
 */
export function scanProject(tsconfig, relTo = root) {
  const cfg = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  if (!cfg) return { files: 0, findings: [] };
  const norm = (f) => f.replace(/\\/g, '/');
  const srcFiles = cfg.fileNames.filter((f) => {
    const n = norm(f);
    return n.includes('/src/') && !/\.test\.tsx?$/.test(n) && !n.includes('/__tests__/');
  });
  if (srcFiles.length === 0) return { files: 0, findings: [] };
  const wanted = new Set(srcFiles.map(norm));
  const program = ts.createProgram(srcFiles, { ...cfg.options, noEmit: true });
  const checker = program.getTypeChecker();
  const findings = [];
  for (const sf of program.getSourceFiles()) {
    if (!wanted.has(norm(sf.fileName))) continue;
    const visit = (node) => {
      if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag) && ts.isTemplateExpression(node.template)) {
        const spans = node.template.templateSpans;
        spans.forEach((span, i) => {
          const before = i === 0 ? node.template.head.text : spans[i - 1].literal.text;
          const after = span.literal.text;
          const type = checker.getTypeAtLocation(span.expression);
          let kind = null;
          if (isDateType(type)) kind = 'date';
          else if (isArrayType(checker, type) && inArrayContext(before, after)) kind = 'array';
          if (kind) {
            const { line } = sf.getLineAndCharacterOfPosition(span.expression.getStart(sf));
            findings.push({
              kind,
              file: norm(path.relative(relTo, sf.fileName)),
              line: line + 1,
              expr: span.expression.getText(sf),
              tag: node.tag.getText(sf),
            });
          }
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { files: srcFiles.length, findings };
}

function unbuiltPackages() {
  const out = [];
  for (const name of fs.readdirSync(path.join(root, 'packages'))) {
    const pkgPath = path.join(root, 'packages', name, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const types = pkg.types ?? pkg.exports?.['.']?.types;
    if (types?.startsWith('./dist/') && !fs.existsSync(path.join(root, 'packages', name, types))) out.push(name);
  }
  return out;
}

function main() {
  // An unbuilt package types as `any`, hiding Dates: refuse a false "clean".
  const unbuilt = unbuiltPackages();
  if (unbuilt.length > 0) {
    log(`packages not built (${unbuilt.join(', ')}); run pnpm -r --filter './packages/*' --if-present run build first`);
    process.exit(2);
  }
  const list = projects();
  log(`scanning ${list.length} projects (a TypeScript program per project; about two minutes)`);
  const findings = [];
  for (const tsconfig of list) {
    const r = scanProject(tsconfig);
    if (r.files === 0) continue;
    findings.push(...r.findings);
    log(`${path.relative(root, path.dirname(tsconfig))}: ${r.files} files, ${r.findings.length} finding(s)`);
  }
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
  } else {
    for (const f of findings) process.stdout.write(`${f.file}:${f.line}  [${f.kind}] \${${f.expr}}\n`);
    const dates = findings.filter((f) => f.kind === 'date').length;
    process.stdout.write(
      `${findings.length} unsafe sql\`\` parameter(s): ${dates} Date, ${findings.length - dates} array in ANY()/::type[] context\n`,
    );
  }
  process.exit(findings.length > 0 ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
