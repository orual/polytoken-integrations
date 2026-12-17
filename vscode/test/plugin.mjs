import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('plugin installer requires the signed publisher or explicit unsigned checksum and only replaces on request', async t => {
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
  if (args.length === 1 && ['unsigned', 'privileged'].includes(process.env.MODE)) {
    console.log('manifest: name=comment version=0.1.0');
    console.log('sections: capabilities=' + (process.env.MODE === 'unsigned' ? 0 : 1) + ' tools=1 config_schema=true lifecycle=false vfs=0');
    console.log('PASS: package is structurally valid and unsigned (offline preflight only)');
    process.exit(0);
  }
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
  const checksum = createHash('sha256').update('fixture bytes').digest('hex');
  await assert.rejects(run('unsigned', '--unsigned-sha256', '0'.repeat(64)), /checksum mismatch/);
  await assert.rejects(run('privileged', '--unsigned-sha256', checksum), /zero host capabilities/);
  await assert.rejects(run('other', '--unsigned-sha256', checksum));
  // A release build must not accept a substitute even with its matching checksum.
  const pinned = join(root, 'install.cjs');
  await copyFile(installer, pinned);
  await writeFile(join(root, 'publisher.json'), JSON.stringify({ plugin_name: 'comment', unsignedSha256: '0'.repeat(64) }));
  await assert.rejects(promisify(execFile)(process.execPath,
    [pinned, '0.1.2', '--unsigned-sha256', checksum, project, source],
    { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RESULT: installed, MODE: 'unsigned' } }),
  /Expected the unsigned comment plugin checksum/);
  await assert.rejects(readFile(installed), { code: 'ENOENT' });
  await run('unsigned', '--unsigned-sha256', checksum);
  assert.deepEqual(JSON.parse(await readFile(installed)).args, ['--project', project]);
  await run('main');
  const result = JSON.parse(await readFile(installed));
  assert.deepEqual(result.args, ['--project', project]);
  assert.equal(result.bytes, 'fixture bytes');
  assert.notEqual(result.file, source);
  await assert.rejects(readFile(result.file), { code: 'ENOENT' });
  await run('main', '--replace');
  assert.deepEqual(JSON.parse(await readFile(installed)).args, ['--project', project, '--force']);
});
