import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('lost prompt receipts are ambiguous and detaching releases a blocked shell', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'polytoken-transport-'));
  const path = process.env.PATH;
  const shellStarted = Promise.withResolvers();
  const prompts = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') return res.end('{"session_id":"fixture"}');
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.write(':\n\n');
    }
    if (req.url === '/sync') return res.end('{"version":1}');
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/prompt') {
      prompts.push(JSON.parse(body).content);
      return res.destroy();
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
    await assert.rejects(session.sendMessage('only once', '[]'), /Delivery unknown/);
    assert.deepEqual(prompts, ['only once']);
    const shell = session.localShell('long command', false);
    await shellStarted.promise;
    session.detach();
    await assert.rejects(shell, /may still be running/);
  } finally {
    session.detach();
  }
});
