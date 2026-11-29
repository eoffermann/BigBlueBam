import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
// #427 (after #423): "may these readers see these cited records" is one fact in bastion-api, and
// it has one batched implementation: readersMayMany in apps/bastion-api/src/lib/asker.ts (and,
// for checks shaped differently, the shared preflightManyWith it is built on), which dedupes,
// bounds the fan-out and caps the whole read with one aggregate deadline, failing closed.
//
// #423 moved two readers onto it and the same fact stayed hand-encoded in six more places (two
// helpers both named visibleRefs, a per-project loop, the questionnaire item and library reads,
// the approve path, and the policy article checks), each asking can_access one at a time or in
// hand-rolled batches with no aggregate deadline, so a hung api could stall the read for as long
// as it liked. This guard fails if bastion-api source:
//   - calls canAccess / readersMay / citationVisible inside a loop body or an array-method
//     callback (one call per ref is the pattern readersMayMany replaces), or
//   - defines a local visibleRefs helper again.
// One-off single-ref checks outside any loop (a write-time check of one citation) are fine.
//
// #441 (the #293 rule): it also fails if a can_access helper is called lexically inside an
// orgTx(...) / .begin(...) / transaction(...) callback, or inside a function that takes a `tx`
// parameter. #446 closed the injected-dependency gap: d.bin(tx) once returned an object carrying
// canAccess, so resolving a Bin asset asked can_access inside the transaction without the word
// appearing at the call site. The guard now also fails on any reference to canAccess (not just a
// call) inside a transaction range, which is how such a dependency gets built (binLookups(tx,
// canAccess) returning `{ ..., canAccess }`), and on the Bin gate helpers by name. What a lexical
// scan still cannot see: a callback defined elsewhere and passed to orgTx by name, or a
// dependency object built outside any transaction and then called inside one. And it cannot express #438's rule, "a write path must not persist a degraded
// verdict": that is about where a value flows (readersMayMany's predicate reaching an INSERT or
// UPDATE without its .degraded checked), which needs data-flow analysis, not a token scan. That
// rule is held by the tests in apps/bastion-api/test/b55-degraded-citations.test.ts.
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SRC = join(ROOT, 'apps', 'bastion-api', 'src');

const CHECK_CALL = /(?<![\w$])(canAccess|readersMay|citationVisible)\s*\(/g;
const LOCAL_VISIBLE_REFS =
  /\b(?:function\s*\*?\s*visibleRefs\b|(?:const|let|var)\s+visibleRefs\s*=)/;
const ARRAY_CALLBACKS = [
  'map',
  'flatMap',
  'forEach',
  'filter',
  'some',
  'every',
  'reduce',
  'find',
  'findIndex',
];

/**
 * The source with comments and string/template text blanked to spaces (same length, newlines
 * kept), so braces, parens and names inside them are not mistaken for code. Template `${...}`
 * expressions stay code. Regex literals are blanked when `/` starts an expression.
 */
function codeOnly(src) {
  const out = src.split('');
  const blank = (i) => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  const stack = []; // open template literals: brace depth at which each `${` opened
  let depth = 0;
  let i = 0;
  let prev = ''; // last significant code char
  const n = src.length;
  const inTemplateText = () => {
    // Consume template text from i until the closing backtick or a `${`.
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        blank(i);
        if (i + 1 < n) blank(i + 1);
        i += 2;
        continue;
      }
      if (c === '`') {
        i += 1;
        prev = '`';
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        stack.push(depth);
        depth += 1;
        i += 2;
        prev = '{';
        return;
      }
      blank(i);
      i += 1;
    }
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blank(i++);
      continue;
    }
    if (c === '/' && d === '*') {
      blank(i++);
      blank(i++);
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) blank(i++);
      if (i < n) {
        blank(i++);
        blank(i++);
      }
      continue;
    }
    if (c === "'" || c === '"') {
      i += 1;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blank(i++);
        blank(i++);
      }
      i += 1;
      prev = c;
      continue;
    }
    if (c === '`') {
      i += 1;
      inTemplateText();
      continue;
    }
    if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      // A regex literal.
      i += 1;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        const r = src[i];
        if (r === '\\') {
          blank(i++);
          blank(i++);
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        blank(i++);
      }
      i += 1;
      prev = ')';
      continue;
    }
    if (c === '{') depth += 1;
    if (c === '}') {
      depth -= 1;
      if (stack.length > 0 && stack[stack.length - 1] === depth) {
        stack.pop();
        i += 1;
        inTemplateText();
        continue;
      }
    }
    if (!/\s/.test(c)) prev = c;
    i += 1;
  }
  return out.join('');
}

const OPEN = { '(': ')', '[': ']', '{': '}' };

/** Index just past the bracket matching the one at `at` (in blanked code). */
function matchClose(code, at) {
  let depth = 0;
  for (let i = at; i < code.length; i += 1) {
    const c = code[i];
    if (c in OPEN) depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return code.length;
}

/** The end of a single statement body starting at `at`: the `;` at depth 0, or where the enclosing block closes. */
function statementEnd(code, at) {
  let depth = 0;
  for (let i = at; i < code.length; i += 1) {
    const c = code[i];
    if (c in OPEN) depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth -= 1;
    } else if (c === ';' && depth === 0) return i + 1;
  }
  return code.length;
}

/** [start, end) ranges of every loop body and array-method callback argument list. */
function loopRanges(code) {
  const ranges = [];
  const loopHead = /(?<![\w$.])(for|while)\s*(?:await\s*)?\(/g;
  for (let m = loopHead.exec(code); m; m = loopHead.exec(code)) {
    const paren = code.indexOf('(', m.index + m[1].length);
    let body = matchClose(code, paren);
    while (/\s/.test(code[body] ?? '')) body += 1;
    // `do { ... } while (x);` : the trailing while has no body of its own.
    if (m[1] === 'while' && code[body] === ';') continue;
    ranges.push([body, code[body] === '{' ? matchClose(code, body) : statementEnd(code, body)]);
  }
  const doHead = /(?<![\w$.])do\s*\{/g;
  for (let m = doHead.exec(code); m; m = doHead.exec(code)) {
    const brace = code.indexOf('{', m.index);
    ranges.push([brace, matchClose(code, brace)]);
  }
  const cb = new RegExp(`\\.(${ARRAY_CALLBACKS.join('|')})\\s*\\(`, 'g');
  for (let m = cb.exec(code); m; m = cb.exec(code)) {
    const paren = code.indexOf('(', m.index + 1);
    ranges.push([paren, matchClose(code, paren)]);
  }
  return ranges;
}

const lineOf = (code, index) => code.slice(0, index).split('\n').length;

// #441 (the #293 rule): no can_access wait while a transaction is open. Every helper that asks
// can_access, directly or through the batched helpers built on it.
const VISIBILITY_CALL =
  /(?<![\w$])(canAccess|readersMay|readersMayMany|citationVisible|citationsVisible|nameVisibility|populationVisibility|cannotOpen|entriesOpenTo|visibleRefKeys|citableKeys|citableKeysChecked|preflightManyWith|preflightAccess|confirmBinAssetVisible|resolveBinAssetForEvidence)\s*\(/g;

// #446: the call the lexical scan could not see went through an injected dependency, d.bin(tx),
// whose transaction-bound object carried canAccess. A can_access function handed INTO a
// transaction (passed as an argument, put on an object, returned from a function that takes tx)
// is the same wait one indirection later, so any reference to it there is refused too.
const CAPABILITY_REF = /(?<![\w$])canAccess(?![\w$])(?!\s*\()/g;

/** Where the body of the function whose parameter list closes at `afterParams` starts (its `{`), or -1 for an expression body. */
function bodyStart(code, afterParams) {
  let angle = 0;
  for (let i = afterParams; i < code.length; i += 1) {
    const c = code[i];
    if (c === '=' && code[i + 1] === '>') {
      if (angle === 0) {
        let j = i + 2;
        while (/\s/.test(code[j] ?? '')) j += 1;
        return code[j] === '{' ? j : -1;
      }
      i += 1;
      continue;
    }
    if (c === '<') angle += 1;
    else if (c === '>') angle -= 1;
    else if (c === '{' && angle === 0) return i;
    else if (c === ';' && angle === 0) return -1;
  }
  return -1;
}

/**
 * [start, end) ranges where a transaction is open, lexically: every orgTx(...) / .begin(...) /
 * transaction(...) argument list, and the body of every function that takes a `tx` parameter
 * (it can only be called with a transaction open).
 */
function txRanges(code) {
  const ranges = [];
  const opener = /(?<![\w$])(?:orgTx|transaction)\s*\(|\.begin\s*\(/g;
  for (let m = opener.exec(code); m; m = opener.exec(code)) {
    const paren = code.indexOf('(', m.index);
    ranges.push([paren, matchClose(code, paren)]);
  }
  const fn = /(?<![\w$.])function\s*\*?\s*[\w$]*\s*(?:<[^>(]*>)?\s*\(/g;
  for (let m = fn.exec(code); m; m = fn.exec(code)) {
    const paren = m.index + m[0].length - 1;
    const close = matchClose(code, paren);
    if (!/(?<![\w$])tx\s*[:,)?]/.test(code.slice(paren, close))) continue;
    const body = bodyStart(code, close);
    if (body >= 0) ranges.push([body, matchClose(code, body)]);
  }
  return ranges;
}

/** Every can_access call lexically inside an open transaction, as `line: what` (#441). */
function txViolations(src) {
  const code = codeOnly(src);
  const ranges = txRanges(code);
  const out = [];
  const flaggedArgs = []; // argument lists of calls already reported, so canAccess passed to one is not reported twice
  VISIBILITY_CALL.lastIndex = 0;
  for (let m = VISIBILITY_CALL.exec(code); m; m = VISIBILITY_CALL.exec(code)) {
    const before = code.slice(Math.max(0, m.index - 20), m.index);
    if (/\bfunction\s*$/.test(before)) continue;
    if (ranges.some(([s, e]) => m.index >= s && m.index < e)) {
      const paren = m.index + m[0].length - 1;
      flaggedArgs.push([paren, matchClose(code, paren)]);
      out.push(
        `${lineOf(code, m.index)}: ${m[1]}() runs while a transaction is open; read in the transaction, commit, then ask can_access (#293, #441)`,
      );
    }
  }
  CAPABILITY_REF.lastIndex = 0;
  for (let m = CAPABILITY_REF.exec(code); m; m = CAPABILITY_REF.exec(code)) {
    if (flaggedArgs.some(([s, e]) => m.index > s && m.index < e)) continue;
    if (ranges.some(([s, e]) => m.index >= s && m.index < e)) {
      out.push(
        `${lineOf(code, m.index)}: canAccess is handed into an open transaction; keep it out of transaction-bound deps and call it after commit (#446)`,
      );
    }
  }
  return out;
}

/** Every violation in one file's source, as `line: what`. */
function violations(src) {
  const code = codeOnly(src);
  const out = [];
  const ranges = loopRanges(code);
  CHECK_CALL.lastIndex = 0;
  for (let m = CHECK_CALL.exec(code); m; m = CHECK_CALL.exec(code)) {
    // A declaration (`function readersMay(`, an interface member `canAccess(asker: string, ...)`)
    // is not a call.
    const before = code.slice(Math.max(0, m.index - 20), m.index);
    if (/\bfunction\s*$/.test(before)) continue;
    if (ranges.some(([s, e]) => m.index >= s && m.index < e)) {
      out.push(
        `${lineOf(code, m.index)}: ${m[1]}() is called once per item in a loop; resolve them all in one readersMayMany / preflightManyWith pass`,
      );
    }
  }
  const def = LOCAL_VISIBLE_REFS.exec(code);
  if (def)
    out.push(
      `${lineOf(code, def.index)}: a local visibleRefs helper; use readersMayMany from lib/asker.ts`,
    );
  return out;
}

function tsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (/\.tsx?$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

test('the guard catches the shapes #427 removed (positive controls)', () => {
  const decisionsVisibleRefs = `
export async function visibleRefs(canAccess, viewer, refs) {
  const verdicts = new Map();
  const out = [];
  for (const r of refs) {
    let ok = verdicts.get(r.id);
    if (ok === undefined) {
      ok = await citationVisible(canAccess, viewer, r);
    }
  }
  return out;
}`;
  assert.equal(
    violations(decisionsVisibleRefs).length,
    2,
    'the loop call and the local visibleRefs',
  );

  const populationLoop = `
for (const pid of projects) {
  let ok = projectVerdict.get(pid);
  if (ok === undefined) ok = await readersMay(canAccess, viewer, 'bam.project', pid);
}`;
  assert.equal(violations(populationLoop).length, 1);

  const braceless =
    'for (const r of refs) if (await citationVisible(d.canAccess, viewer, r)) cited.push(r);';
  assert.equal(violations(braceless).length, 1);

  const handRolledBatch = `
for (let i = 0; i < ids.length; i += 8) {
  const ok = await Promise.all(batch.map((e) => canAccess(userId, 'beacon.entry', e).catch(() => false)));
}`;
  assert.equal(
    violations(handRolledBatch).length,
    1,
    'a Promise.all batch in a loop is still per-id with no deadline',
  );

  const closure = `
const visibleTo = async (ref) => { return await d.canAccess(viewer.id, ref.entity_type, ref.entity_id); };
for (const ref of refs) { const ok = await d.canAccess(asker, ref.entity_type, ref.entity_id); }`;
  assert.equal(violations(closure).length, 1, 'only the call inside the loop');

  const arrowVisibleRefs = 'const visibleRefs = async (refs) => refs;';
  assert.equal(violations(arrowVisibleRefs).length, 1);
});

test('the guard leaves the batched shapes and text that only mentions the names alone (negative controls)', () => {
  const batched = `
// for (const r of refs) await canAccess(viewer.id, r.entity_type, r.entity_id);
const label = \`for (x of y) { canAccess(a) } \${refs.map((r) => r.entity_id).join(', ')}\`;
const re = /for \\(x\\) canAccess\\(/;
const may = await readersMayMany(d.canAccess, viewer, refs, { log });
for (const [type, ids] of byType) {
  let ok = await preflightManyWith(canAccess, viewer.id, type, [...ids], batch);
}
const kept = refs.filter(may).map((r) => ({ ...r, label: names.get(r.entity_id) }));
if (!(await citationVisible(d.canAccess, viewer, one))) throw new Error('no');
export async function readersMay(canAccess, viewer, type, id) {
  return canAccess(viewer.id, type, id);
}
do { n += 1; } while (n < 3);`;
  assert.deepEqual(violations(batched), []);
});

test('bastion-api resolves cited-record visibility in batches, never one call per ref in a loop (#427)', () => {
  const files = tsFiles(SRC);
  assert.ok(
    files.length > 50,
    `expected the bastion-api source tree at ${SRC}, found ${files.length} files`,
  );
  const found = [];
  let loops = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    loops += loopRanges(codeOnly(src)).length;
    for (const v of violations(src)) found.push(`${relative(ROOT, f)}:${v}`);
  }
  // The scanner must actually be seeing loops, or an empty result proves nothing.
  assert.ok(
    loops > 100,
    `the scanner found only ${loops} loops in bastion-api; it is not parsing the source`,
  );
  assert.deepEqual(
    found,
    [],
    `per-ref can_access in a loop or a local visibleRefs (use readersMayMany in lib/asker.ts):\n${found.join('\n')}`,
  );
});

test('the transaction guard catches a can_access wait inside an open transaction (positive controls, #441)', () => {
  const approveShape = `
await orgTx(d.engine.sql, viewer.org_id, async (tx) => {
  const row = await loadQ(tx, viewer.org_id, id, true);
  const approverMay = await readersMayMany(d.canAccess, { id: viewer.id }, allCited, { log });
});`;
  assert.equal(txViolations(approveShape).length, 1);

  const evidenceShape = `
return orgTx(deps.sql, viewer.org_id, async (tx) => {
  const visible = detail ? await visibleRefKeys(canAccess, viewer, allRefs, batch) : new Set();
  const names = await populationVisibility(tx, canAccess, viewer, names, batch);
});`;
  assert.equal(txViolations(evidenceShape).length, 2);

  const txHelper = `
async function shapeItems(d: Deps, viewer: Viewer, tx: Tx, rows: Row[]): Promise<Array<{ a: string }>> {
  const visibleTo = await citationsVisible(d, viewer, null, rows);
  return rows;
}`;
  assert.equal(
    txViolations(txHelper).length,
    1,
    'a helper that takes tx runs with a transaction open',
  );

  const begin =
    'await sql.begin(async (t) => { if (!(await d.canAccess(u, "bam.project", p))) throw new Error(); });';
  assert.equal(txViolations(begin).length, 1);
});

test('the transaction guard catches the Bin gate asking can_access inside a transaction (positive controls, #446)', () => {
  const oldCreate = `
const resolved = await orgTx(d.engine.sql, viewer.org_id, (tx) => resolveBinAssetForEvidence(d.bin(tx), viewer.id, viewer.org_id, assetId));`;
  assert.equal(txViolations(oldCreate).length, 1);

  const oldFactory = `
export function binLookups(tx: Tx, canAccess: BinAccessDeps['canAccess']): BinAccessDeps {
  return {
    async loadAsset(assetId) {
      return (await tx\`SELECT id FROM bin_assets WHERE id = \${assetId}\`)[0] ?? null;
    },
    canAccess,
  };
}`;
  assert.equal(txViolations(oldFactory).length, 1, 'a tx-bound dependency carrying canAccess');

  const handedIn = `
await orgTx(sql, org, async (tx) => gate(lookups(tx), d.canAccess, assetId));`;
  assert.equal(txViolations(handedIn).length, 1, 'can_access handed into the transaction');

  const confirmInside = `
await orgTx(sql, org, async (tx) => {
  const read = await readBinAssetForEvidence(d.bin(tx), org, assetId);
  await confirmBinAssetVisible(d.canAccess, viewer.id, assetId);
});`;
  // One report: the canAccess handed to the flagged call is not counted again.
  assert.equal(txViolations(confirmInside).length, 1);
});

test('the transaction guard leaves the Bin three-step shape alone (negative controls, #446)', () => {
  const threeStep = `
const read = await orgTx(sql, org, (tx) => readBinAssetForEvidence(d.bin(tx), org, assetId));
await confirmBinAssetVisible(d.canAccess, viewer.id, assetId);
await orgTx(sql, org, async (tx) => {
  await assertBinAssetUnchanged(d.bin(tx), org, read);
  await tx\`INSERT INTO t (asset) VALUES (\${read.asset.id})\`;
});
export function binLookups(tx: Tx): BinLookups {
  return { async loadAsset(id) { return (await tx\`SELECT id FROM bin_assets WHERE id = \${id}\`)[0] ?? null; } };
}`;
  assert.deepEqual(txViolations(threeStep), []);
});

test('the transaction guard leaves the three-phase shape alone (negative controls, #441)', () => {
  const threePhase = `
const cited = await orgTx(d.engine.sql, viewer.org_id, async (tx) => readCitations(tx, id));
const may = await readersMayMany(d.canAccess, { id: viewer.id }, cited, { log });
await orgTx(d.engine.sql, viewer.org_id, async (tx) => {
  const kept = cited.filter(may);
  await tx\`UPDATE t SET cited = \${kept}\`;
});
async function readCitations(tx: Tx, id: string): Promise<Ref[]> {
  return tx\`SELECT cited_refs FROM items WHERE id = \${id}\`;
}
async function shape(d: Deps, viewer: Viewer, rows: Row[]) {
  return readersMayMany(d.canAccess, viewer, rows.flatMap((r) => r.refs), {});
}
// orgTx(sql, org, async (tx) => readersMayMany(canAccess, v, refs))
const note = 'orgTx(sql, org, async (tx) => canAccess(a, b, c))';`;
  assert.deepEqual(txViolations(threePhase), []);
});

test('bastion-api never waits on can_access while a transaction is open (#441)', () => {
  const files = tsFiles(SRC);
  const found = [];
  let txs = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    txs += txRanges(codeOnly(src)).length;
    for (const v of txViolations(src)) found.push(`${relative(ROOT, f)}:${v}`);
  }
  assert.ok(
    txs > 100,
    `the scanner found only ${txs} transactions in bastion-api; it is not parsing the source`,
  );
  assert.deepEqual(
    found,
    [],
    `can_access while a transaction is open (read, commit, then check; see fixes.service.ts):\n${found.join('\n')}`,
  );
});
