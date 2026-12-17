import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('release notes combine only this version’s highlights and relevant changes since the VS Code tag', t => {
  const root = mkdtempSync(join(tmpdir(), 'polytoken-notes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'vscode');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  const commit = (file, subject) => {
    writeFileSync(join(root, file), subject);
    git('add', file);
    git('commit', '-qm', subject);
  };
  git('init', '-q');
  commit('vscode/source', 'fix: old change');
  git('tag', 'vscode-v0.1.9');
  commit('vscode/source', 'feat(vscode): add search');
  git('tag', 'vscode-v0.1.10');
  commit('vscode/source', 'fix(vscode): preserve drafts');
  git('tag', 'vscode-v0.1.11-rc.1');
  git('tag', 'other-v4.0.0');
  commit('unrelated', 'fix: unrelated change');
  commit('vscode/source', 'test(vscode): fixture only');
  mkdirSync(join(root, 'crates'));
  commit('crates/shared', 'refactor(core)!: change protocol');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '0.1.11', repository: 'https://example.org/repo' }));
  const script = fileURLToPath(new URL('../release-notes.mjs', import.meta.url));
  const preview = changelog => {
    writeFileSync(join(cwd, 'CHANGELOG.md'), changelog);
    return execFileSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  };
  const older = '## 0.1.10\n\nOld notes';
  const generated = preview(older);
  assert.match(generated, /Preserve drafts/);
  assert.match(generated, /Breaking:.*Change protocol/);
  assert.match(generated, /compare\/vscode-v0\.1\.10\.\.\.vscode-v0\.1\.11/);
  assert.doesNotMatch(generated, /<details>|Old notes|old change|add search|unrelated change|fixture only/i);
  git('tag', 'vscode-v0.1.11');
  commit('vscode/source', 'feat: next cycle');
  const highlights = 'A **freeform** introduction.\n\n### Migration\n\nRun `example`.';
  const curated = preview(`## 0.1.11\n\n${highlights}\n\n${older}`);
  assert.ok(curated.includes(highlights));
  assert.match(curated, /<details>[^]*Preserve drafts[^]*<\/details>/);
  assert.doesNotMatch(curated, /Old notes|next cycle/i);
});
