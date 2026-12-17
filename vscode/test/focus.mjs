import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const require = createRequire(import.meta.url);
const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'polytoken-focus-'));
const project = path.join(root, 'project');
const linked = path.join(root, 'linked');
const outside = path.join(root, 'outside');
await mkdir(project);
await mkdir(outside);
await mkdir(path.join(project, 'src'));
const git = (...args) => execFileSync('git', ['-C', project, ...args], { stdio: 'pipe' });
git('init', '-q');
git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial');
git('worktree', 'add', '-qb', 'linked', linked);
await symlink(outside, path.join(project, 'escape'));
after(async () => rm(root, { recursive: true, force: true }));

let mode = 'suggest';
let listener;
let answer;
let prompts = [];
let updates = [];
let reveals = [];
const folder = p => ({ uri: { scheme: 'file', fsPath: p } });
const vscode = {
  Uri: { file: p => ({ scheme: 'file', fsPath: p }) },
  workspace: {
    workspaceFolders: [folder(project)],
    workspaceFile: undefined,
    onDidChangeWorkspaceFolders: fn => { listener = fn; return { dispose() {} }; },
    getConfiguration: () => ({ get: () => mode }),
    updateWorkspaceFolders: (index, count, added) => {
      updates.push({ index, count, added });
      return true;
    },
  },
  window: {
    showInformationMessage: async (_text, options) => { prompts.push({ kind: 'info', modal: Boolean(options?.modal) }); },
    showWarningMessage: async (_text, options) => { prompts.push({ kind: 'warning', modal: Boolean(options?.modal) }); return answer; },
  },
  extensions: { getExtension: () => undefined },
  commands: { executeCommand: async (command, uri) => { reveals.push({ command, uri }); } },
};
const load = Module._load;
Module._load = function (request, ...args) {
  return request === 'vscode' ? vscode : load.call(this, request, ...args);
};
const { WorkspaceFocus } = require('../dist/focus.js');
Module._load = load;

test('workspace following validates paths, preserves roots, and asks before restarting', async t => {
  const focus = new WorkspaceFocus();
  t.after(() => focus.dispose());
  await focus.focus(project, project);
  assert.equal(reveals.length, 0, 'suggest mode leaves navigation to the user');
  await focus.suggest();
  assert.equal(reveals[0].uri.fsPath, project);
  mode = 'follow';
  await focus.focus(project, path.join(project, 'src'));
  await focus.focus(project, path.join(project, 'src'));
  assert.equal(reveals.length, 2, 'a new directory is revealed once');
  await focus.focus(project, path.join(project, 'escape'));
  assert.equal(updates.length, 0, 'symlinks cannot make outside paths trusted');
  await focus.focus(project, linked);
  assert.equal(updates.length, 0, 'automatic following must not restart a single-folder host');
  answer = undefined;
  await focus.suggest();
  assert.deepEqual(prompts.at(-1), { kind: 'warning', modal: true });
  assert.equal(updates.length, 0, 'dismissing confirmation must not alter roots');
  answer = 'Add Folder';
  await focus.suggest();
  assert.deepEqual(updates[0], { index: 1, count: 0, added: { uri: { scheme: 'file', fsPath: linked } } });
  vscode.workspace.workspaceFile = { scheme: 'untitled' };
  vscode.workspace.workspaceFolders = [folder(project), folder(linked)];
  listener();
  focus.clear();
  const revealsBefore = reveals.length;
  const updatesBefore = updates.length;
  await focus.suggest();
  assert.deepEqual(prompts.at(-1), { kind: 'info', modal: false });
  assert.equal(reveals.length, revealsBefore);
  assert.equal(updates.length, updatesBefore);
});

test('automatic follow leaves the session tree visible, but explicit reveal opens Explorer', async t => {
  const focus = new WorkspaceFocus(() => true);
  t.after(() => focus.dispose());
  mode = 'follow';
  reveals = [];
  await focus.focus(project, project);
  assert.equal(reveals.length, 0);
  await focus.reveal(project, project);
  assert.equal(reveals[0].uri.fsPath, project);
});

test('automatic follow adds linked worktrees only in untitled multi-root workspaces', async t => {
  const focus = new WorkspaceFocus();
  t.after(() => focus.dispose());
  mode = 'follow';
  updates = [];
  reveals = [];
  vscode.workspace.workspaceFolders = [folder(project), folder(outside)];
  vscode.workspace.workspaceFile = { scheme: 'file' };
  await focus.focus(project, linked);
  assert.equal(updates.length, 0, 'saved workspaces require an explicit action');
  vscode.workspace.workspaceFile = { scheme: 'untitled' };
  await focus.focus(project, outside);
  assert.equal(reveals.length, 0, 'an unrelated already-open root is not followed');
  await focus.focus(project, linked);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].added.uri.fsPath, linked);
  await focus.focus(project, linked);
  assert.equal(updates.length, 1, 'repeated snapshots do not add another root');
});
