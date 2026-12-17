import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('plugin installer checks the signed publisher and only replaces on request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'comment-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installer = fileURLToPath(new URL('../../plugins/comment/install.cjs', import.meta.url));
  const source = join(root, 'download.pt-plugin');
  const project = join(root, 'project with spaces');
  const installed = join(root, 'result');
  await writeFile(source, 'fixture bytes');
  await writeFile(join(root, 'polytoken'), `#!/usr/bin/env node
const fs = require('node:fs');
const [command, action, ...args] = process.argv.slice(2);
if (command !== 'plugin-dev') process.exit(1);
if (action === 'verify') {
  if (args[0] !== '--require-signature') process.exit(2);
  if (process.env.MODE === 'unsigned') process.exit(3);
  console.log('manifest: name=comment version=0.1.0');
  console.log('PASS: signature verified (digest abc) signer=https://github.com/orual/polytoken-integrations/.github/workflows/vsix.yml@refs/heads/' + process.env.MODE + ' issuer=https://token.actions.githubusercontent.com/');
} else if (action === 'install') {
  const file = args.pop();
  fs.writeFileSync(process.env.RESULT, JSON.stringify({ args, file, bytes: fs.readFileSync(file, 'utf8') }));
} else process.exit(4);
`, { mode: 0o755 });
  const run = (mode, ...options) => promisify(execFile)(process.execPath,
    [installer, '0.1.2', ...options, project, source],
    { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RESULT: installed, MODE: mode } });
  await assert.rejects(run('unsigned'));
  await assert.rejects(run('other'));
  await assert.rejects(readFile(installed), { code: 'ENOENT' });
  await run('main');
  const result = JSON.parse(await readFile(installed));
  assert.deepEqual(result.args, ['--project', project]);
  assert.equal(result.bytes, 'fixture bytes');
  assert.notEqual(result.file, source);
  await assert.rejects(readFile(result.file), { code: 'ENOENT' });
  await run('main', '--replace');
  assert.deepEqual(JSON.parse(await readFile(installed)).args, ['--project', project, '--force']);
});
