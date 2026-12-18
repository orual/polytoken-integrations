import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('sibling edits share a parent draft but navigate to distinct workers', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'polytoken-attribution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'file.ts');
  const lines = ['const first = 1;', 'const second = 2;'];
  const commands = new Map();
  const gutters = new Map();
  let themeChanged, selectionChanged, annotation, provider, scm;
  const ready = Promise.withResolvers();
  const disposable = () => ({ dispose() {} });
  const editor = {
    document: { uri: { scheme: 'file', fsPath: path, toString: () => path, with: () => `before:${path}` },
      lineCount: 2, languageId: 'ts', isDirty: true,
      getText: range => range && range.start.line === range.end.line ? lines[range.start.line] : lines.join('\n'),
      lineAt: line => ({ range: { isEmpty: false, start: { line, character: 0 },
        end: { line, character: lines[line].length } } }), offsetAt: () => 34 },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 1, character: 17 } },
    setDecorations(type, items) {
      if (type.icon) {
        if (items.length) gutters.set(type.icon, items.length);
        else gutters.delete(type.icon);
        return;
      }
      annotation = items[0];
      const text = annotation?.renderOptions.after.contentText;
      if (text?.includes('2 edits')) ready.resolve(text);
    },
  };
  const vscode = {
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    Uri: { parse: value => value },
    ThemeColor: class {},
    MarkdownString: class {
      value = '';
      appendText(text) { this.value += text; return this; }
      appendMarkdown(text) { this.value += text; return this; }
    },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    EventEmitter: class { dispose() {} },
    scm: { createSourceControl() { return scm = { inputBox: {}, dispose() { scm = undefined; } }; } },
    commands: { executeCommand() {}, registerCommand(id, callback) { commands.set(id, callback); return disposable(); } },
    workspace: { registerTextDocumentContentProvider(_, value) { provider = value; return disposable(); },
      getConfiguration: () => ({ get: (_, fallback) => fallback }), getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      onDidChangeConfiguration: disposable, onDidChangeTextDocument: disposable },
    window: { activeTextEditor: editor, activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme(listener) { themeChanged = listener; return disposable(); },
      createTextEditorDecorationType({ gutterIconPath: icon }) { return { icon, dispose() { gutters.delete(icon); } }; },
      onDidChangeActiveTextEditor: disposable, onDidChangeWindowState: disposable,
      onDidChangeTextEditorSelection(listener) { selectionChanged = listener; return disposable(); },
      showQuickPick: async items => items.find(item => item.label.includes('worker:b')) },
  };
  const load = Module._load;
  let Attribution, sessionHue, attributionBase;
  try {
    Module._load = function (id, ...args) {
      if (id === 'vscode') return vscode;
      return load.call(this, id, ...args);
    };
    ({ Attribution, sessionHue } = createRequire(import.meta.url)('../dist/attribution.js'));
    ({ attributionBase } = createRequire(import.meta.url)('../dist/attributionDiff.js'));
  } finally {
    Module._load = load;
  }
  const preview = (before, after) => ({ lines: [2], diff: { files: [{ path, lines: [
    { kind: 'removed', text: before }, ...after.map(text => ({ kind: 'added', text })),
  ] }] } });
  const newest = preview('before', ['replacement', '}']);
  const older = preview('older', ['replacement']);
  const text = 'unrelated\r\nunsaved\r\nreplacement\r\n}\r\n';
  assert.equal(attributionBase(text, [newest, older]).text, 'unrelated\r\nunsaved\r\nbefore\r\n');
  assert.equal(attributionBase(text.replace('}', 'changed'), [newest]), undefined);
  const attached = [], jumps = [], notes = [], plans = [];
  const attribution = new Attribution(root, async ref => {
    assert.deepEqual(ref, { projectPath: root, sessionId: 'parent123' });
    return { attach: part => attached.push(part), revealEdit: (...args) => jumps.push(args) };
  }, async (document, range, target) => { notes.push([document.getText(range), target]); },
  id => ({
    editContext: (_, worker) => ({ plan: true, row: { kind: 'tool' }, prompt: `Inspect ${worker}` }),
    showPlan: () => plans.push(id),
  }));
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
  assert.equal(gutters.size, 0);
  assert.equal(scm, undefined);
  toggle();
  assert.deepEqual([...gutters.values()], [1]);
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
  assert.deepEqual([...gutters.values()], [1]);
  assert.ok(!gutters.has(dark));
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
});
