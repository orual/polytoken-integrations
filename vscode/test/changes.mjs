import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ActivityMonitor, ChildHistory, projectJobs } from '../dist/activity.js';
import { diffTotals, workspaceChanges, sessionRoot, fileDecorations, linkedRoots, previousPath, ToolChanges } from '../dist/changes.js';
import { changeSummary, groupChanges } from '../dist/monitor.js';
import { transcript } from '../dist/protocol.js';

test('job projection preserves usable fields and represents unrenderable rows without actions', () => {
  let warnings = 0;
  const jobs = projectJobs([
    { kind: 'shell', handle: 'good', command_line: 'compile', status: { status: 'completed', exit_code: 0 },
      ended_at: 'not a date', current_tool: { tool_name: 12, brief: 'private' }, model: 'model' },
    { kind: 'shell', handle: 'bad', command_line: 'test', status: null },
    { kind: 'future', handle: 'future', status: { status: 'running' } },
    null,
  ], [], () => warnings++);
  assert.equal(jobs[0].title, 'compile');
  assert.equal(jobs[0].model, 'model');
  assert.equal(jobs[0].status, 'completed');
  assert.equal(jobs[0].endedAt, undefined);
  assert.equal(jobs[0].currentTool, undefined);
  assert.deepEqual(jobs.slice(1).map(job => [job.title, job.unavailable]), [
    ['test', true], ['future', true], ['Unavailable job', true],
  ]);
  assert.equal(new Set(jobs.map(job => job.handle)).size, 4);
  assert.ok(warnings > 0);
});

test('activity warns once without payload data and never inspects an unavailable row', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  let update = Promise.withResolvers();
  let outputReads = 0;
  const monitor = new ActivityMonitor({
    jobs: async () => [{ handle: 'private-id', kind: 'shell', command_line: 'private-command', status: null }],
    jobOutput: async () => { outputReads++; return ''; },
  }, activity => update.resolve(activity), error => update.reject(error));
  t.after(() => monitor.dispose());
  monitor.show(true);
  const first = await update.promise;
  assert.equal(first.jobs[0].unavailable, true);
  monitor.select(first.jobs[0].handle);
  update = Promise.withResolvers();
  monitor.refresh();
  await update.promise;
  assert.equal(outputReads, 0);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /private-id|private-command/);
});

test('failed jobs keep a stable finish time across refreshes even without a daemon timestamp', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const rows = [
    { kind: 'shell', handle: 'missing', status: { status: 'failed' } },
    { kind: 'shell', handle: 'dated', status: { status: 'failed' }, ended_at: new Date(5000).toISOString() },
    { kind: 'shell', handle: 'active', status: { status: 'running' }, ended_at: new Date(5000).toISOString() },
  ];
  let update = Promise.withResolvers();
  const monitor = new ActivityMonitor({ jobs: async () => rows },
    activity => update.resolve(activity.jobs), error => update.reject(error));
  t.after(() => monitor.dispose());
  monitor.show(true);
  const first = await update.promise;
  assert.equal(first.find(job => job.handle === 'missing').endedAt, 100_000);
  assert.equal(first.find(job => job.handle === 'dated').endedAt, 5000);
  assert.equal(first.find(job => job.handle === 'active').endedAt, undefined);
  t.mock.timers.tick(60_000);
  update = Promise.withResolvers();
  monitor.refresh();
  assert.equal((await update.promise).find(job => job.handle === 'missing').endedAt, 100_000);
});

test('the subagent summary counts shared paths once and folds large or truncated change lists', () => {
  const files = Array.from({ length: 6 }, (_, i) => ({ path: `/job/${i}`, added: 2, removed: 1, previews: [] }));
  const tool = { files };
  assert.deepEqual(changeSummary({ tool }), { count: 6, added: 12, removed: 6, compact: false });
  const workspace = { files: [files[0]], totals: { added: 3, removed: 4 } };
  assert.deepEqual(changeSummary({ tool, workspace }), { count: 6, added: 3, removed: 4, compact: false });
  assert.ok(changeSummary({ tool, workspace: { ...workspace, truncated: true } }).compact);
  workspace.files.push({ ...files[0], path: '/job/other' });
  assert.ok(changeSummary({ tool, workspace }).compact);
  assert.ok(changeSummary({ tool: { files: [{ ...files[0], added: 450 }] } }).compact);
});

test('a shared path has one row with both previews; other working tree paths stay separate', () => {
  const edit = text => ({ path: '/job/a', added: 1, removed: 0,
    previews: [{ path: '/job/a', lines: [{ kind: 'added', text }] }] });
  const file = edit('agent');
  const current = edit('revised');
  const other = { ...file, path: '/job/b' };
  const tool = { files: [file] };
  const matching = edit('agent');
  matching.previews[0].lines.unshift({ kind: 'hunk', text: 'Unstaged' });
  assert.deepEqual(groupChanges({ tool, workspace: { root: '/job', files: [matching] } }),
    { edits: [{ file, current: undefined }], other: [] });
  const workspace = { root: '/job', files: [current] };
  assert.deepEqual(groupChanges({ tool, workspace }), { edits: [{ file, current }], other: [] });
  workspace.files.push(other);
  assert.deepEqual(groupChanges({ tool, workspace }), { edits: [{ file, current }], other: [other] });
  assert.deepEqual(groupChanges({ tool: { files: [] }, workspace }).other, [current, other]);
});

test('edit summaries ignore malformed history and still match valid embedded results', () => {
  const changes = new ToolChanges();
  for (const item of [null, 1, { type: 'assistant', blocks: [null, { type: 'tool_use', id: 'bad', name: null },
    { type: 'tool_use', id: 'write', name: 'file_write', input: { path: 'a', content: 'hello' } }] },
    { type: 'tool_result', results: [null, { call_id: 1 }, { tool_use_id: 'write', content: 'ok' }] }]) {
    changes.accept(item, '/project');
  }
  assert.deepEqual(changes.snapshot().files.map(file => file.path), ['/project/a']);
});

test('edit summaries retain successful tools across history pages and bounded transcript', async () => {
  const items = [
    { type: 'state_update', delta: { type: 'pushd', path: '/project/nested' } },
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'shell', name: 'shell_exec',
      input: { command: "echo 'added' >> a" } }] },
    { type: 'tool_result', call_id: 'shell', content: 'exit_code=0\nstdout:\n\nstderr:\n' },
    { type: 'state_update', delta: { type: 'popd' } },
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'edit', name: 'file_edit_search_replace',
      input: { path: 'src/a', old_string: 'old', new_string: 'new' } }] },
    ...Array.from({ length: 300 }, () => ({ type: 'user', content: 'padding' })),
    { type: 'tool_result', call_id: 'edit', content: 'ok' },
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'failed', name: 'file_write', input: { path: 'bad', content: 'bad' } }] },
    { type: 'tool_result', call_id: 'failed', is_error: true, content: 'failed' },
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'delete', name: 'file_delete', input: { path: 'deleted' } }] },
    { type: 'tool_result', call_id: 'delete', content: 'deleted' },
  ];
  const history = new ChildHistory();
  const source = { subagentHistory: async (_, offset, limit) => items.slice(offset, offset + limit) };
  const messages = await history.read(source, 'worker', '/project');
  assert.equal(history.editCalls.find(call => call.editCallId === 'shell').cwd, '/project/nested');
  assert.equal(messages.some(item => item.id === 'edit'), false);
  assert.deepEqual(history.changes.tool.files.map(file => [file.path, file.added, file.removed]),
    [['/project/src/a', 1, 1], ['/project/deleted', 0, 0]]);
  await history.read(source, 'worker', '/project');
  assert.equal(history.changes.tool.files[0].added, 1);

  const rows = ['worker', 'hidden'].map(handle => ({
    kind: 'subagent', handle: `job:${handle}`, subagent_handle: handle, status: { status: 'completed' },
  }));
  const reads = [];
  const summary = Promise.withResolvers();
  const monitor = new ActivityMonitor({
    jobs: async () => rows,
    subagentHistory: (handle, offset, limit) => {
      reads.push([handle, offset]);
      return source.subagentHistory(handle, offset, limit);
    },
  }, activity => {
    if (activity.jobs[0].edits) summary.resolve(activity);
  }, summary.reject);
  try {
    monitor.refresh([{ type: 'subagent_spawn', handle: 'worker', launch: { cwd: '/project' } }]);
    monitor.visibleJobs(['job:worker']);
    monitor.show(true);
    const activity = await summary.promise;
    assert.equal(activity.selectedHandle, null);
    assert.deepEqual(activity.jobs[0].edits, { added: 1, removed: 1 });
    assert.deepEqual(reads, [['worker', 0], ['worker', 128], ['worker', 256]]);
  } finally {
    monitor.show(false);
  }
});

test('child transcript caches unchanged reads and preserves published messages across tail updates', async () => {
  const items = Array.from({ length: 257 }, (_, i) => ({ type: 'user', content: `message ${i}` }));
  const source = { subagentHistory: async (_, offset, limit) => items.slice(offset, offset + limit) };
  const history = new ChildHistory();
  const first = await history.read(source, 'worker');
  const snapshot = structuredClone(first);
  assert.deepEqual(first, transcript(items.slice(-256)));
  assert.strictEqual(await history.read(source, 'worker'), first);

  items.push({ type: 'user', content: 'new message' });
  const next = await history.read(source, 'worker');
  assert.notStrictEqual(next, first);
  assert.deepEqual(next, transcript(items.slice(-256)));
  assert.deepEqual(first, snapshot);
});

test('watched workers precede background workers and completed background work is limited per pass', async t => {
  const handles = ['watch-running', 'background-running', 'watch-done', 'done-1', 'done-2', 'done-3', 'done-4', 'done-5'];
  const rows = handles.map(handle => ({ kind: 'subagent', handle, subagent_handle: handle,
    status: { status: handle.endsWith('running') ? 'running' : 'completed' } }));
  const jobs = Promise.withResolvers();
  const published = Promise.withResolvers();
  const reads = [];
  const monitor = new ActivityMonitor({
    jobs: () => jobs.promise,
    subagentHistory: async handle => { reads.push(handle); return []; },
  }, published.resolve, published.reject, undefined, () => {});
  t.after(() => monitor.dispose());
  monitor.refresh(handles.map(handle => ({ type: 'subagent_spawn', handle })));
  monitor.visibleJobs(['watch-running', 'watch-done']);
  monitor.show(true);
  jobs.resolve(rows);
  await published.promise;
  assert.deepEqual(reads, ['watch-running', 'watch-done', 'background-running', 'done-1', 'done-2', 'done-3', 'done-4']);
});

test('attribution reaches an archived worker edit outside the transcript tail', { timeout: 5000 }, async () => {
  const handle = 'worker:older';
  const items = [
    { type: 'assistant', emitted_at: '2026-12-01T10:00:00Z', blocks: [
      { type: 'tool_use', id: 'edit', name: 'file_write', input: { path: 'file' } },
    ] },
    { type: 'tool_result', results: [{ tool_use_id: 'edit', write_target: '/linked/file',
      live_display: { diff_preview: { new_path: 'file', omitted_line_count: 0, lines: [{ added: 'worker edit' }] } } }] },
    ...Array.from({ length: 300 }, () => ({ type: 'user', content: 'later' })),
  ];
  const jump = Promise.withResolvers();
  const monitor = new ActivityMonitor({
    jobs: async () => [],
    subagentHistory: async (_, offset, limit) => items.slice(offset, offset + limit),
  }, activity => { if (activity.revealEdit) jump.resolve(activity); }, jump.reject);
  try {
    monitor.refresh([{ type: 'subagent_spawn_v2', handle, launch: { cwd: '/linked' } }]);
    monitor.revealEdit(handle, 'edit');
    monitor.show(true);
    const { detail } = await jump.promise;
    assert.equal(detail.handle, handle);
    assert.equal(detail.earlierEdit.timestamp, items[0].emitted_at);
    assert.equal(detail.earlierEdit.diff.files[0].path, '/linked/file');
    assert.equal(detail.messages.length, 256);
  } finally {
    monitor.dispose();
  }
});

test('colocated jj workspace is discovered as a linked git worktree', async t => {
  try { execFileSync('jj', ['--version'], { stdio: 'ignore' }); } catch { return t.skip('jj is unavailable'); }
  const root = await mkdtemp(path.join(os.tmpdir(), 'polytoken-jj-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const linked = path.join(root, 'linked');
  execFileSync('jj', ['git', 'init', '--colocate', project], { stdio: 'ignore' });
  execFileSync('jj', ['workspace', 'add', linked], { cwd: project, stdio: 'ignore' });
  assert.deepEqual(await linkedRoots(project), [linked]);
  await writeFile(path.join(linked, 'new'), 'untracked\n');
  const result = await workspaceChanges(project, linked);
  assert.equal(result?.root, linked);
  assert.deepEqual(result.files.map(file => file.path), [path.join(linked, 'new')]);
  const jj = (...args) => execFileSync('jj', args, { cwd: linked, encoding: 'utf8' });
  jj('status');
  await writeFile(path.join(linked, 'new'), 'untracked\nunsnapshotted\n');
  assert.deepEqual(await diffTotals(project, linked, 'jj'), { added: 2, removed: 0 });
  assert.equal(jj('--ignore-working-copy', 'file', 'show', 'new'), 'untracked\nunsnapshotted\n');
  jj('new', '-m', 'next');
  assert.deepEqual(await diffTotals(project, linked, 'jj'), { added: 0, removed: 0 });
  await writeFile(path.join(linked, 'new'), 'replacement\n');
  assert.deepEqual(await diffTotals(project, linked, 'jj'), { added: 1, removed: 2 });
  await writeFile(path.join(linked, 'new'), 'untracked\nunsnapshotted\n');
  await rename(path.join(linked, 'new'), path.join(linked, 'renamed'));
  jj('status');
  assert.equal(await previousPath(linked, path.join(linked, 'renamed')), path.join(linked, 'new'));
});

test('attribution follows Git renames but not copies or a reused source path', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'polytoken-rename-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  git('init', '-q');
  const old = path.join(root, 'old file');
  const moved = path.join(root, 'new file');
  await writeFile(old, 'unique line\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('mv', old, moved);
  assert.equal(await previousPath(root, moved), old);
  git('commit', '-qm', 'rename');
  assert.equal(await previousPath(root, moved), old);
  await writeFile(old, 'unique line\n');
  assert.equal(await previousPath(root, moved), undefined);
});

test('non-colocated jj counts live files and committed work since divergence, excluding later trunk edits', async t => {
  try { execFileSync('jj', ['--version'], { stdio: 'ignore' }); } catch { return t.skip('jj is unavailable'); }
  const root = await mkdtemp(path.join(os.tmpdir(), 'polytoken-jj-fork-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const linked = path.join(root, 'linked');
  const jj = (cwd, ...args) => execFileSync('jj', args, { cwd, stdio: 'pipe' });
  jj(root, 'git', 'init', '--no-colocate', project);
  await writeFile(path.join(project, 'base'), 'shared\n');
  jj(project, 'bookmark', 'create', 'main', '-r', '@');
  jj(project, 'workspace', 'add', '--no-colocate', '-r', 'main', linked);
  jj(project, 'new');
  await writeFile(path.join(project, 'upstream'), 'upstream\n');
  jj(project, 'bookmark', 'set', 'main', '-r', '@');
  await writeFile(path.join(linked, 'first'), 'committed\n');
  jj(linked, 'new');
  await writeFile(path.join(linked, 'second file'), 'live\n');
  assert.deepEqual(await diffTotals(project, linked, 'jj'), { added: 1, removed: 0 });
  assert.deepEqual(await diffTotals(project, linked, 'jj', 'main'), { added: 2, removed: 1 });
  const result = await workspaceChanges(project, linked, 'main');
  assert.equal(await sessionRoot(project, linked), linked);
  assert.equal((await fileDecorations(linked)).get(path.join(linked, 'second file')), 'A');
  assert.deepEqual(result.totals, { added: 2, removed: 0 });
  assert.deepEqual(result.files.map(file => [path.basename(file.path), file.added]), [['first', 1], ['second file', 1]]);
  assert.deepEqual((await workspaceChanges(project, linked, 'auto', false)).totals, result.totals);
});

test('Git workspace compares net changes since divergence without touching the index', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'polytoken-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const linked = path.join(root, 'linked');
  const unrelated = path.join(root, 'unrelated');
  await mkdir(project);
  await mkdir(unrelated);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  git(project, 'init', '-q', '-b', 'main');
  await writeFile(path.join(project, 'tracked'), 'original\n');
  git(project, 'add', 'tracked');
  git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
  git(project, 'worktree', 'add', '-qb', 'worker', linked);
  assert.deepEqual(await linkedRoots(project), [linked]);
  const commit = (cwd, name) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', name);
  await writeFile(path.join(project, 'upstream'), 'upstream\n');
  git(project, 'add', 'upstream');
  commit(project, 'upstream');
  git(project, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await writeFile(path.join(linked, 'first'), 'committed\n');
  git(linked, 'add', 'first');
  commit(linked, 'first');
  await writeFile(path.join(linked, 'tracked'), 'staged\n');
  git(linked, 'add', 'tracked');
  await writeFile(path.join(linked, 'tracked'), 'unstaged\n');
  await writeFile(path.join(linked, 'new'), 'private contents\n');
  const index = git(linked, 'diff', '--cached');
  assert.equal(await sessionRoot(project, linked), linked);
  assert.equal(await sessionRoot(project, unrelated), project);
  const decorations = await fileDecorations(linked);
  assert.equal(decorations.get(path.join(linked, 'new')), 'U');
  assert.equal(decorations.get(path.join(linked, 'tracked')), 'MM');
  assert.deepEqual(await diffTotals(project, linked, 'git'), { added: 1, removed: 1 });
  assert.deepEqual(await diffTotals(project, linked, 'git', 'origin/main'), { added: 2, removed: 2 });
  assert.equal(await diffTotals(project, unrelated, 'git'), undefined);
  const result = await workspaceChanges(project, linked);
  assert.equal(result.root, linked);
  assert.deepEqual(result.totals, { added: 2, removed: 1 });
  assert.deepEqual(new Set(result.files.map(file => path.basename(file.path))), new Set(['tracked', 'new', 'first']));
  const tracked = result.files.find(file => file.path.endsWith('/tracked'));
  assert.deepEqual(tracked.previews[0].lines.filter(line => line.kind !== 'hunk').map(line => line.text), ['original', 'unstaged']);
  assert.equal(JSON.stringify(result).includes('private contents'), false);
  assert.equal(git(linked, 'diff', '--cached'), index);
  git(unrelated, 'init', '-q');
  assert.equal(await workspaceChanges(project, unrelated), undefined);
  assert.equal(await workspaceChanges(project, project), undefined);
});
