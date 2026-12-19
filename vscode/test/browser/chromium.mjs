import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Use a debugging pipe so the browser doesn't expose a control port.
export async function openPage(t, html, avatar) {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-webview-'));
  let exited;
  t.after(async () => {
    if (exited) {
      chrome.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const page = join(dir, 'session.html');
  await writeFile(page, html);
  const chrome = spawn(process.env.CHROMIUM || 'chromium', [
    '--headless', '--no-first-run', '--disable-background-networking', '--disable-gpu',
    '--remote-debugging-pipe', `--user-data-dir=${dir}`,
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  chrome.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2000); });
  await once(chrome, 'spawn');
  exited = once(chrome, 'close');

  let id = 0;
  let sessionId;
  const pending = new Map();
  const failures = [];
  const loaded = Promise.withResolvers();
  let buffer = '';
  chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
    const messages = (buffer + chunk).split('\0');
    buffer = messages.pop();
    for (const raw of messages) {
      const message = JSON.parse(raw);
      if (message.method === 'Fetch.requestPaused') {
        void call('Fetch.fulfillRequest', {
          requestId: message.params.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }],
          body: avatar.toString('base64'),
        }).catch(error => failures.push(error.message));
      }
      if (message.method === 'Page.loadEventFired') loaded.resolve();
      if (message.method === 'Runtime.exceptionThrown') {
        const { exception, text } = message.params.exceptionDetails;
        failures.push(exception?.description ?? text);
      }
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  async function call(method, params = {}) {
    const request = ++id;
    const response = new Promise(resolve => pending.set(request, resolve));
    chrome.stdio[3].write(JSON.stringify({ id: request, method, params, sessionId }) + '\0');
    const reply = await Promise.race([response, exited]);
    if (Array.isArray(reply)) throw new Error(`Chromium exited: ${stderr}`);
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    if (failures.length) throw new Error(failures.join('\n'));
    return reply.result;
  }
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  ({ sessionId } = await call('Target.attachToTarget', { targetId, flatten: true }));
  await call('Runtime.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: 'https://avatars.githubusercontent.com/*' }] });
  await call('Page.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 680, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: pathToFileURL(page).href });
  await loaded.promise;
  async function evaluate(expression) {
    const { result, exceptionDetails } = await call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  return { call, evaluate, dir };
}
