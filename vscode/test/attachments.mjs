import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Attachments } from '../dist/attachments.js';
import { Draft } from '../dist/draft.js';
import { attachmentPreview, checkedAttachment, presentAttachments } from '../dist/stagedFiles.js';
import { maxAttachments, maxFileImageBytes } from '../dist/protocol.js';

test('draft recovery is scoped to the restored tab and keeps unsaved bytes outside the session', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'polytoken-drafts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const draft = new Draft(dir, '/project', 'session');
  const excerpt = { path: '/project/file.ts', dirty: true, text: 'unsaved selection', language: 'ts',
    startLine: 1, startColumn: 2, endLine: 3, endColumn: 4 };
  draft.attach(excerpt);
  const bytes = new TextEncoder().encode('private attachment').buffer;
  draft.attachments.add([{ name: 'private.pdf', bytes }]);
  await draft.save();
  const key = draft.recoveryKey;
  const [backup] = await readdir(dir);
  const encrypted = await readFile(path.join(dir, backup));
  assert.equal((await stat(path.join(dir, backup))).mode & 0o077, 0);
  for (const value of [key, excerpt.text, 'private.pdf', 'private attachment']) assert.ok(!encrypted.includes(value));
  await assert.rejects(new Draft(dir, '/project', 'session').restore());
  await assert.rejects(new Draft(dir, '/project', 'other', key).restore());
  await assert.rejects(new Draft(dir, '/elsewhere', 'session', key).restore());
  const restored = new Draft(dir, '/project', 'session', key);
  await restored.restore();
  assert.deepEqual([...restored.excerpts.values()], [excerpt]);
  assert.deepEqual(restored.attachments.draftFiles(), [{ name: 'private.pdf', bytes: Buffer.from(bytes) }]);
  encrypted[encrypted.length - 1] ^= 1;
  await writeFile(path.join(dir, backup), encrypted);
  await assert.rejects(new Draft(dir, '/project', 'session', key).restore());
  restored.excerpts.clear();
  const earlier = restored.save();
  restored.attachments.remove(restored.attachments.list()[0].id);
  await Promise.all([earlier, restored.save()]);
  assert.equal(restored.recoveryKey, undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('private file copies stay inside the session and cancelled attachments never reach disk', async t => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'polytoken-attachments-'));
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

test('inline images share the JSON limit with the escaped prompt; PDFs and overflow images retain their bytes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'polytoken-attachments-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new Attachments();
  const jpeg = new Uint8Array(730 * 1024);
  jpeg.set([255, 216, 255]);
  const pdf = new TextEncoder().encode('%PDF-1.7\n');
  files.add([
    { name: 'cat.jpg', bytes: jpeg.buffer },
    { name: 'cat.png', bytes: jpeg.buffer },
    { name: 'a'.repeat(230) + '.pdf', bytes: pdf.buffer },
  ]);
  const prompt = '"'.repeat(96 * 1024);
  const { images, paths, content } = await files.prepare(files.list().map(file => file.id), dir, prompt);
  assert.equal(images.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify({ content, images })) < 2 * 1024 * 1024);
  assert.ok(content.startsWith(prompt));
  assert.equal(path.extname(paths[0]), '.jpeg');
  assert.deepEqual(await readFile(paths[0]), Buffer.from(jpeg));
  assert.equal(path.extname(paths[1]), '.pdf');
  assert.deepEqual(await readFile(paths[1]), Buffer.from(pdf));
  const user = { kind: 'user', text: content };
  const tool = { kind: 'tool', brief: paths[0], locations: [{ path: paths[0] }] };
  const allowed = presentAttachments([user, tool], await realpath(dir));
  assert.equal(user.text, content);
  assert.equal(user.staged.caption, prompt);
  assert.deepEqual(user.staged.files.map(file => file.image), [true, false]);
  assert.equal(tool.brief, 'cat.jpeg');
  assert.equal(tool.locations[0].path, paths[0]);
  assert.equal(await attachmentPreview(paths[0], allowed), `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`);
  assert.equal((await checkedAttachment(paths[1], allowed)).size, pdf.length);
  await rm(paths[0]);
  await symlink(paths[1], paths[0]);
  await assert.rejects(attachmentPreview(paths[0], allowed));
  await assert.rejects(checkedAttachment(paths[0], allowed));
});

test('only complete attachment suffixes for the current session become clickable', () => {
  const directory = path.resolve('session');
  const file = path.join(directory, 'attachment-xAaB32', 'report.pdf');
  const text = `Attached file on the session host: ${JSON.stringify(file)}`;
  const legacy = { kind: 'user', text };
  assert.deepEqual([...presentAttachments([legacy], directory)], [file]);
  assert.equal(legacy.staged.caption, '');
  const foreign = `Attached file on the session host: ${JSON.stringify(path.join(directory + '-other', 'attachment-xAaB32', 'report.pdf'))}`;
  for (const value of [`quote: ${text}`, `${text}\nextra text`, foreign, text.replace('report.pdf', '..')]) {
    const user = { kind: 'user', text: value };
    assert.equal(presentAttachments([user], directory).size, 0);
    assert.equal(user.staged, undefined);
  }
});

test('oversized host images require a matching resized copy before staging', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'polytoken-attachments-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new Attachments();
  const original = new Uint8Array(maxFileImageBytes + 1);
  original.set([255, 216, 255]);
  files.add([{ name: 'photo.jpg', bytes: original.buffer }]);
  const [{ id }] = files.list();
  await assert.rejects(files.prepare([id], dir), /resize/);
  assert.deepEqual(await readdir(dir), []);
  const bytes = new TextEncoder().encode('RIFF1234WEBP').buffer;
  const { paths, content } = await files.prepare([id], dir, '', [{ id, bytes }]);
  assert.equal(path.extname(paths[0]), '.webp');
  assert.deepEqual(await readFile(paths[0]), Buffer.from(bytes));
  assert.ok(content.includes(JSON.stringify(paths[0])));
});
