import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Attachments } from '../dist/attachments.js';
import { maxAttachments } from '../dist/protocol.js';

test('private file copies stay inside the session and cancelled attachments never reach disk', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'polytoken-attachments-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attachments = new Attachments();
  const file = { name: '../../same name.bin', bytes: new Uint8Array([10, 0, 255]).buffer };
  attachments.add([file, file, file]);
  const [first, second, removed] = attachments.list();
  attachments.remove(removed.id);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(attachments.prepare([first.id]), /session directory/);
  const ids = [second.id, first.id];
  const { paths, images } = await attachments.prepare(ids, dir);
  assert.equal(images.length, 0);
  assert.equal(new Set(paths).size, 2);
  for (const name of paths) {
    assert.equal(path.dirname(path.dirname(name)), dir);
    assert.deepEqual(await readFile(name), Buffer.from(file.bytes));
    assert.equal((await stat(name)).mode & 0o077, 0);
  }
  assert.deepEqual((await attachments.prepare(ids, dir)).paths, paths);
  assert.equal((await readdir(dir)).length, 2);
});

test('image bytes survive preview, send and withdrawal without depending on a local path', async () => {
  const files = new Attachments();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const file = { name: 'clipboard', bytes: Uint8Array.from(Buffer.from(png, 'base64')).buffer };
  files.add([file]);
  const [image] = files.list();
  assert.equal(image.preview, `data:image/png;base64,${png}`);
  assert.throws(() => files.add(Array(maxAttachments).fill(file)));
  assert.equal(files.size, 1);
  const { images, paths } = await files.prepare([image.id]);
  assert.deepEqual(paths, []);
  assert.deepEqual(images, [{ media_type: 'image/png', data: png }]);
  files.remove(image.id);
  await assert.rejects(files.prepare([image.id]), /changed/);
  files.restoreImages(images);
  assert.equal(files.list()[0].preview, image.preview);
});
