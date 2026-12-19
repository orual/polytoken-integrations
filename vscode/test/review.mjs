import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatExcerpt } from '../dist/selection.js';
import { transcript } from '../dist/protocol.js';

const require = createRequire(import.meta.url);
const commands = new Map();
const messages = [];
let confirm;
let opened;
const disposable = () => ({ dispose() {} });
const vscode = {
  Uri: { parse: value => ({ scheme: 'file', fsPath: value, toString: () => value }) },
  EndOfLine: { LF: 1, CRLF: 2 },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  workspace: { textDocuments: [], onDidOpenTextDocument: disposable, onDidChangeTextDocument: disposable },
  EventEmitter: class {
    event = () => disposable();
    fire() {}
    dispose() {}
  },
  TreeItem: class { constructor(label) { this.label = label; } },
  CommentMode: { Preview: 0 },
  MarkdownString: class { constructor(value) { this.value = value; } },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
  CommentThreadState: { Unresolved: 0, Resolved: 1 },
  commands: { registerCommand(id, handler) { commands.set(id, handler); return disposable(); } },
  window: {
    registerTreeDataProvider: () => disposable(),
    showInformationMessage: (...args) => confirm(...args),
    showWarningMessage: message => { messages.push(message); },
    showErrorMessage: message => { messages.push(message); },
    showTextDocument: async (...args) => { opened = args; },
  },
};
let ReviewQueue, CommentAnchors, selectionContext;
const load = Module._load;
try {
  Module._load = function (id, ...args) {
    if (id === 'vscode') return vscode;
    return load.call(this, id, ...args);
  };
  ({ ReviewQueue } = require('../dist/review.js'));
  ({ CommentAnchors, selectionContext } = require('../dist/commentAnchors.js'));
} finally {
  Module._load = load;
}
const deferred = () => Promise.withResolvers();
const thread = name => ({
  uri: { path: name }, range: { start: 3 }, disposed: 0,
  dispose() { this.disposed++; },
});
const excerpt = (path, projectPath) => ({
  path, projectPath, text: 'source', language: 'ts',
  startLine: 4, startColumn: 1, endLine: 4, endColumn: 7, dirty: false,
});
const target = { projectPath: '/one', sessionId: 'session-1' };
function memento() {
  const saved = new Map();
  return {
    get: (key, fallback) => saved.get(key) ?? fallback,
    update: async (key, value) => value === undefined ? saved.delete(key) : saved.set(key, value),
  };
}

test('reference fences cannot be closed by Markdown in an unsaved selection', () => {
  const part = { ...excerpt('/one/a.md', '/one'), language: 'markdown', text: '```js\nx\n```', dirty: true };
  const content = formatExcerpt(part, 'Explain');
  assert.ok(content.includes('/one/a.md:4:1–4:7'));
  assert.ok(content.includes('unsaved'));
  assert.ok(content.endsWith('````markdown\n```js\nx\n```\n````\n\nExplain'));
});

test('queue presents notes, reveals and removes both tree items and comment threads', async () => {
  const queue = new ReviewQueue(async () => target, async () => true);
  const a = thread('/one/a.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'fix this');
  const [note] = queue.getChildren();
  const item = queue.getTreeItem(note);
  assert.equal(item.label, 'a.ts:4');
  assert.equal(item.description, 'fix this');
  assert.equal(a.contextValue, 'polytoken.fileNote');
  assert.equal(item.contextValue, 'polytoken.fileNote');
  await commands.get(item.command.command)(...item.command.arguments);
  assert.deepEqual(opened, [a.uri, { selection: a.range, preview: false }]);
  commands.get('polytoken.removeFileNote')(note);
  assert.equal(a.disposed, 1);
  assert.deepEqual(queue.getChildren(), []);
  const b = thread('/one/b.ts');
  queue.add(b, excerpt('b.ts', '/one'), 'note');
  commands.get('polytoken.removeFileNote')(b);
  assert.equal(b.disposed, 1);
  queue.dispose();
});

test('cross-project batch confirms the exact payload and destination before one delivery', async () => {
  let hint;
  const deliveries = [];
  const queue = new ReviewQueue(async root => { hint = root; return target; },
    async (...args) => { deliveries.push(args); return true; });
  const a = thread('/one/a.ts'), b = thread('/two/a.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'first');
  queue.add(b, excerpt('a.ts', '/two'), 'second');
  let preview;
  confirm = async (message, options) => {
    assert.equal(deliveries.length, 0);
    assert.equal(options.modal, true);
    assert.ok(options.detail.includes(target.projectPath));
    assert.ok(options.detail.includes(target.sessionId));
    preview = options.detail;
    return 'Submit Review';
  };
  await commands.get('polytoken.submitFileReview')();
  assert.equal(hint, undefined);
  assert.equal(deliveries.length, 1);
  const [[destination, content]] = deliveries;
  assert.deepEqual(destination, target);
  assert.match(content, /Project: \/one\na.ts:4:1–4:7.*source.*first.*Project: \/two\na.ts:4:1–4:7.*source.*second/s);
  assert.ok(preview.endsWith(content));
  assert.deepEqual(queue.getChildren(), []);
  assert.equal(a.disposed, 1);
  assert.equal(b.disposed, 1);
  queue.dispose();
});

test('response notes stay with the originating session and join file notes in one preview', async () => {
  const deliveries = [], jumps = [];
  const queue = new ReviewQueue(async () => assert.fail('must not redirect a response'),
    async (...args) => { deliveries.push(args); return true; }, undefined, undefined,
    async (...args) => jumps.push(args));
  const other = { ...target, sessionId: 'other' };
  const quote = 'a formatted selection\n```sh\nls\n```';
  queue.focus(target);
  const source = { id: 'row:1', quote };
  queue.addTranscript(target, source, 'Why this?');
  queue.add(thread('a.ts'), excerpt('a.ts', '/one'), 'fix this');
  queue.addTranscript(other, { id: 'row:1', quote: 'different reply' }, 'not for this session');
  const [note] = queue.getChildren(target);
  const { comments } = queue.statusFor(target);
  assert.deepEqual(comments, [{ key: note.key, source, comment: 'Why this?' }]);
  await queue.updateComment(other, note.key, null);
  await queue.updateComment(target, note.key, 'Why this?\nWhat about hidden files?');
  const item = queue.getTreeItem(note);
  await commands.get(item.command.command)(...item.command.arguments);
  assert.deepEqual(jumps, [[target, source]]);
  assert.equal(queue.statusFor(target).count, 2);
  confirm = async () => undefined;
  await queue.submit();
  assert.equal(queue.statusFor(target).count, 2);
  assert.equal(deliveries.length, 0);
  let preview;
  confirm = async (_, options, action) => { preview = options.detail; return action; };
  await queue.submit();
  assert.equal(deliveries.length, 1);
  const [[session, payload]] = deliveries;
  assert.deepEqual(session, target);
  assert.ok(preview.endsWith(payload));
  assert.ok(payload.includes('````\n' + quote + '\n````\n\nWhy this?\nWhat about hidden files?'));
  assert.ok(payload.includes('fix this'));
  assert.ok(!payload.includes('different reply'));
  assert.equal(queue.statusFor(target).count, 0);
  assert.equal(queue.statusFor(other).count, 1);
  await queue.updateComment(other, queue.statusFor(other).comments[0].key, null);
  assert.equal(queue.status.count, 0);
  queue.dispose();
});

test('cancellation and delivery errors retain notes for retry', async () => {
  let hint, calls = 0;
  const queue = new ReviewQueue(async root => { hint = root; return target; }, async () => {
    calls++;
    throw new Error('offline');
  });
  const a = thread('/one/a.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'first');
  confirm = async () => undefined;
  await commands.get('polytoken.submitFileReview')();
  assert.equal(calls, 0);
  assert.equal(hint, '/one');
  confirm = async () => 'Submit Review';
  await commands.get('polytoken.submitFileReview')();
  await commands.get('polytoken.submitFileReview')();
  assert.equal(calls, 2);
  assert.equal(queue.getChildren().length, 1);
  assert.equal(a.disposed, 0);
  assert.ok(messages.some(message => message.includes('offline')));
  queue.dispose();
});

test('Send notes targets the current chat without picking a session and keeps notes on dismissal', async () => {
  const deliveries = [];
  const queue = new ReviewQueue(async () => assert.fail('unexpected picker'),
    async (ref, content) => { deliveries.push({ ref, content }); return true; });
  queue.add(thread('/one/a.ts'), excerpt('a.ts', '/one'), 'check this');
  assert.deepEqual(queue.status, { count: 1, submitting: false });
  let preview;
  await queue.submit(target, async text => { preview = text; return false; });
  assert.ok(preview.includes('check this'));
  assert.equal(deliveries.length, 0);
  assert.equal(queue.status.count, 1);
  const other = { ...target, sessionId: 'another-chat' };
  confirm = async (_, options, action) => {
    assert.equal(queue.status.submitting, true);
    assert.ok(options.detail.includes(other.sessionId));
    assert.ok(options.detail.includes('check this'));
    return action;
  };
  await queue.submit(other);
  assert.deepEqual(deliveries.map(d => d.ref), [other]);
  assert.deepEqual(queue.status, { count: 0, submitting: false });
  queue.dispose();
});

test('comment plugin links successful replies to the submitted selection across replay and rewind', async () => {
  let payload;
  const queue = new ReviewQueue(async () => target, async (_, content) => {
    payload = content;
    return false;
  }, async () => true);
  const a = thread('/one/a.ts'), b = thread('/one/b.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'First question');
  queue.addTranscript(target, { id: 'response', quote: 'Earlier reply' }, 'Why this reply?');
  queue.add(b, excerpt('b.ts', '/one'), 'Second question');
  confirm = async (_, options, action) => action;
  await queue.submit(target);
  assert.equal(queue.status.count, 0);
  const [first, response, second] = payload.match(/c_[0-9a-f]{16}/g);
  assert.ok(payload.includes(`Comment ${response}: Why this reply?`));
  assert.notEqual(first, second);
  const user = { type: 'user', content: payload };
  const call = { type: 'assistant', blocks: [{ type: 'tool_use', id: 'call', name: 'plugin__comment__reply',
    input: { comment_id: second, message: 'The **second** one.' } }] };
  const result = { type: 'tool_result', call_id: 'call', content: { text: JSON.stringify({ comment_id: second }) }, is_error: false };
  const rows = transcript([user, call, result]);
  assert.equal(rows[1].replyTo.quote, 'Second question');
  assert.equal(rows[1].replyTo.row, rows[0].id);
  assert.equal(transcript([call, result])[0].kind, 'tool');
  assert.equal(transcript([user, call, { ...result, is_error: true }])[1].kind, 'tool');
  assert.equal(transcript([user, call, { ...result, content: { text: JSON.stringify({ comment_id: first }) } }])[1].kind, 'tool');
  queue.syncReplies({ ...target, sessionId: 'other' }, rows);
  assert.equal(b.comments.length, 1);
  queue.syncReplies(target, rows);
  queue.syncReplies(target, rows);
  assert.equal(a.comments.length, 1);
  assert.equal(b.comments.length, 2);
  assert.equal(b.comments[1].body.value, 'The **second** one.');
  queue.syncReplies(target, [rows[0]]);
  assert.equal(b.comments.length, 1);
  queue.remove(b);
  queue.dispose();
  assert.equal(b.disposed, 1);
});

test('a failed inline reply can be retried without sending unrelated pending notes', async () => {
  const delivery = deferred();
  const sent = [];
  const queue = new ReviewQueue(async () => target, async (_, text) => {
    sent.push(text);
    if (sent.length === 2) return delivery.promise;
    return false;
  }, async () => true);
  const file = thread('/one/a.ts');
  queue.add(file, excerpt('a.ts', '/one'), 'Question');
  await queue.submit(target, async () => true);
  queue.addTranscript(target, { id: 'response', quote: 'A passage' }, 'Still drafting');
  const reply = () => commands.get('polytoken.replyToComment')({ thread: file, text: 'Follow up' });
  const first = reply();
  await reply();
  assert.equal(sent.length, 2);
  delivery.reject(new Error('offline'));
  await first;
  assert.equal(file.canReply, true);
  assert.equal(file.comments.length, 1);
  await reply();
  assert.equal(sent.length, 3);
  assert.equal(sent[2], sent[1]);
  assert.ok(!sent[2].includes('Still drafting'));
  assert.equal(queue.statusFor(target).count, 1);
  queue.dispose();
});

test('unsent file, response and deletion notes survive reload without delivery or stale placement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new Map();
  const secrets = {
    get: async key => storage.get(key),
    store: async (key, value) => storage.set(key, value),
    delete: async key => storage.delete(key),
  };
  const deliveries = [];
  const placed = [];
  const uri = vscode.Uri.parse('/one/a.ts');
  const file = { ...excerpt(uri.fsPath, '/one'), text: 'unique source', dirty: true };
  const deleted = { id: 'edit', quote: 'old value', diff: {
    file: 0, index: 1, path: 'a.ts', kind: 'removed', line: 18,
  } };
  const restart = async (key = 'workspace') => {
    const queue = new ReviewQueue(async () => assert.fail('unexpected redirect'), async (ref, text) => {
      deliveries.push({ ref, text });
      return true;
    }, undefined, new CommentAnchors(join(dir, 'anchors.sqlite'), (uri, range) => {
      const item = { ...thread(uri.fsPath), uri, range };
      placed.push(item);
      return item;
    }, memento()));
    await queue.restore(secrets, key);
    return queue;
  };
  const first = await restart();
  first.focus(target);
  first.add({ ...thread(uri.fsPath), uri }, file, 'check the file');
  first.addTranscript(target, { id: 'answer', quote: 'the answer' }, 'explain');
  first.addTranscript(target, deleted, 'keep this');
  await first.flush();
  first.dispose();
  const separate = await restart('other workspace');
  assert.equal(separate.status.count, 0);
  separate.dispose();
  const doc = { uri, getText: () => 'unique source\nunique source', positionAt: pos => pos };
  vscode.workspace.textDocuments = [doc];
  t.after(() => { vscode.workspace.textDocuments = []; });
  const second = await restart();
  assert.equal(placed.length, 0);
  assert.equal(second.statusFor(target).count, 3);
  assert.equal(deliveries.length, 0);
  await second.remove(second.getChildren(target)[1]);
  await second.flush();
  second.dispose();
  doc.getText = () => 'moved\nunique source';
  const third = await restart();
  assert.equal(placed.length, 1);
  assert.equal(placed[0].range.start, 6);
  assert.equal(placed[0].comments[0].body, 'check the file');
  assert.deepEqual(third.getChildren(target)[1].source, deleted);
  assert.equal(deliveries.length, 0);
  confirm = async (_, options, action) => action;
  await third.submit(target);
  await third.flush();
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0].text, /unsaved editor contents.*unique source.*removed, original line 18.*old value.*keep this/s);
  assert.doesNotMatch(deliveries[0].text, /the answer/);
  assert.equal(storage.size, 0);
  third.dispose();
});

for (const linked of [false, true]) {
  test(`session discussions survive reload, follow the original prompt and rewind (plugin: ${linked})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'polytoken-discussions-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = join(dir, 'anchors.sqlite');
    const state = memento();
    const history = [{ type: 'assistant', blocks: [
      { type: 'text', text: 'Check **both paths**.' },
      { type: 'tool_use', id: 'edit', name: 'file_edit_search_replace',
        input: { path: 'a.ts', old_string: 'removed text', new_string: 'replacement' } },
    ] }, { type: 'tool_result', call_id: 'edit', content: 'done' }];
    const [answer, edit] = transcript(history);
    const passage = { id: answer.id, quote: 'both paths', passage: { block: 0, start: 6, length: 10 } };
    const deleted = { id: edit.id, quote: 'removed text',
      diff: { file: 0, index: 0, kind: 'removed', path: 'a.ts' } };
    const restart = () => new ReviewQueue(async () => assert.fail('unexpected picker'), async (ref, content) => {
      assert.deepEqual(ref, target);
      history.push({ type: 'user', content });
      return false;
    }, async () => linked, new CommentAnchors(db, () => assert.fail('not an editor note'), state));
    const first = restart();
    first.addTranscript(target, passage, 'Which paths? 🐾');
    first.addTranscript(target, deleted, 'Why delete this?');
    await first.submit(target, async () => true);
    assert.equal(history[2].content.includes('plugin__comment__reply'), linked);
    const { count, comments } = first.statusFor(target);
    assert.equal(count, 0);
    assert.equal(comments.length, 2);
    const key = comments[0].key;
    await first.discuss(target, { type: 'resolveDiscussion', key, resolved: true });
    first.dispose();
    const bytes = await readFile(db);
    for (const text of ['both paths', 'removed text', 'Which paths?', 'Why delete this?']) {
      assert.ok(!bytes.includes(text));
    }
    const second = restart();
    const replay = () => second.syncReplies(target, transcript(history));
    await replay();
    const restored = () => second.statusFor(target).comments;
    const note = () => restored().find(item => item.key === key);
    assert.deepEqual(note().source, passage);
    assert.equal(note().discussion.resolved, true);
    assert.equal(note().comment, 'Which paths? 🐾');
    assert.deepEqual(restored().find(item => item.key === comments[1].key).source, deleted);
    const action = { type: 'replyDiscussion', key, text: 'Include the fallback.' };
    await second.discuss(target, action);
    await second.discuss(target, { type: 'resolveDiscussion', key, resolved: false });
    await second.discuss({ ...target, projectPath: '/other' }, action);
    assert.equal(history.length, 3);
    await second.discuss(target, action);
    assert.equal(history[3].content.includes('plugin__comment__reply'), linked);
    assert.equal(transcript(history).at(-1).replyTo.id, key);
    if (linked) {
      history.push({ type: 'assistant', blocks: [{ type: 'tool_use', name: 'plugin__comment__reply', id: 'response',
        input: { comment_id: key, message: 'Covered.' } }] },
      { type: 'tool_result', call_id: 'response', content: { text: JSON.stringify({ comment_id: key }) } });
      assert.equal(transcript(history).at(-1).replyTo.id, key);
    }
    await replay();
    assert.equal(restored().length, 2);
    history.length = 2;
    await replay();
    assert.deepEqual(restored(), []);
    second.dispose();
  });
}

test('changed lines retain the original review through reload, submission, and replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'anchors.sqlite');
  const uri = vscode.Uri.parse('/one/example.ts');
  const before = 'function privateHelper() {';
  const after = '  return result;';
  const original = '  const result = 42;';
  const replacement = '  const result = compute();';
  let lines = [before, original, after];
  const doc = {
    uri, eol: 1, get lineCount() { return lines.length; },
    lineAt(line) {
      return { text: lines[line], range: { start: { line, character: 0 }, end: { line, character: lines[line].length } } };
    },
    getText(range) {
      return range ? lines.slice(range.start.line, range.end.line + 1).join('\n') : lines.join('\n');
    },
  };
  let change, saved, payload;
  const prior = vscode.workspace.onDidChangeTextDocument;
  vscode.workspace.onDidChangeTextDocument = listener => { change = listener; return disposable(); };
  vscode.workspace.textDocuments = [doc];
  t.after(() => {
    vscode.workspace.textDocuments = [];
    vscode.workspace.onDidChangeTextDocument = prior;
  });
  const created = [];
  const anchors = new CommentAnchors(db, (uri, range) => {
    const item = { ...thread(uri.fsPath), uri, range };
    created.push(item);
    return item;
  }, memento());
  const restart = async () => {
    const queue = new ReviewQueue(async () => target, async (_, text) => { payload = text; return true; },
      async () => true, anchors);
    await queue.restore({ get: async () => saved, store: async (_, value) => { saved = value; },
      delete: async () => { saved = undefined; } }, 'workspace');
    return queue;
  };
  const first = await restart();
  const part = { ...excerpt(uri.fsPath, '/one'), text: original, startLine: 2, endLine: 2, endColumn: original.length + 1 };
  const item = anchors.create(uri, doc.lineAt(1).range);
  first.add(item, part, 'why?', selectionContext(doc, part));
  await first.flush();
  const edit = () => change({ document: doc, contentChanges: [{ text: lines.join('\n') }] });
  lines = ['// moved', before, replacement, after];
  edit();
  assert.equal(item.range.start.line, 2);
  assert.deepEqual(item.comments.map(c => c.body), ['why?', original]);
  first.dispose();
  const second = await restart();
  const [pending] = second.getChildren();
  assert.equal(pending.thread.range.start.line, 2);
  assert.equal(pending.thread.comments[1].body, original);
  confirm = async (_, options, action) => action;
  await second.submit(target);
  assert.ok(payload.includes(original) && !payload.includes(replacement) && !payload.includes(before));
  assert.ok(!(await readFile(db)).includes(before));
  second.dispose();
  const third = await restart();
  const rows = transcript([{ type: 'user', content: payload }]);
  await third.syncReplies(target, rows);
  const sent = created.at(-1);
  assert.equal(sent.disposed, 0);
  assert.deepEqual(sent.comments.map(c => c.body), ['why?', original]);
  lines[2] = original;
  edit();
  assert.deepEqual(sent.comments.map(c => c.body), ['why?']);
  lines = [before, replacement, after, before, replacement, after];
  edit();
  assert.equal(sent.disposed, 1);
  lines = [before, replacement, after];
  edit();
  assert.equal(created.at(-1).range.start.line, 1);
  await third.remove(created.at(-1));
  await third.syncReplies(target, rows);
  assert.equal(created.at(-1).disposed, 1);
  third.dispose();
});

test('submitted anchors survive restart, move with unique code and stay removed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-anchors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'attribution.sqlite');
  const uri = { fsPath: '/one/example.ts', scheme: 'file' };
  const created = [];
  const body = 'Why this 🐾?\n\nSecond paragraph.';
  const quote = 'const 🐾 = `unique selection`;\r\n// ```';
  const state = memento();
  const deliveries = [];
  let payload;
  const restart = () => new ReviewQueue(async () => target, async (ref, text) => {
    deliveries.push(ref);
    payload = text;
    return false;
  }, async () => true, new CommentAnchors(db, (uri, range) => {
    const item = { ...thread(uri.fsPath), uri, range };
    created.push(item);
    return item;
  }, state));
  const first = restart();
  first.add({ ...thread(uri.fsPath), uri }, { ...excerpt(uri.fsPath, '/one'), text: quote }, body);
  confirm = async (_, options, action) => action;
  await first.submit(target);
  first.dispose();
  const stored = await readFile(db);
  assert.ok(!stored.includes('unique selection') && !stored.includes('Second paragraph'));
  const [comment_id] = payload.match(/c_[0-9a-f]{16}/);
  const history = [{ type: 'user', content: payload },
    { type: 'assistant', blocks: [{ type: 'tool_use', name: 'plugin__comment__reply', id: 'reply',
      input: { comment_id, message: 'Linked answer' } }] },
    { type: 'tool_result', call_id: 'reply', content: { text: JSON.stringify({ comment_id }) } }];
  const rows = transcript(history);
  let opened;
  vscode.workspace.onDidOpenTextDocument = listener => { opened = listener; return disposable(); };
  const second = restart();
  const prefix = '// inserted above 🐾\n';
  const text = prefix + quote.replace('\r\n', '\n');
  const doc = { uri, eol: 1, getText: () => text, positionAt: offset => offset };
  await second.syncReplies({ ...target, projectPath: '/elsewhere' }, rows);
  await second.syncReplies(target, [{ ...rows[0], text: payload + ' altered' }]);
  opened(doc);
  assert.equal(created.length, 0);
  await second.syncReplies(target, rows);
  opened({ ...doc, getText: () => text + text });
  assert.equal(created.length, 0);
  opened(doc);
  await second.syncReplies(target, rows);
  assert.equal(created.length, 1);
  assert.equal(created[0].range.start, prefix.length);
  assert.equal(created[0].range.end, text.length);
  assert.equal(created[0].comments[0].body, body);
  assert.equal(created[0].comments[1].body.value, 'Linked answer');
  assert.equal(created[0].canReply, true);
  second.focus({ ...target, sessionId: 'another-tab' });
  const followUp = 'What if the file moves?\nPlease cover that too.';
  await commands.get('polytoken.replyToComment')({ thread: created[0], text: followUp });
  assert.deepEqual(deliveries, [target, target]);
  assert.ok(payload.includes(comment_id) && payload.includes(followUp));
  assert.ok(!payload.includes(quote));
  const replies = transcript([...history, { type: 'user', content: payload },
    { type: 'assistant', blocks: [{ type: 'tool_use', name: 'plugin__comment__reply', id: 'again',
      input: { comment_id, message: 'Added a test.' } }] },
    { type: 'tool_result', call_id: 'again', content: { text: JSON.stringify({ comment_id }) } }]);
  assert.equal(replies[2].replyTo.row, rows[0].id);
  assert.equal(replies[3].replyTo.row, replies[2].id);
  await second.syncReplies(target, replies);
  await second.syncReplies(target, replies);
  assert.deepEqual(created[0].comments.map(c => c.body.value ?? c.body), [body, 'Linked answer', followUp, 'Added a test.']);
  await commands.get('polytoken.resolveComment')(created[0]);
  assert.equal(created[0].canReply, false);
  await commands.get('polytoken.replyToComment')({ thread: created[0], text: 'not sent' });
  assert.equal(deliveries.length, 2);
  await second.syncReplies(target, []);
  assert.equal(created[0].disposed, 1);
  second.dispose();
  const third = restart();
  await third.syncReplies(target, replies);
  opened(doc);
  assert.equal(created[1].state, vscode.CommentThreadState.Resolved);
  assert.equal(created[1].comments.length, 4);
  await commands.get('polytoken.reopenComment')(created[1]);
  assert.equal(created[1].state, vscode.CommentThreadState.Unresolved);
  assert.equal(created[1].canReply, true);
  assert.equal(created[1].comments.length, 4);
  await third.syncReplies(target, rows);
  assert.equal(created[1].comments.length, 2);
  await third.remove(created[1]);
  third.dispose();
  const fourth = restart();
  await fourth.syncReplies(target, rows);
  opened(doc);
  assert.equal(created.length, 2);
  fourth.dispose();
});

test('immediate delivery clears the submitted notes', async () => {
  const queue = new ReviewQueue(async () => target, async () => false);
  const a = thread('/one/a.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'first');
  confirm = async () => 'Submit Review';
  await commands.get('polytoken.submitFileReview')();
  assert.deepEqual(queue.getChildren(), []);
  assert.equal(a.disposed, 1);
  queue.dispose();
});

test('two sessions in one project keep their pending reviews and deliveries separate', async () => {
  const deliveries = [];
  const queue = new ReviewQueue(async () => assert.fail('unexpected picker'),
    async (ref, content) => { deliveries.push({ ref, content }); return false; });
  const other = { ...target, sessionId: 'other' };
  queue.focus(target);
  queue.add(thread('/one/a.ts'), excerpt('a.ts', '/one'), 'first');
  queue.focus(other);
  queue.add(thread('/one/b.ts'), excerpt('b.ts', '/one'), 'second');
  queue.add(thread('/one/c.ts'), excerpt('c.ts', '/one'), 'attributed', undefined, target);
  assert.equal(queue.statusFor(target).count, 2);
  confirm = async (_, options, action) => {
    assert.ok(options.detail.includes('first'));
    assert.ok(options.detail.includes('attributed'));
    assert.ok(!options.detail.includes('second'));
    return action;
  };
  await commands.get('polytoken.submitFileReview')({ session: target });
  assert.equal(deliveries[0].ref, target);
  assert.equal(queue.statusFor(target).count, 0);
  assert.deepEqual(queue.getChildren(other).map(note => note.comment), ['second']);
  queue.dispose();
});

test('edits during confirmation abort sending; edits during delivery survive success', async () => {
  const confirmation = deferred(), delivery = deferred();
  let calls = 0;
  const queue = new ReviewQueue(async () => target, async () => { calls++; return delivery.promise; });
  const a = thread('/one/a.ts'), b = thread('/one/b.ts');
  queue.add(a, excerpt('a.ts', '/one'), 'old');
  confirm = () => confirmation.promise;
  const first = commands.get('polytoken.submitFileReview')();
  await Promise.resolve();
  queue.add(b, excerpt('b.ts', '/one'), 'new');
  confirmation.resolve('Submit Review');
  await first;
  assert.equal(calls, 0);
  confirm = async () => 'Submit Review';
  const second = commands.get('polytoken.submitFileReview')();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  await commands.get('polytoken.submitFileReview')();
  assert.equal(calls, 1);
  queue.add(a, excerpt('a.ts', '/one'), 'edited');
  delivery.resolve(true);
  await second;
  assert.deepEqual(queue.getChildren().map(note => note.comment), ['edited']);
  assert.equal(a.disposed, 0);
  assert.equal(b.disposed, 1);
  queue.dispose();
});
