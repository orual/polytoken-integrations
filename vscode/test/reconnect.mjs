import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

const noop = () => {};
const vscode = {
  Disposable: { from: () => ({ dispose: noop }) },
  workspace: { onDidSaveTextDocument: noop, onDidChangeConfiguration: noop, getConfiguration: () => ({ get: noop }) },
  authentication: { onDidChangeSessions: noop },
  Uri: { joinPath: () => '' }, env: {}, UIKind: { Web: 2 },
};
const native = {};
const load = Module._load;
let Conversation;
try {
  Module._load = function (id, ...args) {
    if (id === 'vscode') return vscode;
    if (id === '../native/polytoken.node') return native;
    return load.call(this, id, ...args);
  };
  ({ Conversation } = createRequire(import.meta.url)('../dist/conversation.js'));
} finally {
  Module._load = load;
}

function source(title) {
  const stream = Promise.withResolvers();
  return {
    id: 'example', stream,
    nextEvent: () => stream.promise,
    detach() { this.detached = true; stream.resolve(null); },
    snapshot: async () => JSON.stringify({
      sync: {}, state: { session_title: title, flags: [], todos: [] },
      history: [{ type: 'user', content: title }], turnInFlight: false,
    }),
    diagnostics: async () => '{"providers":{},"servers":[],"notices":[]}',
    settings: async () => '{}',
    pendingPermissions: async () => '[]',
  };
}

function panel(t, session) {
  const messages = [];
  const webview = { asWebviewUri: noop, postMessage: message => messages.push(message),
    onDidReceiveMessage(listener) { this.receive = listener; } };
  const conversation = new Conversation({}, { webview, visible: false, onDidChangeViewState: noop },
    '/project', session, noop, {}, { onDidChangeNotes: noop },
    { onDidChangeTreeData: noop, statusFor: () => ({ count: 0, submitting: false }) }, { directory: noop });
  t.after(() => conversation.dispose());
  return { messages, webview, conversation };
}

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
  old.stream.resolve(JSON.stringify({ session_id: old.id, event: { type: 'stream_discontinuity' } }));
  await tick();
  assert.deepEqual(attempts, [['/project', old.id]]);
  assert.ok(old.detached);
  assert.ok(messages.some(m => m.type === 'disconnected' && m.retrying));
  assert.ok(messages.some(m => m.type === 'pending'));
  assert.ok(messages.some(m => m.type === 'settings'));
  stale.resolve(await source('stale').snapshot());
  await tick();
  const snapshots = messages.filter(m => m.type === 'snapshot');
  assert.equal(snapshots.at(-1).session.messages[0].text, 'caught up');
  assert.ok(!snapshots.some(m => m.session.title === 'stale'));
  webview.receive({ type: 'ready' });
  await tick();
  assert.equal(messages.filter(m => m.type === 'attachments').at(-1).files[0].name, 'draft.txt');
  current.stream.resolve(JSON.stringify({ session_id: current.id, event: { type: 'stream_discontinuity' } }));
  await tick();
  assert.ok(current.detached);
});

test('retries stop, manual retry is single-flight and closing the tab releases a late connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = source('old');
  const { webview, messages, conversation } = panel(t, old);
  let attempts = 0;
  native.reconnectSession = async () => { attempts++; throw Error('not running'); };
  old.stream.resolve(null);
  await tick();
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(60_000);
    await tick();
  }
  assert.ok(attempts > 1 && attempts < 10);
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
