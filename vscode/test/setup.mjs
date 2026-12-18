import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { releaseFiles, installCli } from '../dist/installCli.js';

const require = createRequire(import.meta.url);
const native = require('../native/polytoken.node');
const binary = '#!/bin/sh\nprintf "[]"\n';

function downloads(t, bytes = binary, version = '1.2.3') {
  const artifact = releaseFiles(process.platform, process.arch).binary;
  const sha = createHash('sha256').update(binary).digest('hex');
  const urls = new Map([
    ['channels.json', JSON.stringify({ product: 'polytoken', schema: 1, channels: { latest: '1.2.3', stable: '1.2.2' } })],
    [`${version}/SHA256SUMS.${process.platform === 'darwin' ? 'macos' : 'linux'}`, `${sha}  ${artifact}\n`],
    [`${version}/${artifact}`, bytes],
  ]);
  return t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url);
    assert.equal(path.origin, 'https://dl.polytoken.dev');
    const data = urls.get(path.pathname.slice(1));
    assert.ok(data, url);
    return new Response(data);
  });
}

test('CLI downloads use upstream platform names', () => {
  assert.deepEqual(releaseFiles('linux', 'x64'), { binary: 'linux-amd64/polytoken', checksums: 'SHA256SUMS.linux' });
  assert.equal(releaseFiles('linux', 'arm64').binary, 'linux-arm64/polytoken');
  assert.deepEqual(releaseFiles('darwin', 'arm64'), { binary: 'macos-arm64/polytoken', checksums: 'SHA256SUMS.macos' });
  assert.throws(() => releaseFiles('win32', 'x64'));
});

test('a bad download leaves no executable and a concurrent install wins', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'polytoken');
  const { signal } = new AbortController();
  const bad = downloads(t, 'truncated', '1.2.2');
  await assert.rejects(installCli(path, signal, 'stable'), /checksum mismatch/);
  assert.deepEqual(await readdir(dir), []);
  bad.mock.restore();
  downloads(t);
  await writeFile(path, 'existing');
  await assert.rejects(installCli(path, signal), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'existing');
  assert.deepEqual(await readdir(dir), ['polytoken']);
});

test('setup requires consent, launches the configurator and reuses the CLI outside PATH', async t => {
  const home = await mkdtemp(join(tmpdir(), 'polytoken setup-'));
  const { HOME, PATH } = process.env;
  t.after(async () => {
    Object.assign(process.env, { HOME, PATH });
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PATH = home;
  const download = downloads(t);
  let run, close, consent = false;
  const terminals = [];
  const vscode = {
    workspace: { isTrusted: true },
    commands: { registerCommand: (_, handler) => { run = handler; } },
    Disposable: { from() {} }, TerminalLocation: { Editor: 2 }, ProgressLocation: { Notification: 15 },
    window: {
      showInformationMessage: async (_, options, action) => consent && options.modal ? action : undefined,
      showErrorMessage: message => assert.fail(message),
      withProgress: (_, work) => work({}, { onCancellationRequested: () => ({ dispose() {} }) }),
      onDidCloseTerminal: handler => { close = handler; },
      createTerminal: options => {
        const terminal = { ...options, show() {} };
        terminals.push(terminal);
        return terminal;
      },
    },
  };
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? vscode : load.call(this, id, ...args);
    };
    require('../dist/setup.js').setupCommand(() => {});
  } finally {
    Module._load = load;
  }
  await run();
  assert.equal(download.mock.callCount(), 0);
  assert.equal(terminals.length, 0);
  consent = true;
  await Promise.all([run(), run()]);
  const path = join(home, '.local/bin/polytoken');
  assert.equal(await native.cliPath(), path);
  assert.deepEqual(await native.listSessions(), []);
  assert.ok((await stat(path)).mode & 0o100);
  assert.equal(terminals[0].shellPath, path);
  assert.deepEqual(terminals[0].shellArgs, ['config', 'ui']);
  await run();
  assert.equal(terminals.length, 1);
  close(terminals[0]);
  consent = false;
  await writeFile(join(home, 'polytoken'), binary, { mode: 0o755 });
  await run();
  assert.equal(terminals[1].shellPath, join(home, 'polytoken'));
  assert.equal(download.mock.callCount(), 3);
  assert.equal(process.env.PATH, home);
});
