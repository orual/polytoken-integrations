import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('only a recent daemon exit returns a structured retry delay', async t => {
  const root = await mkdtemp(join(tmpdir(), 'polytoken-retry-'));
  const path = process.env.PATH;
  t.after(async () => {
    process.env.PATH = path;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'sessions.json'), JSON.stringify(['recent', 'other'].map(session_id => ({
    session_id, project_path: root, has_metadata: true, is_live: false, last_activity_at: 'now',
  }))));
  await writeFile(join(root, 'polytoken'), `#!/bin/sh
if [ "$1" = sessions ]; then exec cat "\${0%/*}/sessions.json"; fi
if [ "$4" = recent ]; then echo '(retry_hint=recent_daemon_exit)' >&2; fi
exit 1
`, { mode: 0o700 });
  process.env.PATH = `${root}:${path}`;
  const native = createRequire(import.meta.url)('../native/polytoken.node');
  assert.deepEqual(await native.attachSession(root, 'recent'), { retryAfterMs: 5000 });
  await assert.rejects(native.attachSession(root, 'other'), /Could not resume/);
});

test('lost prompt receipts, operation replay and detaching a blocked shell', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'polytoken-transport-'));
  const path = process.env.PATH;
  const shellStarted = Promise.withResolvers();
  const prompts = [];
  const sync = { version: 1, daemon_epoch: 'epoch' };
  const offsets = [];
  const limits = [];
  const history = Array.from({ length: 300 }, (_, i) => ({ type: 'user', content: `row ${i}` }));
  const turn = { offset: 290, promptId: 'finished', endedAt: '2026-09-01T13:00:00Z' };
  history[turn.offset] = { type: 'turn_outcome_v1', outcome: 'completed', prompt_id: turn.promptId, ended_at: turn.endedAt };
  let syncReads = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') return res.end('{"session_id":"fixture"}');
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.write('data: {"session_id":"fixture","event":{"type":"fixture","__proto__":{"marker":"preserved"},"constructor":"","empty":[],"optional":null}}\n\n');
    }
    if (req.url === '/sync') {
      syncReads++;
      return res.end(JSON.stringify(sync));
    }
    if (req.url === '/state') return res.end('{}');
    if (req.url.startsWith('/history?')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const offset = Number(params.get('offset'));
      const limit = Number(params.get('limit'));
      offsets.push(offset);
      limits.push(limit);
      return res.end(JSON.stringify({ session_id: 'fixture', history_revision: history.length, offset,
        total_projected_items: history.length, items: history.slice(offset, offset + limit) }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/prompt') {
      const { content, operation_context } = JSON.parse(body);
      prompts.push(body);
      if (content === 'rejected') return res.writeHead(422).end();
      if (prompts.at(-2) !== body) {
        if (content === 'truncated') {
          res.writeHead(202, { 'content-length': 100, connection: 'close' });
          return res.end('{');
        }
        return res.destroy();
      }
      if (content === 'expired') return res.writeHead(409).end();
      if (content === 'lost twice') return res.destroy();
      res.writeHead(202).end(JSON.stringify({
        session_id: 'fixture', prompt_id: 'accepted', queued_item: content === 'queued' ? { id: 'item' } : null,
        operation_result: {
          daemon_epoch: 'epoch', window_id: 'window', status: 'completed',
          operation: content === 'mismatch' ? 'unrelated' : operation_context?.operation,
        },
      }));
      return;
    }
    if (req.url === '/local-shell') return shellStarted.resolve();
    res.writeHead(404).end();
  });
  t.after(async () => {
    process.env.PATH = path;
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const credential = join(root, 'credential');
  await writeFile(credential, JSON.stringify({
    version: 1, kind: 'polytoken-daemon-credential', token: 'fixture',
  }), { mode: 0o600 });
  await writeFile(join(root, 'sessions.json'), JSON.stringify([{
    session_id: 'fixture', project_path: root, port: server.address().port, credential_file_path: credential,
  }]));
  await writeFile(join(root, 'polytoken'), '#!/bin/sh\ncat "${0%/*}/sessions.json"\n', { mode: 0o700 });
  process.env.PATH = `${root}:${path}`;
  const native = createRequire(import.meta.url)('../native/polytoken.node');
  const session = await native.reconnectSession(root, 'fixture');
  try {
    const envelope = await session.nextEvent();
    assert.equal(envelope.session_id, 'fixture');
    assert.equal(envelope.event.type, 'fixture');
    assert.equal(Object.hasOwn(envelope.event, '__proto__'), true);
    assert.deepEqual(envelope.event.__proto__, { marker: 'preserved' });
    assert.equal(Object.getPrototypeOf(envelope.event), Object.prototype);
    assert.equal(envelope.event.constructor, '');
    assert.deepEqual(envelope.event.empty, []);
    assert.equal(envelope.event.optional, null);
    await assert.rejects(session.sendMessage('only once', []), /Delivery unknown/);
    assert.equal(prompts.length, 1);
    sync.operation_window = { window_id: 'window', token: 'signed', expires_at: '2099-01-01T00:00:00Z' };
    await assert.rejects(session.sendMessage('rejected'), /422/);
    assert.equal(prompts.length, 2);
    for (const text of ['queued', 'truncated', 'expired', 'mismatch', 'lost twice']) {
      const before = prompts.length;
      const sending = session.sendMessage(text, [{ media_type: 'image/png', data: 'fixture' }]);
      if (text === 'queued' || text === 'truncated') assert.equal(await sending, text === 'queued' ? 'item' : null);
      else await assert.rejects(sending, /Delivery unknown/);
      assert.equal(prompts.length, before + 2);
      assert.equal(prompts[before], prompts[before + 1]);
      const { operation_context, images } = JSON.parse(prompts[before]);
      assert.ok(operation_context.operation);
      assert.equal(operation_context.window, 'signed');
      assert.deepEqual(images, [{ media_type: 'image/png', data: 'fixture' }]);
    }
    assert.equal(syncReads, 7, 'recovery must not obtain a fresh operation window');
    const initial = await session.snapshot();
    assert.deepEqual(initial.history, history);
    offsets.length = 0;
    limits.length = 0;
    const recent = await session.snapshot(undefined, undefined, undefined, true);
    assert.deepEqual(offsets, [0, 172]);
    assert.deepEqual(limits, [1, 128]);
    assert.equal(recent.historyOffset, 172);
    assert.deepEqual(recent.history, history.slice(-128));
    offsets.length = 0;
    limits.length = 0;
    const previous = await session.historyBefore(recent.historyOffset, recent.historyRevision);
    assert.deepEqual(previous.history, history.slice(44, 172));
    const first = await session.historyBefore(previous.historyOffset, recent.historyRevision);
    assert.deepEqual(first.history, history.slice(0, 44));
    assert.deepEqual(offsets, [44, 0]);
    assert.deepEqual(limits, [128, 44]);
    history.push({ type: 'user', content: 'new turn' });
    assert.equal(await session.historyBefore(recent.historyOffset, recent.historyRevision), null);
    offsets.length = 0;
    const update = await session.snapshot(initial.historyRevision, initial.history.length, turn);
    assert.equal(update.historyOffset, turn.offset);
    assert.deepEqual(update.history, history.slice(turn.offset));
    assert.deepEqual(offsets, [0, turn.offset]);
    history[turn.offset] = { ...history[turn.offset], prompt_id: 'replacement' };
    history.push({ type: 'user', content: 'after rewind' });
    const replacement = await session.snapshot(update.historyRevision, history.length - 1, turn);
    assert.equal(replacement.historyOffset, 0);
    assert.deepEqual(replacement.history, history);
    const shell = session.localShell('long command', false);
    await shellStarted.promise;
    session.detach();
    await assert.rejects(shell, /may still be running/);
  } finally {
    session.detach();
  }
});
