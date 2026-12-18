import assert from 'node:assert/strict';
import test from 'node:test';
import { transcript } from '../dist/protocol.js';
import { attributionDiff, diffQuote, diffLabel, previewDiff, patchDiff } from '../dist/diff.js';

const preview = {
  summary: 'edited', old_path: 'a.ts', new_path: 'a.ts', omitted_line_count: 3,
  lines: [
    { hunk: { old_start: 5, old_len: 2, new_start: 8, new_len: 2 } },
    { context: 'same' }, { removed: 'old' }, { added: 'new' },
    { hunk: { old_start: 20, old_len: 0, new_start: 23, new_len: 1 } },
    { added: 'last' },
  ],
};

test('native preview numbers each side across hunks and reports truncation', () => {
  const diff = previewDiff(preview, 'file_edit_search_replace', '/work/a.ts');
  assert.equal(diff.files[0].path, '/work/a.ts');
  assert.deepEqual(diff.files[0].lines.slice(1, 4), [
    { kind: 'context', text: 'same', oldLine: 5, newLine: 8 },
    { kind: 'removed', text: 'old', oldLine: 6 },
    { kind: 'added', text: 'new', newLine: 9 },
  ]);
  assert.equal(diff.files[0].lines[5].newLine, 23);
  assert.equal(diffQuote(diff, 0, 0), undefined);
  const removed = diffQuote(diff, 0, 2);
  assert.equal(removed.quote, 'old');
  assert.match(diffLabel(removed.diff), /a\.ts .*removed.*6/);
  assert.match(diffLabel(diffQuote(diff, 0, 3).diff), /a\.ts .*added.*9/);
  assert.ok(diff.note);
  assert.equal(previewDiff({ ...preview, lines: [{ mystery: 'x' }] }, 'file_write'), undefined);
});

test('write previews distinguish new files and overwrites', () => {
  const p = { new_path: 'new', lines: [{ added: 'first' }, { added: 'second' }], omitted_line_count: 0 };
  const created = previewDiff(p, 'file_write');
  assert.deepEqual(created.files[0].lines.map(l => l.newLine), [1, 2]);
  assert.equal(created.note, '');
  const overwrite = previewDiff({ ...p, old_path: 'new' }, 'file_write');
  assert.equal(overwrite.files[0].lines[0].newLine, undefined);
  assert.ok(overwrite.note);
});

test('patch input retains multiple files and never invents line numbers', () => {
  const diff = patchDiff('*** Begin Patch\n*** Update File: a\n@@ fn x\n-old\n+new\n*** Add File: b\n+hello\n*** End Patch');
  assert.deepEqual(diff.files.map(f => f.path), ['a', 'b']);
  assert.deepEqual(diff.files[0].lines[1], { kind: 'removed', text: 'old' });
  assert.equal(diff.files[1].lines[0].text, 'hello');
  assert.equal(diffQuote(diff, 1, 0).diff.line, undefined);
});

test('history projection prefers native previews and preserves failed edit results', () => {
  const history = (name, input, result) => [
    { type: 'assistant', blocks: [{ type: 'tool_use', id: 'x', name, input }] },
    { type: 'tool_result', call_id: 'x', ...result },
  ];
  const tool = transcript(history('file_edit_hashline', { path: 'a.ts', edits: [{ replace: 'x' }] },
    { live_display: { diff_preview: preview }, write_target: '/work/a.ts' }))[0];
  assert.equal(tool.diff.files[0].path, '/work/a.ts');
  assert.equal(tool.editCallId, 'x');
  assert.equal(tool.text, undefined);
  assert.equal(tool.input.some(f => f.label === 'edits'), false);
  const result = { live_display: { diff_preview: {
    new_path: 'a', lines: [{ added: 'first' }], omitted_line_count: 1,
  } } };
  const write = (path, content) => transcript(history('file_write', { path, content }, result))[0];
  const created = write('a', 'first\r\nlast\r\n');
  assert.equal(created.editCallId, 'x');
  assert.equal(created.diff.files[0].lines.length, 1);
  assert.equal(attributionDiff(created.diff).files[0].lines[1].text, 'last');
  assert.equal(attributionDiff(write('a', 'first\nlast\nextra').diff).files[0].lines.length, 1);
  assert.equal(attributionDiff(write('a', 'different\nlast').diff).files[0].lines.length, 1);
  assert.equal(write('other', 'first\nlast').editCallId, undefined);
  const failed = transcript(history('patch_edit', { patch: '*** Add File: a\n+x' },
    { is_error: true, content: 'partially applied' }))[0];
  assert.equal(failed.diff, undefined);
  assert.equal(failed.editCallId, undefined);
  assert.equal(failed.text, 'partially applied');
  const fallback = transcript(history('patch_edit', { patch: '*** Add File: a\n+x' },
    { content: 'done' }))[0];
  assert.equal(fallback.diff.files[0].lines[0].text, 'x');
  assert.equal(fallback.editCallId, undefined);
  const replacement = transcript(history('file_edit_search_replace',
    { path: 'a', old_string: 'before', new_string: 'after' }, { content: 'done' }))[0];
  assert.deepEqual(replacement.diff.files[0].lines.map(l => l.text), ['before', 'after']);
  assert.equal(replacement.diff.files[0].lines[0].oldLine, undefined);
  assert.ok(replacement.diff.note);
  const shortWrite = transcript(history('file_write', { path: 'a', content: 'one\ntwo' }, { content: 'done' }))[0];
  const written = transcript(history('file_write',
    { path: 'a', content: Array.from({ length: 12 }, (_, i) => String(i)).join('\n') }, { content: 'done' }))[0];
  assert.equal(written.diff.files[0].lines.length, 10);
  assert.notEqual(written.diff.note, shortWrite.diff.note);
});
