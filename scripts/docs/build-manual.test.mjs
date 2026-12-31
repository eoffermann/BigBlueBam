// Run: node --test scripts/docs/build-manual.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('LF and CRLF help files produce identical manual manifests', (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'build-manual-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/docs/build-manual.mjs');
  fs.mkdirSync(join(root, 'scripts/docs'), { recursive: true });
  fs.copyFileSync(join(import.meta.dirname, 'build-manual.mjs'), script);

  const apps = fs.readdirSync(join(import.meta.dirname, '../../docs/apps'), { withFileTypes: true });
  function build(eol) {
    for (const app of apps.filter((entry) => entry.isDirectory())) {
      const dir = join(root, 'docs/apps', app.name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, 'help.md'), ['# Title', '', 'Body', ''].join(eol));
      fs.writeFileSync(join(dir, 'help-index.json'), '{}');
    }
    execFileSync(process.execPath, [script]);
    return fs.readFileSync(join(root, 'site/src/content/manual.generated.json'), 'utf8');
  }

  const lf = build('\n');
  assert.equal(JSON.parse(lf)[0].markdown, '# Title\n\nBody\n');
  assert.equal(build('\r\n'), lf);
});
