import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { transcript } from '../dist/protocol.js';
import { editStarts, matchPartial } from '../dist/attributionMatches.js';

test('partial attribution needs unique context, yields to exact matches and never crosses hunks', () => {
  const edit = () => ({ lines: [], diff: { files: [{ lines: [
    { kind: 'context', text: 'function load() {' },
    { kind: 'removed', text: '  return original;' },
    { kind: 'added', text: '  return readFile(path);' },
    { kind: 'context', text: '}' },
    { kind: 'hunk', text: '@@' },
    { kind: 'added', text: '  const fallback = true;' },
  ] }] } });
  const text = '// moved\nfunction load() {\n  return readFile(name);\n}\nconst fallback = true;';
  const changed = edit();
  matchPartial(text, [changed]);
  assert.deepEqual(changed.lines, [2, 4]);
  assert.deepEqual(changed.partial, [2, 4]);
  const ambiguous = [edit(), edit()];
  matchPartial(text, ambiguous);
  assert.deepEqual(ambiguous.map(hit => hit.lines), [[], []]);
  const older = edit();
  matchPartial(text, [older, { lines: [2, 4] }]);
  assert.deepEqual(older.lines, []);
  const repeated = edit();
  matchPartial(text + '\n' + text, [repeated]);
  assert.deepEqual(repeated.lines, []);
  const unrelated = edit();
  matchPartial('function load() {\n  return somethingElse();\n}\nconst fallback = false;', [unrelated]);
  assert.deepEqual(unrelated.lines, []);
  assert.deepEqual(editStarts([{ lines: [2, 3, 7] }, { lines: [1, 7] }]), [1, 2, 7]);
});

test('sibling edits share a parent draft but navigate to distinct workers', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'polytoken-attribution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'file.ts');
  const lines = ['const first = 1;', 'const second = 2;'];
  const commands = new Map();
  const gutters = new Map();
  let themeChanged, selectionChanged, logChanged, annotation, provider, scm, pick = 'worker:b';
  const ready = Promise.withResolvers();
  const crossSession = Promise.withResolvers();
  const shellMatch = Promise.withResolvers();
  const disposable = () => ({ dispose() {} });
  const shellStatus = { ...disposable(), show() { this.visible = true; }, hide() { this.visible = false; } };
  const editor = {
    document: { uri: { scheme: 'file', fsPath: path, toString: () => path, with: () => `before:${path}` },
      lineCount: 2, languageId: 'ts', isDirty: true,
      getText: range => range && range.start.line === range.end.line ? lines[range.start.line] : lines.join('\n'),
      lineAt: line => ({ range: { isEmpty: false, start: { line, character: 0 },
        end: { line, character: lines[line].length } } }), offsetAt: () => 34 },
    selection: { isEmpty: false, active: { line: 0 }, start: { line: 0, character: 0 }, end: { line: 1, character: 17 } },
    revealRange() {},
    setDecorations(type, items) {
      if (type.icon) {
        if (items.length) gutters.set(type.icon, items.map(item => item.range.start.line));
        else gutters.delete(type.icon);
        return;
      }
      annotation = items[0];
      const text = annotation?.renderOptions.after.contentText;
      if (text?.includes('2 edits')) ready.resolve(text);
      if (annotation?.hoverMessage.value.includes('Archived session')) crossSession.resolve();
      if (annotation?.hoverMessage.value.includes('Inferred from shell')) shellMatch.resolve();
    },
  };
  const vscode = {
    StatusBarAlignment: { Right: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    Uri: { parse: value => value },
    RelativePattern: class {},
    ThemeColor: class {},
    MarkdownString: class {
      value = '';
      appendText(text) { this.value += text; return this; }
      appendMarkdown(text) { this.value += text; return this; }
    },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    Selection: class { constructor(start, end) { this.active = this.start = start; this.end = end; this.isEmpty = true; } },
    TextEditorRevealType: { InCenterIfOutsideViewport: 1 },
    EventEmitter: class { dispose() {} },
    scm: { createSourceControl() { return scm = { inputBox: {}, dispose() { scm = undefined; } }; } },
    commands: { executeCommand() {}, registerCommand(id, callback) { commands.set(id, callback); return disposable(); } },
    workspace: { workspaceFolders: [{ uri: { fsPath: root } }],
      createFileSystemWatcher: () => ({ ...disposable(), onDidCreate: disposable, onDidDelete: disposable,
        onDidChange(listener) { logChanged = listener; return disposable(); } }),
      registerTextDocumentContentProvider(_, value) { provider = value; return disposable(); },
      getConfiguration: () => ({ get: (_, fallback) => fallback }), getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      onDidRenameFiles: disposable, onDidChangeConfiguration: disposable, onDidChangeTextDocument: disposable },
    window: { activeTextEditor: editor, activeColorTheme: { kind: 2 },
      createStatusBarItem: () => shellStatus,
      onDidChangeActiveColorTheme(listener) { themeChanged = listener; return disposable(); },
      createTextEditorDecorationType({ gutterIconPath: icon }) { return { icon, dispose() { gutters.delete(icon); } }; },
      onDidChangeActiveTextEditor: disposable, onDidChangeWindowState: disposable,
      onDidChangeTextEditorSelection(listener) { selectionChanged = listener; return disposable(); },
      showQuickPick: async items => items.find(item => item.label.includes(pick)) },
  };
  const load = Module._load;
  let Attribution, sessionHue, attributionBase, native;
  try {
    Module._load = function (id, ...args) {
      if (id === 'vscode') return vscode;
      return load.call(this, id, ...args);
    };
    ({ Attribution, sessionHue } = createRequire(import.meta.url)('../dist/attribution.js'));
    ({ attributionBase } = createRequire(import.meta.url)('../dist/attributionDiff.js'));
    ({ native } = createRequire(import.meta.url)('../dist/sessions.js'));
  } finally {
    Module._load = load;
  }
  const preview = (before, after) => ({ lines: [2], diff: { files: [{ path, lines: [
    { kind: 'removed', text: before }, ...after.map(text => ({ kind: 'added', text })),
  ] }] } });
  const newest = preview('before', ['replacement', '}']);
  const older = preview('older', ['replacement']);
  const text = 'unrelated\r\nunsaved\r\nreplacement\r\n}\r\n';
  assert.equal(attributionBase(text, [newest, older]), 'unrelated\r\nunsaved\r\nbefore\r\n');
  assert.equal(attributionBase(text.replace('}', 'changed'), [newest]), undefined);
  const attached = [], jumps = [], notes = [], plans = [];
  const attribution = new Attribution(root, async ref => {
    assert.deepEqual(ref, { projectPath: root, sessionId: 'parent123' });
    return { attach: part => attached.push(part), revealEdit: (...args) => jumps.push(args) };
  }, async (document, range, target) => { notes.push([document.getText(range), target]); },
  id => id === 'parent123' ? ({
    editContext: (_, worker) => ({ plan: true, row: { kind: 'tool' }, prompt: `Inspect ${worker}` }),
    showPlan: () => plans.push(id),
  }) : undefined);
  t.after(() => attribution.dispose());
  const session = { id: 'parent123', title: 'Refactor', messages: [] };
  const workers = ['worker:a', 'worker:b'];
  const latest = '2025-04-16T12:30:00Z';
  attribution.index(root, session, workers);
  workers.forEach((subagentHandle, i) => {
    attribution.indexWorker(root, session, { subagentHandle, model: 'example-model' }, [{
      kind: 'tool', editCallId: 'same-call-id', status: 'Completed',
      timestamp: i ? latest : 'invalid',
      diff: { note: i ? '' : 'Previous contents unavailable',
        files: [{ path, lines: [{ kind: 'removed', text: 'before' }, { kind: 'added', text: lines[i] }] }] },
    }]);
  });
  const summary = await ready.promise;
  assert.ok(summary.includes(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(latest))));
  assert.doesNotMatch(summary, /Invalid Date/);
  assert.equal(sessionHue('00000z-first'), sessionHue('00000z-second'));
  const delta = (sessionHue('000010-next') - sessionHue('00000z-first') + 360) % 360;
  assert.ok(delta >= 120 && delta <= 155);
  const toggle = commands.get('polytoken.toggleAttribution');
  // Only line 1 has a complete SCM diff. Both lines belong to the same session.
  assert.deepEqual([...gutters.values()], [[1, 0]]);
  const uri = scm.quickDiffProvider.provideOriginalResource(editor.document.uri);
  assert.equal(provider.provideTextDocumentContent(uri), `${lines[0]}\nbefore`);
  assert.equal(scm.quickDiffProvider.provideOriginalResource('another-file'), undefined);
  const changes = [{ modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }];
  await commands.get('polytoken.commentChange')(editor.document.uri, changes, 0);
  assert.deepEqual(notes.pop(), [lines[1], { projectPath: root, sessionId: 'parent123' }]);
  const selection = annotation.hoverMessage;
  assert.equal(selection.value.match(/Refactor/g).length, 1);
  assert.equal(selection.value.match(/parent123/g).length, 1);
  assert.match(selection.value, /worker:a/);
  assert.match(selection.value, /worker:b/);
  const previous = editor.selection;
  editor.selection = editor.document.lineAt(1).range;
  selectionChanged({ textEditor: editor });
  assert.deepEqual(annotation.range.start, annotation.range.end);
  const second = annotation.hoverMessage;
  assert.match(second.value, /example-model/);
  assert.match(second.value, /Inspect worker:b/);
  assert.doesNotMatch(second.value, /worker:a/);
  const invoke = async id => {
    const args = second.value.split(`command:${id}?`)[1].split(')')[0];
    assert.ok(second.isTrusted.enabledCommands.includes(id));
    await commands.get(id)(...JSON.parse(decodeURIComponent(args)));
  };
  await invoke('polytoken.commentAttribution');
  assert.deepEqual(notes, [[lines[1], { projectPath: root, sessionId: 'parent123' }]]);
  await invoke('polytoken.discussAttribution');
  assert.equal(attached.pop().text, lines[1]);
  await invoke('polytoken.showAttribution');
  assert.deepEqual(jumps.pop(), ['same-call-id', 'worker:b', false]);
  await invoke('polytoken.attributionContext');
  assert.deepEqual(jumps.pop(), ['same-call-id', 'worker:b', true]);
  await invoke('polytoken.attributionPlan');
  assert.deepEqual(plans, ['parent123']);
  const [dark] = gutters.keys();
  vscode.window.activeColorTheme.kind = 1;
  themeChanged();
  assert.deepEqual([...gutters.values()], [[1, 0]]);
  assert.ok(!gutters.has(dark));
  editor.selection = previous;
  commands.get('polytoken.nextAttribution')();
  assert.equal(editor.selection.active.line, 1);
  commands.get('polytoken.previousAttribution')();
  assert.equal(editor.selection.active.line, 0);
  await commands.get('polytoken.filterAttribution')();
  assert.deepEqual([...gutters.values()], [[1]]);
  commands.get('polytoken.previousAttribution')();
  assert.equal(editor.selection.active.line, 1);
  pick = 'All edits';
  await commands.get('polytoken.filterAttribution')();
  assert.equal(gutters.size, 1);
  pick = 'worker:b';
  toggle();
  assert.equal(scm, undefined);
  editor.selection = previous;
  selectionChanged({ textEditor: editor });
  assert.equal(gutters.size, 0);
  await commands.get('polytoken.discussAttribution')();
  assert.equal(attached.length, 1);
  assert.equal(attached[0].text, lines.join('\n'));
  assert.equal(attached[0].dirty, true);
  assert.deepEqual(jumps, []);
  await commands.get('polytoken.showAttribution')();
  assert.deepEqual(jumps, [['same-call-id', 'worker:b', false]]);

  // A stopped session and an open worker touched the same line. Selecting
  // the archived author must use its own preview and review destination.
  const oldData = process.env.POLYTOKEN_DATA_PATH;
  process.env.POLYTOKEN_DATA_PATH = root;
  t.after(() => {
    if (oldData === undefined) delete process.env.POLYTOKEN_DATA_PATH;
    else process.env.POLYTOKEN_DATA_PATH = oldData;
  });
  const logs = join(root, 'sessions-v1');
  await mkdir(join(logs, 'archive'), { recursive: true });
  const log = [
    { type: 'assistant', blocks: [{ type: 'tool_use', name: 'file_edit_search_replace', id: 'same-call-id' }] },
    { type: 'tool_result', results: [{ tool_use_id: 'same-call-id', write_target: path,
      live_display: { diff_preview: { old_path: path, new_path: path, omitted_line_count: 0,
        lines: [{ removed: 'archived original' }, { added: lines[1] }] } } }] },
  ];
  const initialScan = Promise.withResolvers();
  const entries = [];
  t.mock.method(native, 'cliPath', async () => 'polytoken');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  attribution.watchHistory({
    onDidChangeTreeData: disposable,
    inWorkspace: project => project === root,
    async getChildren() { initialScan.resolve(); return entries.slice(); },
  });
  t.mock.timers.runAll();
  await initialScan.promise;
  const logPath = join(logs, 'archive', 'log.jsonl');
  await writeFile(logPath, log.map(message => JSON.stringify({ message })).join('\n'));
  entries.push({ projectPath: root, sessionId: 'archive', label: 'Archived session' });
  logChanged({ fsPath: logPath });
  t.mock.timers.runAll();
  t.mock.timers.reset();
  await crossSession.promise;
  assert.equal(scm, undefined);
  assert.match(annotation.hoverMessage.value, /parent123/);
  pick = 'Archived session';
  await commands.get('polytoken.filterAttribution')();
  toggle();
  const original = scm.quickDiffProvider.provideOriginalResource(editor.document.uri);
  assert.equal(provider.provideTextDocumentContent(original), `${lines[0]}\narchived original`);
  await commands.get('polytoken.commentChange')(editor.document.uri, changes, 0);
  assert.deepEqual(notes.pop(), [lines[1], { projectPath: root, sessionId: 'archive' }]);
  assert.equal(attached.length, 1);

  const output = { text: 'exit_code=0\nstdout:\n\nstderr:\n' };
  const shellHistory = [
    { type: 'state_update', delta: { type: 'pushd', path: root } },
    { type: 'assistant', blocks: [
      { type: 'tool_use', id: 'sed', name: 'shell_exec', input: { command: "sed -i 's/foo/bar/' file.ts" } },
      { type: 'tool_use', id: 'py', name: 'shell_exec', input: { command: "python3 -c 'Path(\"file.ts\").write_text(data)'" } },
      { type: 'tool_use', id: 'read', name: 'shell_exec', input: { command: "sed -n '1p' file.ts" } },
    ] },
    { type: 'tool_result', results: ['sed', 'py', 'read'].map(tool_use_id => ({ tool_use_id, content: output })) },
    { type: 'assistant', blocks: ['write', 'failed', 'background', 'nonzero'].map(id => ({
      type: 'tool_use', name: 'shell_exec', id,
      input: { command: `cat > file.ts <<'EOF'\n${lines[0]}\nEOF`, background: id === 'background' },
    })) },
    { type: 'tool_result', results: [
      { tool_use_id: 'write', content: output },
      { tool_use_id: 'failed', content: output, is_error: true },
      { tool_use_id: 'background', content: output },
      { tool_use_id: 'nonzero', content: { text: 'exit_code=1\nstdout:\n\nstderr:\n' } },
    ] },
  ];
  const db = join(root, 'attribution.sqlite');
  const shellHits = async () => JSON.parse(await native.matchEdits(db, path, lines.join('\n')))
    .filter(hit => hit.inferred).map(hit => [hit.callId, hit.lines]);
  const possible = async () => JSON.parse(await native.matchEdits(db, path, 'unrelated text', true))
    .filter(hit => hit.fileOnly).map(hit => hit.callId).sort();
  await mkdir(join(logs, session.id));
  await writeFile(join(logs, session.id, 'log.jsonl'), shellHistory.map(message => JSON.stringify({ message })).join('\n'));
  await native.indexSavedEdits(db, logs, root, session.id, session.title);
  assert.deepEqual(await shellHits(), [['write', [0]]]);
  assert.deepEqual(await possible(), ['py', 'sed']);
  // Opening the same session replaces the archive projection.
  editor.selection = editor.document.lineAt(0).range;
  pick = 'All edits';
  await commands.get('polytoken.filterAttribution')();
  attribution.index(root, { ...session, messages: transcript(shellHistory) }, []);
  await shellMatch.promise;
  assert.deepEqual(await shellHits(), [['write', [0]]]);
  assert.deepEqual(await possible(), ['py', 'sed']);
  assert.match(annotation.renderOptions.after.contentText, /Inferred from shell/);
  await commands.get('polytoken.showAttribution')();
  assert.deepEqual(jumps.pop(), ['write', null, false]);
  assert.equal(shellStatus.visible, true);
  assert.match(shellStatus.text, /2 possible/);
  pick = 'Refactor';
  await commands.get(shellStatus.command)();
  assert.ok(['py', 'sed'].includes(jumps.pop()[0]));
  toggle();
  assert.equal(shellStatus.visible, false);
});
