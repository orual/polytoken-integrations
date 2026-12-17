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
  const ready = Promise.withResolvers();
  const disposable = () => ({ dispose() {} });
  const editor = {
    document: { uri: { scheme: 'file', fsPath: path }, lineCount: 2, languageId: 'ts', isDirty: true,
      getText: () => lines.join('\n'), lineAt: () => ({ range: {} }), offsetAt: () => 34 },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 1, character: 17 } },
    setDecorations(_, items) {
      const text = items[0]?.renderOptions.after.contentText;
      if (text?.includes('2 edits')) ready.resolve(text);
    },
  };
  const vscode = {
    ThemeColor: class {}, MarkdownString: class { appendText() { return this; } appendMarkdown() { return this; } },
    commands: { registerCommand(id, callback) { commands.set(id, callback); return disposable(); } },
    workspace: { getConfiguration: () => ({ get: () => true }), getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      onDidChangeConfiguration: disposable, onDidChangeTextDocument: disposable },
    window: { activeTextEditor: editor, createTextEditorDecorationType: disposable,
      onDidChangeActiveTextEditor: disposable, onDidChangeWindowState: disposable, onDidChangeTextEditorSelection: disposable,
      showQuickPick: async items => items.find(item => item.label.includes('worker:b')) },
  };
  const load = Module._load;
  let Attribution;
  try {
    Module._load = function (id, ...args) {
      if (id === 'vscode') return vscode;
      return load.call(this, id, ...args);
    };
    ({ Attribution } = createRequire(import.meta.url)('../dist/attribution.js'));
  } finally {
    Module._load = load;
  }
  const attached = [], jumps = [];
  const attribution = new Attribution(root, async ref => {
    assert.deepEqual(ref, { projectPath: root, sessionId: 'parent' });
    return { attach: part => attached.push(part), revealEdit: (...args) => jumps.push(args) };
  });
  t.after(() => attribution.dispose());
  const session = { id: 'parent', title: 'Refactor', messages: [] };
  const workers = ['worker:a', 'worker:b'];
  const latest = '2025-04-16T12:30:00Z';
  attribution.index(root, session, workers);
  workers.forEach((subagentHandle, i) => {
    attribution.indexWorker(root, session, { subagentHandle }, [{
      kind: 'tool', editCallId: 'same-call-id', status: 'Completed',
      timestamp: i ? latest : 'invalid',
      diff: { files: [{ path, lines: [{ kind: 'added', text: lines[i] }] }] },
    }]);
  });
  const annotation = await ready.promise;
  assert.ok(annotation.includes(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(latest))));
  assert.doesNotMatch(annotation, /Invalid Date/);
  await commands.get('polytoken.discussAttribution')();
  assert.equal(attached.length, 1);
  assert.equal(attached[0].text, lines.join('\n'));
  assert.equal(attached[0].dirty, true);
  assert.deepEqual(jumps, []);
  await commands.get('polytoken.showAttribution')();
  assert.deepEqual(jumps, [['same-call-id', 'worker:b']]);
});
