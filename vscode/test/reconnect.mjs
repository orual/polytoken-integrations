import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Draft } from '../dist/draft.js';
import { restoreSnapshot } from '../dist/protocol.js';
import { previewStream } from '../webview/stream.ts';

const noop = () => {};
let focusChanged;
const vscode = {
  window: {
    state: { focused: true },
    showInformationMessage: noop,
    showErrorMessage: noop,
    onDidChangeWindowState: listener => { focusChanged = listener; return { dispose: noop }; },
  },
  Disposable: { from: () => ({ dispose: noop }) },
  TreeItem: class { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeIcon: class { constructor(id, color) { Object.assign(this, { id, color }); } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  workspace: { onDidSaveTextDocument: noop, onDidChangeConfiguration: noop, getConfiguration: () => ({ get: noop }) },
  authentication: { onDidChangeSessions: noop },
  Uri: { joinPath: () => '' }, env: {}, UIKind: { Web: 2 },
};
const native = {};
const load = Module._load;
let Conversation, SidebarActivity, SessionTree, resumeSession;
try {
  Module._load = function (id, ...args) {
    if (id === 'vscode') return vscode;
    if (id === '../native/polytoken.node') return native;
    return load.call(this, id, ...args);
  };
  ({ Conversation } = createRequire(import.meta.url)('../dist/conversation.js'));
  ({ resumeSession } = createRequire(import.meta.url)('../dist/sessions.js'));
  ({ SidebarActivity } = createRequire(import.meta.url)('../dist/sessions/sidebarActivity.js'));
  ({ SessionTree } = createRequire(import.meta.url)('../dist/sessions/tree.js'));
} finally {
  Module._load = load;
}

function source(title) {
  const stream = Promise.withResolvers();
  return {
    id: 'example', stream,
    nextEvent: () => stream.promise,
    detach() { this.detached = true; stream.resolve(null); },
    snapshot: async () => ({
      sync: {}, state: { session_title: title, flags: [], todos: [] },
      history: [{ type: 'user', content: title }], turnInFlight: false,
    }),
    diagnostics: async () => ({ providers: {}, servers: [], notices: [] }),
    settings: async () => ({}),
    pendingPermissions: async () => [],
  };
}

function panel(t, session, review = {}, attribution) {
  const messages = [];
  const dir = mkdtempSync(join(tmpdir(), 'polytoken-tab-'));
  const draft = new Draft(dir, '/project', typeof session === 'string' ? session : session.id);
  const webview = { asWebviewUri: noop, postMessage: async message => { messages.push(message); return true; },
    onDidReceiveMessage(listener) { this.receive = listener; } };
  const tab = { webview, visible: false, active: false, onDidChangeViewState: noop, reveal: noop };
  const indicators = [];
  const conversation = new Conversation({}, tab,
    '/project', session, noop, { clear: noop, focus: async () => {} }, { onDidChangeNotes: noop },
    { onDidChangeTreeData: noop, syncReplies: async () => {}, statusFor: () => ({ count: 0, submitting: false }), ...review },
    { directory: noop, activity: { update: (_, state) => indicators.push(state) } }, draft, attribution);
  t.after(async () => {
    conversation.dispose();
    await draft.clear();
    rmSync(dir, { recursive: true, force: true });
  });
  return { messages, webview, conversation, draft, dir, tab, indicators };
}

test('only the current in-tab preview can approve a review; reloading cancels it', async t => {
  const decisions = [];
  const { webview, messages } = panel(t, source('test'), {
    submit: async (_, preview) => decisions.push(await preview('quoted text')),
  });
  webview.receive({ type: 'ready' });
  await tick();
  webview.receive({ type: 'sendNotes' });
  const first = messages.at(-1);
  assert.equal(first.payload, 'quoted text');
  webview.receive({ type: 'ready' });
  await tick();
  assert.deepEqual(decisions, [false]);
  webview.receive({ type: 'sendNotes' });
  const second = messages.at(-1);
  webview.receive({ type: 'confirmReview', id: first.id, send: true });
  await tick();
  assert.deepEqual(decisions, [false]);
  webview.receive({ type: 'confirmReview', id: second.id, send: true });
  await tick();
  assert.deepEqual(decisions, [false, true]);
});

test('response comments can only target an assistant message in the receiving tab', async t => {
  const session = source('test');
  session.snapshot = async () => ({
    sync: {}, state: { flags: [], todos: [] }, turnInFlight: false,
    history: [{ type: 'user', content: 'hello' },
      { type: 'assistant', blocks: [{ type: 'text', text: 'Try **this** example' },
        { type: 'tool_use', id: 'edit', name: 'file_edit_search_replace', input: { path: 'file.ts', old_string: 'before', new_string: 'after' } }] },
      { type: 'tool_result', call_id: 'edit', content: 'done' }],
  });
  const notes = [];
  const { webview, messages, conversation } = panel(t, session, { addTranscript: (...args) => notes.push(args) });
  webview.receive({ type: 'ready' });
  await tick();
  const [user, assistant, tool] = messages.find(m => m.type === 'snapshot').session.messages;
  for (const id of [user.id, 'missing', assistant.id]) {
    webview.receive({ type: 'commentTranscript', source: { id, quote: 'this example' }, comment: 'Why?', sessionId: 'other' });
  }
  await tick();
  const response = { id: assistant.id, quote: 'this example' };
  assert.deepEqual(notes, [[{ projectPath: '/project', sessionId: session.id }, response, 'Why?']]);
  conversation.revealSource(response);
  assert.deepEqual(messages.at(-1), { type: 'revealMessage', id: assistant.id, query: 'this example' });
  const removed = { id: tool.id, quote: 'before', diff: { file: 0, index: 0, kind: 'removed', path: 'file.ts' } };
  for (const source of [removed, { ...removed, quote: 'stale' }, { ...removed, diff: { ...removed.diff, index: 1 } }]) {
    webview.receive({ type: 'commentTranscript', source, comment: 'Keep this' });
  }
  await tick();
  assert.equal(notes.length, 2);
  assert.deepEqual(notes[1][1], removed);
  conversation.revealSource(removed);
  assert.deepEqual(messages.at(-1), { type: 'revealMessage', id: tool.id, query: 'before', diffRow: '0:0' });
});

test('input notifications follow new pending requests, not refreshes or reconnects', async t => {
  const session = source('Review');
  const current = source('Review');
  const pending = [{ interrogative_type: 'permission', interrogative_id: 'a', question: 'private command' }];
  session.pendingPermissions = current.pendingPermissions = async () => pending;
  native.reconnectSession = async () => current;
  const info = t.mock.method(vscode.window, 'showInformationMessage', async (_, action) => action);
  const { tab, webview, indicators } = panel(t, session);
  const reveal = t.mock.method(tab, 'reveal');
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(info.mock.callCount(), 1);
  assert.doesNotMatch(info.mock.calls[0].arguments[0], /private command/);
  assert.equal(indicators.at(-1), 'permission');
  assert.equal(reveal.mock.callCount(), 1);
  session.stream.resolve(null);
  await tick();
  assert.equal(info.mock.callCount(), 1);
  pending.length = 0;
  pending.push({ type: 'ask_user_question', interrogative_id: 'b',
    payload: { questions: [{ id: 'q', mode: 'text', question: 'Which project?' }] } });
  const next = Promise.withResolvers();
  current.nextEvent = () => next.promise;
  current.detach = () => next.resolve(null);
  current.stream.resolve({ session_id: current.id, event: { type: 'ask_user_question' } });
  await tick();
  assert.equal(indicators.at(-1), 'waiting');
  assert.equal(info.mock.callCount(), 2);
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(info.mock.callCount(), 2);
  pending.length = 0;
  pending.push({ interrogative_type: 'unknown', interrogative_id: 'tui-1' });
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(indicators.at(-1), 'tui');
  pending.push({ interrogative_type: 'unknown', interrogative_id: 'tui-2' });
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(info.mock.callCount(), 4);
});

test('input, failure and completion notifications respect independent settings and focus', async t => {
  const modes = { completionNotifications: 'off', failureNotifications: 'always' };
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (key, fallback) => modes[key] ?? fallback }));
  const info = t.mock.method(vscode.window, 'showInformationMessage');
  const errors = t.mock.method(vscode.window, 'showErrorMessage');
  t.after(() => { vscode.window.state.focused = true; });
  const session = source('Test');
  let pending = [];
  session.pendingPermissions = async () => pending;
  let next = session.stream;
  session.nextEvent = () => next.promise;
  session.detach = () => next.resolve(null);
  const emit = async event => {
    next.resolve({ session_id: session.id, event });
    next = Promise.withResolvers();
    await tick();
  };
  const { tab, webview } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  tab.active = true;
  const request = async id => {
    pending = [{ interrogative_type: 'permission', interrogative_id: id, question: 'Allow?' }];
    await emit({ type: 'interrogative' });
  };
  await request('focused');
  assert.equal(info.mock.callCount(), 0);
  await emit({ type: 'turn_outcome_v1', outcome: 'errored' });
  assert.equal(errors.mock.callCount(), 1);
  vscode.window.state.focused = false;
  await request('unfocused');
  assert.equal(info.mock.callCount(), 1);
  modes.inputNotifications = 'off';
  await request('muted');
  await emit({ type: 'turn_outcome_v1', outcome: 'completed' });
  assert.equal(info.mock.callCount(), 1);
  modes.completionNotifications = 'background';
  await emit({ type: 'turn_outcome_v1', outcome: 'completed' });
  assert.equal(info.mock.callCount(), 2);
  await emit({ type: 'turn_outcome_v1', outcome: 'errored', subagent_handle: 'child' });
  await emit({ type: 'turn_outcome_v1', outcome: 'errored', superseded_by: 'retry' });
  await emit({ type: 'turn_outcome_v1', outcome: 'cancelled' });
  modes.failureNotifications = 'off';
  await emit({ type: 'turn_outcome_v1', outcome: 'errored' });
  assert.equal(errors.mock.callCount(), 1);
});

test('completion fades without losing unread activity or overriding a newer state', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activity = new SidebarActivity(noop);
  t.after(() => activity.dispose());
  activity.update('first', 'completed', true);
  activity.update('second', 'completed', true);
  t.mock.timers.tick(20_000);
  activity.update('first', 'completed');
  activity.update('second', 'waiting');
  t.mock.timers.tick(10_000);
  activity.update('first', 'completed');
  assert.deepEqual(activity.get('first'), { state: 'idle', unread: true });
  assert.equal(activity.get('second').state, 'waiting');
  activity.update('first', 'completed', true);
  assert.equal(activity.get('first').state, 'completed');
});

test('background outcomes and input requests count once per session until focused', t => {
  const counts = [];
  const activity = new SidebarActivity((id, count) => counts.push(count));
  t.after(() => activity.dispose());
  const tab = { active: false, onDidDispose: noop };
  activity.track('first', tab);
  activity.update('first', 'working');
  assert.equal(counts.at(-1), 0);
  activity.update('first', 'waiting');
  activity.update('first', 'completed', true);
  assert.deepEqual(activity.get('first'), { state: 'completed', unread: true });
  assert.equal(counts.at(-1), 1);
  activity.update('second', 'failed', true);
  assert.equal(counts.at(-1), 2);
  tab.active = true;
  activity.markRead('first');
  activity.update('first', 'completed', true);
  assert.equal(counts.at(-1), 1);
  vscode.window.state.focused = false;
  activity.update('first', 'failed', true);
  assert.equal(counts.at(-1), 2);
  vscode.window.state.focused = true;
  focusChanged(vscode.window.state);
  assert.deepEqual(activity.get('first'), { state: 'failed', unread: false });
  assert.equal(counts.at(-1), 1);
});

test('sidebar checks only visible, unopened sessions and ignores late summaries for opened tabs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activity = new SidebarActivity(noop);
  t.after(() => activity.dispose());
  const requests = [];
  const pending = Promise.withResolvers();
  native.sessionActivity = targets => { requests.push(targets); return pending.promise; };
  activity.track('open', { active: false, onDidDispose: noop });
  activity.show(true, ['open', 'other', 'waiting'].map(sessionId => ({ sessionId, projectPath: '/work' })));
  t.mock.timers.tick(1);
  assert.deepEqual(requests, [{ other: '/work', waiting: '/work' }]);
  activity.track('other', { active: true, onDidDispose: noop });
  activity.update('other', 'completed');
  const working = { busy: true, attention: false, epoch: 'one', historyTotal: 1 };
  pending.resolve({ other: working, waiting: { ...working, attention: true } });
  await tick();
  assert.equal(activity.get('other').state, 'completed');
  assert.deepEqual(activity.get('waiting'), { state: 'waiting', unread: true });
  activity.markRead('waiting');
  native.sessionActivity = async targets => {
    requests.push(targets);
    return { waiting: { ...working, busy: false, outcome: 'errored', historyTotal: 3 } };
  };
  t.mock.timers.tick(5000);
  await tick();
  assert.deepEqual(activity.get('waiting'), { state: 'failed', unread: true });
  activity.show(false);
  t.mock.timers.tick(60_000);
  assert.equal(requests.length, 2);
});

test('session rows surface pending review without hiding actionable activity', () => {
  const row = { kind: 'session', sessionId: 'one', projectPath: '/work', label: 'Session',
    live: true, updatedAt: 'invalid' };
  let state = 'working';
  let notes = [{ session: row }, { session: row }, {}];
  const tree = {
    active: undefined, grouped: false, directories: new Map(),
    sessions: { canBrowse: () => true, showAll: false },
    activity: { get: () => ({ state, unread: false }) },
    review: { getChildren: () => notes },
  };
  const item = () => SessionTree.prototype.getTreeItem.call(tree, row);
  assert.match(item().description, /Working.*2 pending review notes/);
  assert.equal(item().iconPath.id, 'comment-discussion');
  state = 'permission';
  assert.match(item().description, /Permission needed.*2 pending review notes/);
  assert.equal(item().iconPath.id, 'shield');
  notes = [{}];
  state = 'working';
  assert.equal(item().iconPath.id, 'loading~spin');
  assert.doesNotMatch(item().description, /review/);
  tree.sessions.canBrowse = () => false;
  notes = [{ session: row }];
  assert.doesNotMatch(item().description, /review/);
});

test('selection recovery survives a rejected prompt and clears after delivery', async t => {
  const session = source('test');
  const { conversation, webview, messages, draft, dir } = panel(t, session);
  await conversation.attach({ path: '/project/file', text: 'not on disk', dirty: true,
    startLine: 1, startColumn: 1, endLine: 1, endColumn: 12, language: 'text' });
  const key = messages.find(m => m.type === 'draftRecovery').key;
  const request = { type: 'send', content: 'test', context: [1], files: [] };
  session.sendMessage = async () => { throw Error('rejected'); };
  webview.receive(request);
  await tick();
  assert.ok(messages.some(m => m.type === 'error' && m.action === 'send'));
  const restored = new Draft(dir, '/project', session.id, key);
  await restored.restore();
  assert.equal(restored.excerpts.get(1).text, 'not on disk');
  const sent = Promise.withResolvers();
  const post = webview.postMessage;
  webview.postMessage = message => {
    post(message);
    if (message.type === 'sent') sent.resolve();
    if (message.type === 'error') sent.reject(Error(message.message));
  };
  session.sendMessage = async () => null;
  webview.receive(request);
  await sent.promise;
  assert.equal(draft.recoveryKey, undefined);
  await assert.rejects(new Draft(dir, '/project', session.id, key).restore(), { code: 'ENOENT' });
});

function replay(packets) {
  let session = null;
  let sequence;
  for (const message of packets) {
    assert.equal(message.type, 'snapshot');
    session = restoreSnapshot(message, session, sequence);
    assert.ok(session);
    sequence = message.sequence;
  }
  return session;
}

test('interrupt sends first, targets only the old prompt and never retries a delivered draft', async t => {
  const session = source('interrupt');
  let current = 'first';
  session.snapshot = async () => ({ sync: { turn: { prompt_id: current } },
    state: { flags: [], todos: [] }, history: [], turnInFlight: true });
  const { webview, messages } = panel(t, session);
  const stops = [];
  session.cancel = async id => { stops.push(id); throw Error('stop failed'); };
  webview.receive({ type: 'ready' });
  await tick();
  const request = { type: 'send', content: 'change course', context: [], files: [], interruptPromptId: current };
  session.sendMessage = async () => { throw Error('rejected'); };
  webview.receive(request);
  await tick();
  assert.deepEqual(stops, []);
  assert.ok(messages.some(m => m.type === 'error' && m.action === 'send'));
  messages.length = 0;
  const admission = Promise.withResolvers();
  session.sendMessage = () => admission.promise;
  webview.receive(request);
  await tick();
  assert.deepEqual(stops, []);
  admission.resolve('queued');
  await tick();
  assert.deepEqual(stops, ['first']);
  assert.ok(messages.some(m => m.type === 'sent' && m.queued));
  assert.deepEqual(messages.filter(m => m.type === 'error').map(m => m.action), ['cancel']);
  session.sendMessage = async () => null;
  webview.receive(request);
  await tick();
  current = 'second';
  webview.receive({ type: 'cancel', promptId: 'stale' });
  await tick();
  session.sendMessage = async () => 'next';
  webview.receive(request);
  await tick();
  assert.deepEqual(stops, ['first']);
  webview.receive({ type: 'cancel', promptId: current });
  await tick();
  assert.deepEqual(stops, ['first', 'second']);
});

test('the footer follows the saved notification queue even when sync and history stay stale', async t => {
  const session = source('notifications');
  const { webview, messages, dir } = panel(t, session);
  const folder = join(dir, session.id);
  mkdirSync(folder);
  const file = join(folder, 'log.jsonl.notifications');
  let title;
  session.snapshot = async revision => ({
    sync: { notification_count: 1 }, state: { session_title: title, session_dir: folder, flags: [], todos: [] },
    history: revision ? null : [], historyRevision: '1', turnInFlight: false,
  });
  async function check(contents, expected) {
    title = `update ${messages.length}`;
    writeFileSync(file, contents);
    const published = Promise.withResolvers();
    webview.postMessage = message => {
      messages.push(message);
      if (message.session?.title === title || message.type === 'error') published.resolve(message);
    };
    webview.receive({ type: messages.length ? 'cancel' : 'ready' });
    const packet = await published.promise;
    assert.equal(packet.type, 'snapshot');
    assert.equal(packet.session.notificationCount, expected);
    assert.ok(!JSON.stringify(packet).includes('private summary'));
  }
  await check('[]', 0);
  await check(JSON.stringify([1, 2].map(id => ({ id, notification_type: 'job', summary: 'private summary' }))), 2);
  await check('[]', 0);
  await check('invalid', undefined);
});

test('cold opens publish the tail with stable IDs and defer destructive reconciliation until expansion', async t => {
  const session = source('tail');
  const history = Array.from({ length: 300 }, (_, index) => ({ type: 'user', content: `row ${index}` }));
  const requests = [];
  session.snapshot = async (revision, total, _turn, recent) => {
    requests.push({ revision, total, recent });
    const historyOffset = recent ? 172 : 0;
    return { state: {}, sync: {}, historyOffset, historyRevision: '300', turnInFlight: false,
      history: revision === '300' ? null : history.slice(historyOffset) };
  };
  session.historyBefore = async (before, revision) => {
    requests.push({ before, revision });
    const historyOffset = Math.max(0, before - 128);
    return { historyOffset, historyTotal: history.length,
      history: history.slice(historyOffset, before) };
  };
  const indexed = [], synced = [];
  const { webview, messages } = panel(t, session, { syncReplies: async (_, rows) => synced.push(rows.length) },
    { enabled: true, index: (_, view) => indexed.push(view.messages.length) });
  const view = () => replay(messages.filter(m => m.type === 'snapshot'));
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(view().earlierHistory, true);
  assert.equal(view().messages.length, 128);
  assert.equal(view().messages[0].id, 'history:172');
  assert.equal(view().messages.at(-1).text, 'row 299');
  webview.receive({ type: 'cancel' });
  await tick();
  assert.equal(requests.at(-1).total, 300);
  assert.equal(view().earlierHistory, true);
  assert.deepEqual([indexed, synced], [[], []]);
  requests.length = 0;
  webview.receive({ type: 'loadHistory' });
  await tick();
  assert.equal(view().earlierHistory, true);
  assert.equal(view().messages.length, 256);
  assert.equal(view().messages[0].id, 'history:44');
  assert.equal(view().messages[128].id, 'history:172');
  assert.deepEqual(requests, [{ before: 172, revision: '300' }]);
  assert.deepEqual([indexed, synced], [[], []]);
  webview.receive({ type: 'loadHistory' });
  await tick();
  assert.equal(view().earlierHistory, false);
  assert.equal(view().messages.length, 300);
  assert.equal(view().messages[172].id, 'history:172');
  assert.deepEqual([indexed, synced], [[300], [300]]);
});

test('saved reading positions bypass the cold-open tail', async t => {
  const session = source('restored');
  const requests = [];
  const original = session.snapshot;
  session.snapshot = async (...args) => { requests.push(args); return original(); };
  const { webview } = panel(t, session);
  webview.receive({ type: 'ready', restoreReading: true });
  await tick();
  assert.equal(requests[0][3], false);
});

test('an invalidated earlier page refreshes history instead of joining different revisions', async t => {
  const session = source('rewind');
  let history = Array.from({ length: 200 }, (_, index) => ({ type: 'user', content: `old ${index}` }));
  session.snapshot = async (revision, _total, _turn, recent) => {
    const historyOffset = recent ? 72 : 0;
    return { state: {}, sync: {}, historyOffset, historyRevision: String(history.length), turnInFlight: false,
      history: revision === String(history.length) ? null : history.slice(historyOffset) };
  };
  session.historyBefore = async () => {
    history = [{ type: 'user', content: 'replacement' }];
    return null;
  };
  const { webview, messages } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  webview.receive({ type: 'loadHistory' });
  await tick();
  const view = replay(messages.filter(m => m.type === 'snapshot'));
  assert.equal(view.earlierHistory, false);
  assert.deepEqual(view.messages.map(row => row.text), ['replacement']);
});

test('attribution opens the matching edit after a new panel has replayed its history', async t => {
  const session = source('edits');
  const { webview, messages, conversation } = panel(t, session);
  const history = ['first', 'second'].flatMap(id => [
    { type: 'assistant', blocks: [{ type: 'tool_use', id, name: 'file_write', input: {} }] },
    { type: 'tool_result', call_id: id, write_target: '/project/a.ts', is_error: false,
      content: { diff_preview: { new_path: 'a.ts', lines: [{ added: id }], omitted_line_count: 0 } } },
  ]);
  session.snapshot = async () => ({ history, sync: {}, state: { flags: [], todos: [] }, turnInFlight: false });
  conversation.revealEdit('second');
  webview.receive({ type: 'ready' });
  await tick();
  const snapshot = messages.findIndex(message => message.type === 'snapshot');
  const reveal = messages.findIndex(message => message.type === 'revealMessage');
  assert.ok(snapshot >= 0 && reveal > snapshot);
  assert.equal(messages[reveal].id, messages[snapshot].session.messages[1].id);
  conversation.revealEdit('removed');
  assert.equal(messages.filter(message => message.type === 'revealMessage').length, 1);
  conversation.revealEdit('second', undefined, true);
  assert.equal(messages.at(-1).id, messages[snapshot].session.messages[0].id);
});

test('attribution links the preceding agent context and the exact worker assignment, never a prior turn', async t => {
  const session = source('context');
  const { webview, messages, conversation } = panel(t, session);
  const history = [
    { type: 'assistant', blocks: [{ type: 'text', text: 'Previous turn' }] },
    { type: 'user', content: 'Original user prompt' },
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'first', name: 'file_write', input: {} }] },
    { type: 'tool_result', call_id: 'first', write_target: '/project/a.ts',
      content: { diff_preview: { new_path: 'a.ts', lines: [{ added: 'one' }], omitted_line_count: 0 } } },
    { type: 'assistant', blocks: [{ type: 'text', text: 'Next step' },
      { type: 'thinking', text: 'not context' }, { type: 'tool_use', id: 'next', name: 'file_write', input: {} }] },
    { type: 'tool_result', call_id: 'next', write_target: '/project/a.ts',
      content: { diff_preview: { new_path: 'a.ts', lines: [{ added: 'two' }], omitted_line_count: 0 } } },
    ...['a', 'b'].flatMap(id => [
      { type: 'assistant', blocks: [{ type: 'tool_use', id, name: 'subagent', input: { prompt: `Task ${id}` } }] },
      { type: 'tool_result', call_id: id, content: { text: JSON.stringify({ handles: [`worker:${id}`] }) } },
    ]),
  ];
  session.snapshot = async () => ({ history, sync: {}, state: { flags: [], todos: [], active_plan: 'Plan' }, turnInFlight: false });
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(conversation.editContext('first').row, undefined);
  assert.equal(conversation.editContext('next').row.text, 'Next step');
  const info = conversation.editContext('edit', 'worker:b');
  assert.equal(info.prompt, 'Task b');
  assert.equal(info.plan, true);
  assert.equal(conversation.editContext('edit', 'other').prompt, undefined);
  conversation.revealEdit('edit', 'worker:b', true);
  assert.equal(messages.at(-1).id, info.row.id);
});

function preview(messages) {
  let parts = [];
  const stream = previewStream(next => { parts = next; });
  for (const message of messages) {
    if (message.type === 'stream' && !message.handle) stream.append(message.group, message.part);
    if (message.type === 'snapshot') stream.retire(message.streamGroup);
  }
  paint();
  return parts.map(({ kind, text }) => ({ kind, text }));
}

const frames = new Map();
let frameId = 0;
function paint() {
  for (const callback of frames.values()) callback();
  frames.clear();
}
function mockFrames(t) {
  globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  t.after(() => {
    frames.clear();
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
}

test('stream bursts render once per frame and committed previews never reappear', t => {
  mockFrames(t);
  const published = [];
  const stream = previewStream(parts => published.push(parts));
  for (const text of ['One', ' two', ' three']) stream.append(1, { kind: 'text', text });
  paint();
  assert.deepEqual(published, [[{ group: 1, kind: 'text', text: 'One two three' }]]);
  stream.append(1, { kind: 'text', text: ' four' });
  stream.append(2, { kind: 'thought', text: 'Next' });
  stream.retire(2);
  paint();
  assert.equal(published[0][0].text, 'One two three');
  assert.deepEqual(published.slice(1), [[{ group: 2, kind: 'thought', text: 'Next' }]]);
  stream.append(2, { kind: 'text', text: 'pending' });
  stream.clear();
  paint();
  assert.deepEqual(published.at(-1), []);
});

test('a slow tool handoff keeps the previous text until history replaces it, without losing the next response', async t => {
  mockFrames(t);
  const session = source('slow');
  let next = session.stream;
  session.nextEvent = () => next.promise;
  session.detach = () => next.resolve(null);
  const emit = async event => {
    next.resolve({ session_id: session.id, event: { prompt_id: 'turn', ...event } });
    next = Promise.withResolvers();
    await tick();
  };
  const snapshot = history => ({ history, sync: {}, state: {}, turnInFlight: true });
  session.snapshot = async () => snapshot([]);
  const { webview, messages } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  const first = { kind: 'text', text: 'Checking files.' };
  const second = { kind: 'text', text: 'Next step.' };
  const delta = text => emit({ type: 'content_block_delta', delta: { type: 'text', text } });
  await delta('Checking ');
  await delta('files.');
  const slow = Promise.withResolvers();
  session.snapshot = () => slow.promise;
  await emit({ type: 'tool_call', call_id: 'a', name: 'glob' });
  assert.deepEqual(preview(messages), [first]);
  await delta(second.text);
  assert.deepEqual(preview(messages), [first, second]);
  slow.resolve(snapshot([]));
  await tick();
  assert.deepEqual(preview(messages), [first, second]);
  const committed = { type: 'assistant', blocks: [
    { type: 'text', text: first.text }, { type: 'tool_use', id: 'a', name: 'glob' },
  ] };
  session.snapshot = async () => snapshot([committed]);
  await emit({ type: 'tool_result', call_id: 'a' });
  assert.deepEqual(preview(messages), [second]);
  assert.equal(replay(messages.filter(m => m.type === 'snapshot')).messages[0].text, first.text);
  const final = Promise.withResolvers();
  session.snapshot = () => final.promise;
  await emit({ type: 'message_complete' });
  assert.deepEqual(preview(messages), [second]);
  final.resolve(snapshot([committed, { type: 'assistant', blocks: [{ type: 'text', text: second.text }] }]));
  await tick();
  assert.deepEqual(preview(messages), []);
  assert.equal(replay(messages.filter(m => m.type === 'snapshot')).messages.at(-1).text, second.text);
});

test('one turn with multiple text/tool cycles leaves only the current thought streaming', async t => {
  mockFrames(t);
  const session = source('multi-step');
  const events = [];
  session.nextEvent = async () => events.shift() ?? session.stream.promise;
  const history = [];
  session.snapshot = async () => ({
    history, sync: {}, state: { flags: [], todos: [] }, turnInFlight: true,
  });
  const emit = (type, fields = {}) => events.push({
    session_id: session.id, event: { type, prompt_id: 'turn', ...fields },
  });
  emit('message_start');
  for (const [id, text] of [['a', 'Checking files.'], ['b', 'Running tests.']]) {
    emit('content_block_delta', { block_index: 0, delta: { type: 'text', text } });
    emit('content_block_stop', { block_index: 0 });
    emit('tool_call', { call_id: id, name: 'glob' });
    emit('tool_result', { call_id: id });
    history.push({ type: 'assistant', blocks: [{ type: 'text', text }, { type: 'tool_use', name: 'glob', id }] },
      { type: 'tool_result', call_id: id, content: 'done' });
  }
  emit('content_block_delta', { block_index: 0, delta: { type: 'thinking', text: 'Next step' } });
  emit('tool_call', { subagent_handle: 'worker', call_id: 'c', name: 'glob' });
  const { webview, messages } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  const packets = messages.filter(m => m.type === 'snapshot');
  const rows = replay(packets).messages;
  assert.deepEqual(rows.filter(m => m.kind === 'assistant').map(m => m.text), ['Checking files.', 'Running tests.']);
  assert.deepEqual(preview(messages), [{ kind: 'thought', text: 'Next step' }]);
});

test('long transcripts reuse stable rows, replace completed calls and resync after dropped updates', async t => {
  const session = source('long');
  const { webview, messages } = panel(t, session);
  const history = Array.from({ length: 500 }, (_, i) => ({ type: 'user', content: `prompt ${i}` }));
  history.push({ type: 'assistant', blocks: [{ type: 'tool_use', id: 'call', name: 'file_read', input: {} }] });
  history[499] = { type: 'turn_outcome_v1', outcome: 'completed', prompt_id: 'previous', ended_at: 'then' };
  const requests = [];
  session.snapshot = async (revision, total, completed) => {
    requests.push([revision, total]);
    if (revision) assert.deepEqual(completed, { offset: 499, promptId: 'previous', endedAt: 'then' });
    const historyOffset = completed && history.length > total ? completed.offset : 0;
    return { historyRevision: String(history.length),
      historyOffset, history: revision === String(history.length) && total === history.length ? null : history.slice(historyOffset),
      sync: {}, state: { flags: [], todos: [] }, turnInFlight: true };
  };
  const packets = () => messages.filter(m => m.type === 'snapshot');
  webview.receive({ type: 'ready' });
  await tick();
  const first = packets()[0];
  assert.equal(first.session.messages.at(-1).status, 'Running');
  webview.receive({ type: 'cancel' });
  await tick();
  assert.deepEqual(requests.at(-1), ['501', 501]);
  assert.equal(packets().at(-1).session.messages.length, 0);
  history.push({ type: 'tool_result', call_id: 'call', content: 'done' });
  webview.receive({ type: 'cancel' });
  await tick();
  const update = packets().at(-1);
  assert.equal(update.keep, 499);
  assert.equal(update.session.messages.length, 1);
  const updated = replay(packets());
  assert.equal(updated.messages[0], first.session.messages[0]);
  assert.equal(updated.messages.at(-1).status, 'Completed');
  webview.receive({ type: 'cancel' });
  await tick();
  assert.deepEqual(requests.at(-1), ['502', 502]);
  assert.equal(restoreSnapshot(update, first.session, first.sequence), undefined);
  webview.receive({ type: 'resync' });
  assert.deepEqual(replay([packets().at(-1)]), updated);
  history.splice(4);
  webview.receive({ type: 'cancel' });
  await tick();
  assert.equal(replay(packets()).messages.length, 4);
});

test('unreadable events do not disconnect a healthy session or hide later output', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const session = source('partial');
  const events = [null, { type: 'tool_call', subagent_handle: {}, name: 'private' },
    { type: 'content_block_delta', delta: { type: 'text', text: 'still streaming' } }];
  session.nextEvent = async () => events.length
    ? { session_id: session.id, event: events.shift() } : session.stream.promise;
  const { webview, messages } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  assert.ok(messages.some(m => m.type === 'stream' && m.part?.text === 'still streaming'));
  assert.ok(!messages.some(m => m.type === 'disconnected'));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
});

test('a stream gap replaces stale history, refreshes approvals and keeps draft files', async t => {
  const old = source('stale');
  const current = source('caught up');
  const stale = Promise.withResolvers();
  old.snapshot = () => stale.promise;
  const { webview, messages } = panel(t, old);
  const attempts = [];
  native.reconnectSession = async (...args) => { attempts.push(args); return current; };
  webview.receive({ type: 'ready' });
  webview.receive({ type: 'attachFiles', files: [{ name: 'draft.txt', bytes: new ArrayBuffer(1) }] });
  old.stream.resolve({ session_id: old.id, event: { type: 'stream_discontinuity' } });
  await tick();
  assert.deepEqual(attempts, [['/project', old.id]]);
  assert.ok(old.detached);
  assert.ok(messages.some(m => m.type === 'disconnected' && m.retrying));
  assert.ok(messages.some(m => m.type === 'pending'));
  assert.ok(messages.some(m => m.type === 'settings'));
  stale.resolve(await source('stale').snapshot());
  await tick();
  const snapshots = messages.filter(m => m.type === 'snapshot');
  assert.equal(replay(snapshots).messages[0].text, 'caught up');
  assert.ok(!snapshots.some(m => m.session.title === 'stale'));
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(messages.filter(m => m.type === 'attachments').at(-1).files[0].name, 'draft.txt');
  current.stream.resolve({ session_id: current.id, event: { type: 'stream_discontinuity' } });
  await tick();
  assert.ok(current.detached);
});

test('withdraw & edit restores the original parts even if dequeue arrives before the receipt', async t => {
  const session = source('editing');
  const id = '01a28231-7ce6-7823-bd30-3522517f916e';
  const turn = { prompt_id: '01a28231-7cd1-7912-b568-fd8931a59588' };
  const queue = { revision: '7', items: [{ queue_item_id: id, content_preview: 'short', image_count: 1 }] };
  session.snapshot = async () => ({
    sync: { turn, queue, daemon_epoch: 'epoch', actions: { can_dequeue_newest: true } },
    state: { flags: [], todos: [] }, history: [], turnInFlight: true,
  });
  const { webview, draft, messages } = panel(t, session);
  webview.receive({ type: 'ready' });
  await tick();
  const post = webview.postMessage;
  function request(message, expected) {
    return new Promise((resolve, reject) => {
      webview.postMessage = response => {
        if (response.type === expected) resolve(response);
        else if (response.type === 'error') reject(Error(response.message));
        return post(response);
      };
      webview.receive(message);
    });
  }
  const sends = [];
  session.sendMessage = async (text, images) => {
    sends.push({ text, images });
    return sends.length === 1 ? id : undefined;
  };
  draft.attachments.add([{ name: 'photo.png', bytes: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]).buffer }]);
  draft.attach({ path: '/project/file', text: 'unsaved selection', dirty: true,
    startLine: 1, startColumn: 1, endLine: 1, endColumn: 12, language: 'text' });
  await request({ type: 'send', content: '//original', files: [1], context: [1] }, 'sent');
  assert.deepEqual(sends[0].images, [{ media_type: 'image/png', data: 'iVBORw0KGgo=' }]);
  session.withdrawNewest = async revision => {
    assert.equal(revision, '7');
    assert.ok(draft.queued.delete(id));
    return { id, content: sends[0].text, images: sends[0].images };
  };
  const withdraw = { type: 'withdraw', newest: id, revision: '7' };
  await request({ ...withdraw, revision: '6' }, 'error');
  assert.ok(draft.queued.has(id));
  const result = await request(withdraw, 'withdrawn');
  assert.equal(result.content, '//original');
  const files = messages.findLast(m => m.type === 'attachments').files;
  const excerpts = messages.findLast(m => m.type === 'context').excerpts;
  assert.deepEqual(files.map(file => file.name), ['photo.png']);
  assert.deepEqual(excerpts.map(part => part.text), ['unsaved selection']);
  assert.equal(sends.length, 1);
  await request({ type: 'send', content: '//revised', files: [files[0].id], context: [excerpts[0].id] }, 'sent');
  assert.deepEqual(sends[1], { text: sends[0].text.replace('/original', '/revised'), images: sends[0].images });
});

test('a daemon restart offers only undrained drafts from this tab, including attachments', async t => {
  const old = source('old');
  const current = source('new');
  for (const [session, epoch] of [[old, 'before'], [current, 'after']]) {
    session.snapshot = async () => ({
      sync: { daemon_epoch: epoch }, state: { flags: [], todos: [] }, history: [], turnInFlight: true,
    });
  }
  const end = Promise.withResolvers();
  let first = true;
  old.nextEvent = () => {
    if (!first) return end.promise;
    first = false;
    return old.stream.promise;
  };
  native.reconnectSession = async () => current;
  const { webview, messages, draft, dir } = panel(t, old);
  webview.receive({ type: 'ready' });
  await tick();
  const sends = [];
  old.sendMessage = async content => {
    sends.push(content);
    return `item-${sends.length}`;
  };
  const post = webview.postMessage;
  async function submit(content, files, context) {
    const sent = Promise.withResolvers();
    webview.postMessage = message => {
      post(message);
      if (message.type === 'sent') sent.resolve();
      if (message.type === 'error') sent.reject(Error(message.message));
    };
    webview.receive({ type: 'send', content, files, context });
    await sent.promise;
  }
  await submit('already drained', [], []);
  const image = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  draft.attachments.add([{ name: 'photo.png', bytes: image.buffer }]);
  draft.attach({ path: '/project/file', text: 'unsaved selection', dirty: true,
    startLine: 1, startColumn: 1, endLine: 1, endColumn: 12, language: 'text' });
  await submit('//literal', [1], [1]);
  const persisted = new Draft(dir, '/project', old.id, draft.recoveryKey);
  await persisted.restore();
  assert.equal(persisted.queued.get('item-2').text, '//literal');
  assert.equal(persisted.attachments.size, 0);
  assert.equal(persisted.excerpts.size, 0);
  old.stream.resolve({ session_id: old.id,
    event: { type: 'pending_turn_input_drained', item_ids: ['item-1'] } });
  await tick();
  const view = () => replay(messages.filter(m => m.type === 'snapshot'));
  assert.deepEqual(view().interruptedQueue, []);
  end.resolve(null);
  await tick();
  assert.deepEqual(view().interruptedQueue, [{ id: 'item-2', preview: '//literal' }]);
  webview.receive({ type: 'restoreQueued', id: 'item-2' });
  assert.equal(messages.find(m => m.type === 'recalled').text, '//literal');
  assert.equal([...draft.excerpts.values()][0].text, 'unsaved selection');
  assert.deepEqual(draft.attachments.draftFiles()[0].bytes, Buffer.from(image));
  assert.deepEqual(view().interruptedQueue, []);
  assert.equal(sends.length, 2);
});

test('a failed initial snapshot recovers even if the event stream stays open', async t => {
  const old = source('stale');
  old.snapshot = async () => { throw Error('lost response'); };
  native.reconnectSession = async () => source('recovered');
  const { webview, messages } = panel(t, old);
  webview.receive({ type: 'ready' });
  await tick();
  assert.ok(old.detached);
  assert.equal(replay(messages.filter(m => m.type === 'snapshot')).messages[0].text, 'recovered');
});

test('explicit resume honours the daemon shutdown guard once and closing cancels the wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const attempts = [];
  native.attachSession = async (project, id) => {
    attempts.push([project, id]);
    return { retryAfterMs: 5000 };
  };
  const closed = assert.rejects(resumeSession('/project', 'closed', controller.signal), { name: 'AbortError' });
  const open = assert.rejects(resumeSession('/project', 'open'), /shutting down/);
  await tick();
  controller.abort();
  await closed;
  t.mock.timers.tick(4999);
  await tick();
  assert.equal(attempts.length, 2);
  t.mock.timers.tick(1);
  await open;
  assert.deepEqual(attempts, [['/project', 'closed'], ['/project', 'open'], ['/project', 'open']]);
});

test('restoring a stopped session keeps the draft and only resumes on explicit request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  native.reconnectSession = async () => { throw Error('not running'); };
  const resumed = source('recovered');
  native.attachSession = async (...args) => {
    requests.push(args);
    if (requests.length === 1) throw Error('startup failed');
    return resumed;
  };
  const { webview, messages, draft } = panel(t, resumed.id);
  draft.attach({ path: '/project/file', text: 'unsaved selection' });
  webview.receive({ type: 'ready' });
  await tick();
  assert.ok(messages.some(m => m.type === 'disconnected' && m.retrying));
  for (let i = 0; i < 10 && messages.at(-1).retrying; i++) {
    t.mock.timers.tick(60_000);
    await tick();
  }
  assert.deepEqual(messages.at(-1), { type: 'disconnected', retrying: false });
  assert.deepEqual(requests, []);
  webview.receive({ type: 'resume' });
  webview.receive({ type: 'resume' });
  await tick();
  assert.equal(requests.length, 1);
  assert.deepEqual(messages.at(-1), { type: 'disconnected', retrying: false });
  webview.receive({ type: 'ready' });
  assert.equal(messages.filter(m => m.type === 'context').at(-1).excerpts[0].text, 'unsaved selection');
  webview.receive({ type: 'resume' });
  await tick();
  assert.deepEqual(requests[1], ['/project', resumed.id]);
  assert.equal(replay(messages.filter(m => m.type === 'snapshot')).messages[0].text, 'recovered');
  assert.ok(messages.some(m => m.type === 'pending'));
});

test('retries stop, manual retry is single-flight and closing the tab releases a late connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = source('old');
  const { webview, messages, conversation } = panel(t, old);
  let attempts = 0;
  native.reconnectSession = async () => { attempts++; throw Error('not running'); };
  old.stream.resolve(null);
  await tick();
  assert.equal(attempts, 1);
  for (const delay of [500, 1000, 2000, 4000, 8000, 16_000, 30_000]) {
    const before = attempts;
    t.mock.timers.tick(delay - 1);
    await tick();
    assert.equal(attempts, before);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(attempts, before + 1);
  }
  assert.deepEqual(messages.at(-1), { type: 'disconnected', retrying: false });
  const late = Promise.withResolvers();
  let manual = 0;
  native.reconnectSession = () => { manual++; return late.promise; };
  webview.receive({ type: 'reconnect' });
  webview.receive({ type: 'reconnect' });
  assert.equal(manual, 1);
  conversation.dispose();
  const candidate = source('late');
  late.resolve(candidate);
  await tick();
  assert.ok(candidate.detached);
  assert.ok(!messages.some(m => m.type === 'snapshot'));
});
