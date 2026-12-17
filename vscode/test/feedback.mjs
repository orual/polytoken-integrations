import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';
import { parseCommand } from '../dist/commands.js';

const copied = [], submitted = [], reviews = [];
let confirm = false;
const vscode = {
  version: '1.105.0',
  UIKind: { Web: 2 },
  extensions: { getExtension: () => ({ packageJSON: { version: '0.1.2' } }) },
  env: {
    remoteName: 'private-host', uiKind: 2,
    clipboard: { writeText: text => copied.push(text) },
  },
  window: {
    showWarningMessage: (_title, options, action) => {
      assert.equal(options.modal, true);
      reviews.push(options.detail);
      return confirm ? action : undefined;
    },
  },
};
const load = Module._load;
let feedback;
try {
  Module._load = function (id, ...args) {
    return id === 'vscode' ? vscode : load.call(this, id, ...args);
  };
  feedback = createRequire(import.meta.url)('../dist/feedback.js');
} finally {
  Module._load = load;
}

test('diagnostics allowlist environment details and counts, even with a disconnected daemon', async () => {
  assert.throws(() => parseCommand('/diagnostics private'));
  const snapshot = { status: 'idle', id: 'private', projectPath: '/private', model: 'private',
    messages: [{ text: 'private' }], queue: { items: [{ preview: 'private' }] }, notificationCount: 0 };
  const session = {
    inspect: async () => '{"version":"0.10.3"}',
    diagnostics: async () => JSON.stringify({ providers: { private: 2 }, notices: [{ message: 'private' }],
      servers: [{ server_name: 'private', status: 'connected' }] }),
  };
  const summary = await feedback.diagnosticSummary(session, snapshot);
  assert.match(summary, /0\.10\.3/);
  assert.match(summary, /1\/1 connected/);
  assert.doesNotMatch(summary, /private/);
  const fail = async () => { throw Error('private'); };
  const offline = await feedback.diagnosticSummary({ inspect: fail, diagnostics: fail }, { ...snapshot, status: 'disconnected' });
  assert.match(offline, /disconnected/);
  assert.doesNotMatch(offline, /private/);
});

test('copy stays local and upstream receives only explicitly confirmed text', async () => {
  const { args } = parseCommand('/feedback private\nsecond line');
  const session = { reportFeedback: text => submitted.push(text) };
  await feedback.shareReport(session, 'copy', args);
  assert.deepEqual(copied, [args]);
  assert.deepEqual(reviews, []);
  await feedback.shareReport(session, 'upstream', args);
  assert.deepEqual(reviews, [args]);
  assert.deepEqual(submitted, []);
  confirm = true;
  await feedback.shareReport(session, 'upstream', args);
  assert.deepEqual(submitted, [reviews[1]]);
  assert.equal(submitted[0], args);
});
