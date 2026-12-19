import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { openPage } from './chromium.mjs';

const root = resolve(process.env.POLYTOKEN_EXTENSION ?? '.');
const native = createRequire(import.meta.url)(join(root, 'native/polytoken.node'));
const record = process.argv.includes('--record');
const output = resolve('screenshots');
const planner = 'anthropic/claude-opus-5-5';
const coder = 'codex/gpt-6.1-terra';
const models = [
  { value: planner, label: 'Claude-Opus-5.5' },
  { value: coder, label: 'GPT-6.1-Terra' },
  { value: 'ocgo-c/gemini-4-argon', label: 'Gemini-4-Argon' },
  { value: 'neuralwatt/kimi-k3.1-pro', label: 'Kimi-K3.1-Pro' },
  { value: 'inkspren/inkling-2-mini', label: 'Inkling 2 Mini' },
];
const question = {
  type: 'ask_user_question', interrogative_id: 'policy', payload: { questions: [{
    id: 'cover', mode: 'single_select', allow_free_text: false,
    question: 'Who should cover a full-moon shift?',
    context: 'The café stays open until sunrise. Last month we closed early for reupholstery.',
    options: [
      { id: 'available', label: 'Any available colleague, at the usual overtime rate' },
      { id: 'vampire', label: 'Vampires only, with a handoff at sunrise' },
      { id: 'manager', label: 'The manager (suspiciously unavailable)' },
    ],
  }] },
};
const incident = [
  { kind: 'user', id: 'report', text: 'Before we publish next week’s rota, can you reconcile the till logs with the incident book?' },
  { kind: 'assistant', id: 'findings', model: planner, text: [
    '**Three incidents. One common denominator.**',
    '',
    '| Time | Till log | Incident book |',
    '| --- | --- | --- |',
    '| 21:28 | Flat white | Nia takes over the bar |',
    '| 21:30 | Full moon special | Apron found on floor |',
    '| 21:31 | 46 pup cups | Sofa declared a write-off |',
    '',
    'The till balances. The furniture budget does not.',
  ].join('\n') },
];
const path = 'src/rota.rs';
const diff = {
  path, lines: [
    { kind: 'hunk', text: '@@ -18,3 +18,6 @@' },
    { kind: 'context', text: 'fn available(worker: &Worker, shift: &Shift) -> bool {', oldLine: 18, newLine: 18 },
    { kind: 'removed', text: '    worker.is_free(shift)', oldLine: 19 },
    { kind: 'added', text: '    if worker.is_werewolf() && shift.starts_on_full_moon() {', newLine: 19 },
    { kind: 'added', text: '        return false;', newLine: 20 },
    { kind: 'added', text: '    }', newLine: 21 },
    { kind: 'added', text: '    worker.is_free(shift)', newLine: 22 },
    { kind: 'context', text: '}', oldLine: 20, newLine: 23 },
  ],
};
const messages = [
  { kind: 'user', id: 'prompt', text: 'Stop scheduling werewolves on the full moon. The café is down to its last sofa.' },
  { kind: 'assistant', id: 'plan', model: planner, text: 'The rota checks for double bookings, but ignores the lunar calendar. I’ll check who can cover the shift before we change the rules.' },
  { kind: 'notice', id: 'model', text: `Model: ${planner} → ${coder}` },
  { kind: 'notice', id: 'facet', text: 'Facet: plan → execute' },
  { kind: 'tool', id: 'edit', title: 'file_edit_search_replace', status: 'Completed',
    input: [], locations: [], diff: { files: [diff] } },
  { kind: 'shell', id: 'tests', source: 'Agent', status: 'Completed', durationMs: 427,
    command: 'cargo test --quiet rota', stderr: '',
    stdout: 'running 12 tests\n............\n\u001b[32mtest result: ok.\u001b[0m 12 passed; 0 failed' },
  { kind: 'assistant', id: 'result', text: '**12 tests passed.** The scheduler now skips werewolves on full-moon nights. Vampires are still eligible for overtime.' },
];
const session = {
  id: 'night-shift', title: 'Night shift · Full moon coverage', cwd: '/work/moonlight',
  projectPath: '/work/moonlight', promptId: 'nightly',
  skills: [], subagents: [], referenceModels: [], modelGroups: [], autoHandoffActive: false,
  canQueue: true, status: 'busy', model: coder, facet: 'execute', updates: [], messages,
  sourceControl: { kind: 'git', label: 'fix/night-shift', dirty: true },
  usage: { used: 20736, limit: 128000, estimated: false },
  flags: [{ path, mode: 'included' }, { path: 'src/moon.rs', mode: 'referenced' }],
  todos: [
    { id: 1, title: 'Check the lunar calendar', description: '', status: 'done' },
    { id: 2, title: 'Update shift eligibility', description: '', status: 'done' },
    { id: 3, title: 'Test overnight shifts', description: '', status: 'in_progress' },
  ],
};
const activity = {
  selectedHandle: null, detail: null, focus: { kind: 'parent' },
  jobs: [
    { handle: 'qa', subagentHandle: 'qa', title: 'Night shift', model: 'ocgo-c/gemini-4-argon', kind: 'subagent', status: 'running',
      location: '/work/moonlight', currentTool: { name: 'file_edit', brief: 'tests/overnight.rs' },
      progress: 'Checking shifts that cross midnight', edits: { added: 23, removed: 2 } },
    { handle: 'audit', subagentHandle: 'audit', title: 'Moon phases', model: 'neuralwatt/kimi-k3.1-pro', kind: 'subagent',
      status: 'completed', progress: 'All phases match the almanac.' },
    { handle: 'pay', subagentHandle: 'pay', title: 'Payroll', model: 'inkspren/inkling-2-mini', kind: 'subagent',
      status: 'completed', progress: 'No changes to overtime rates.' },
  ],
};

async function webview() {
  const asset = name => readFile(join(root, 'dist/webview', name), 'utf8');
  return `<!doctype html><meta charset="utf-8"><style>
    :root {
      --vscode-editor-background:#201e30; --vscode-foreground:#e1def4;
      --vscode-editor-foreground:#e1def4; --vscode-descriptionForeground:#aaa5c1;
      --vscode-textLink-foreground:#9ccfd8; --vscode-focusBorder:#c4a7e7;
      --vscode-button-background:#c4a7e7; --vscode-button-foreground:#191724;
      --vscode-list-activeSelectionBackground:#403756; --vscode-checkbox-border:#aaa5c1;
      --vscode-button-secondaryBackground:#403756; --vscode-button-secondaryForeground:#e1def4;
      --vscode-editorWidget-background:#2a273f; --vscode-input-background:#312e47;
      --vscode-font-family:system-ui; --vscode-editor-font-family:monospace;
      --vscode-font-size:14px; --vscode-editor-font-size:18px;
    }
    ${await asset('session.css')}
    </style><body class="vscode-dark"><div id="app"></div>
    <script>
      window.sent = [];
      window.acquireVsCodeApi = () => ({
        postMessage: message => sent.push(message),
        getState: () => window.saved, setState: value => window.saved = value
      });
      window.host = data => dispatchEvent(new MessageEvent('message', { data }));
      window.$ = selector => document.querySelector(selector);
      window.paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    </script><script type="module">${await asset('session.js')}</script>`;
}

test('answer a question, switch agents, review a diff and keep a draft while paging', { timeout: 30000 }, async t => {
  const avatar = await readFile(new URL('manager.svg', import.meta.url));
  const { evaluate, call, dir } = await openPage(t, await webview(), avatar);
  const send = message => evaluate(`host(${JSON.stringify(message)}); paint()`);
  const click = async (selector, hover = false) => {
    const point = await evaluate(`(() => {
      const target = $(${JSON.stringify(selector)});
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = target.getBoundingClientRect();
      return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    if (hover) await capture(0.65);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    await evaluate('paint()');
  };
  const frames = [];
  async function capture(seconds, name) {
    if (!record) return;
    const png = Buffer.from((await call('Page.captureScreenshot')).data, 'base64');
    if (name) await writeFile(join(output, name + '.png'), png);
    const file = `${frames.length}.png`;
    await writeFile(join(dir, file), png);
    frames.push(`file ${file}\nduration ${seconds}`);
  }
  async function finishClip(name) {
    if (!record) return;
    await writeFile(join(dir, 'frames.txt'), frames.join('\n') + `\nfile ${frames.length - 1}.png\n`);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-i', 'frames.txt',
      '-filter_complex', 'split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none', '-fps_mode', 'vfr',
      join(output, name + '.gif')], { cwd: dir });
    frames.length = 0;
  }
  if (record) await mkdir(output, { recursive: true });
  assert.ok(await evaluate(`sent.some(m => m.type === 'ready')`));
  await send({ type: 'avatar', githubId: '0' });
  const settings = (model, facet) => send({ type: 'settings', settings: {
    model: { value: model, options: models },
    facet: { value: facet, options: [{ value: 'plan', label: 'Plan' }, { value: 'execute', label: 'Execute' }] },
    reasoning: { value: 'high', options: [{ value: 'high', label: 'High' }] },
  } });
  const planning = { ...session, model: planner, facet: 'plan', messages: [...incident, ...messages.slice(0, 2)],
    todos: session.todos.map((todo, i) => ({ ...todo, status: i ? 'pending' : 'in_progress' })) };
  await settings(planner, 'plan');
  await send({ type: 'snapshot', session: planning, streamGroup: 1 });
  await evaluate(`$('.avatar.user img').decode()`);
  await capture(1.8);
  await send({ type: 'pending', pending: { permissions: [], decisions: [question], needsTui: false } });
  await capture(2.5);
  await click('.decision .option input');
  await capture(1.8, 'question');
  await click('.decision button.primary');
  assert.deepEqual(await evaluate(`sent.find(m => m.type === 'answer')`), {
    type: 'answer', id: 'policy', answer: { kind: 'ask_user_question_answers',
      answers: [{ question_id: 'cover', selected_option_ids: ['available'] }] },
  });
  await send({ type: 'pending', pending: { permissions: [], decisions: [], needsTui: false } });
  const ready = { ...planning, status: 'idle', messages: [...planning.messages,
    { kind: 'tool', id: 'cover', title: 'ask_user_question', brief: question.payload.questions[0].question,
      input: [], locations: [], status: 'Completed', text: question.payload.questions[0].options[0].label },
    { kind: 'assistant', id: 'policy', text: 'Anyone who’s free can cover. I’ll split the checks three ways: **night shifts**, **moon phases**, and **payroll**.' }] };
  await send({ type: 'snapshot', session: ready, streamGroup: 1 });
  await capture(1.8);
  for (const [label, value] of [['Model', coder], ['Facet', 'execute']]) {
    await evaluate(`$('select[aria-label="${label}"]').focus()`);
    await capture(0.55);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 });
    assert.deepEqual(await evaluate(`sent.filter(m => m.type === 'setting').at(-1)`),
      { type: 'setting', name: label.toLowerCase(), value });
    const facet = label === 'Facet' ? 'execute' : 'plan';
    await settings(coder, facet);
    await send({ type: 'snapshot', streamGroup: 1, session: { ...ready, model: coder, facet,
      messages: [...ready.messages, ...messages.slice(2, facet === 'plan' ? 3 : 4)] } });
    await capture(1.25);
  }
  await evaluate(`document.activeElement.blur()`);
  const launched = [...ready.messages, ...messages.slice(2, 4),
    { kind: 'user', id: 'go', text: 'Go ahead. Get a second opinion before we order another sofa.' }];
  const jobs = [];
  for (const job of activity.jobs) {
    jobs.push({ ...job, status: 'running', progress: undefined, edits: undefined });
    launched.push({ kind: 'notice', id: `spawn:${job.handle}`, model: job.model,
      text: `→ subagent ${job.handle} launched` });
    await send({ type: 'snapshot', session: { ...session, messages: launched }, streamGroup: 1 });
    await send({ type: 'activity', activity: { ...activity, jobs } });
    await capture(0.65);
  }
  assert.equal(await evaluate(`document.querySelectorAll('.job[aria-expanded]').length`), 3);
  await send({ type: 'activity', activity });
  await capture(2.6, 'fanout');
  await finishClip('planning');
  await send({ type: 'snapshot', session, sequence: 1, streamGroup: 1 });
  await send({ type: 'diffTotals', base: 'current', totals: { added: 27, removed: 3 } });
  for (const { id, language, source } of await evaluate(`sent.filter(m => m.type === 'highlight')`)) {
    await send({ type: 'highlightResult', id, ranges: await native.highlight(language, source) });
  }
  await capture(1.8, 'night-shift');
  const copied = () => evaluate(`sent.filter(m => m.type === 'copyMessage').at(-1)?.text`);
  await click('[data-message-id="result"] [aria-label="Copy as Markdown"]');
  assert.equal(await copied(), messages.at(-1).text);
  await click('main [aria-label="Copy command"]');
  assert.equal(await copied(), 'cargo test --quiet rota');
  await click('main [aria-label="Copy output"]');
  assert.equal(await copied(), 'running 12 tests\n............\ntest result: ok. 12 passed; 0 failed');
  assert.ok(await evaluate(`$('main details.terminal').open`));
  await click('[aria-label="Comment on added line 19"]', true);
  assert.equal(await evaluate('document.activeElement.ariaLabel'), 'Review comment');
  await capture(0.45);
  const comment = 'What if the shift starts before moonrise and ends after it?';
  for (const text of comment.match(/.{1,4}/g)) {
    await call('Input.insertText', { text });
    await capture(0.08);
  }
  await capture(0.9);
  await click('aside.editing button.primary', true);
  const note = await evaluate(`sent.find(m => m.type === 'commentTranscript')`);
  assert.deepEqual(note, { type: 'commentTranscript', comment, source: {
    id: 'edit', quote: diff.lines[3].text, diff: { file: 0, index: 3, kind: 'added', line: 19, path },
  } });
  await send({ type: 'fileNotes', count: 1, submitting: false, comments: [{ key: 'moon', source: note.source, comment }] });
  assert.equal(await evaluate(`$('[aria-label="Pending review comment"] .body').innerText.includes(${JSON.stringify(comment)})`), true);
  await capture(1.6, 'review');
  await click('.send-notes', true);
  assert.ok(await evaluate(`sent.some(m => m.type === 'sendNotes')`));
  const payload = `Review notes:\n\nComment c_0000000000000019: Diff preview: ${path} (updated line 19)\n\`\`\`\n${note.source.quote}\n\`\`\`\n\n${comment}`;
  await send({ type: 'reviewPreview', id: 'batch', payload });
  await capture(1.8);
  await click('dialog[open] button.send', true);
  assert.deepEqual(await evaluate(`sent.find(m => m.type === 'confirmReview')`), { type: 'confirmReview', id: 'batch', send: true });
  await send({ type: 'fileNotes', count: 0, submitting: false, comments: [] });
  await click('[data-handle="qa"] button.job');
  assert.deepEqual(await evaluate(`sent.find(m => m.type === 'inspect')`), { type: 'inspect', handle: 'qa' });
  await send({ type: 'activity', activity: { ...activity, selectedHandle: 'qa',
    detail: { handle: 'qa', state: 'transcript', streamGroup: 1,
      changes: { tool: { files: [{ path: 'tests/overnight.rs', added: 23, removed: 2, previews: [] }] } },
      messages: [
        { kind: 'user', id: 'task', text: 'Check the overnight shift.' },
        { kind: 'shell', id: 'night', source: 'Agent', command: 'cargo test overnight', status: 'Failed',
          exitCode: 101, stdout: 'test spans_moonrise ... FAILED', stderr: '' },
        { kind: 'assistant', id: 'finding', text: 'Reproduced at **23:59**. One minute later, the barista has paws.' },
      ] } } });
  assert.match(await evaluate(`$('.child-log').innerText`), /spans_moonrise/);
  await capture(2.8, 'overnight');
  await finishClip('review');
  await click('.child-log [aria-label="Copy command"]');
  assert.equal(await copied(), 'cargo test overnight');
  await send({ type: 'activity', activity: { ...activity, selectedHandle: 'build',
    jobs: [{ handle: 'build', title: 'Build', kind: 'shell', status: 'completed' }],
    detail: { handle: 'build', state: 'output', stdout: 'compiled', stderr: 'one warning\n' } } });
  await click('.job-output [aria-label="Copy output"]');
  assert.equal(await copied(), 'compiled\none warning\n');
  await send({ type: 'activity', activity });

  const draft = 'Keep the night shift 🌙';
  await click('.prompt-editor');
  await call('Input.insertText', { text: draft });
  const earlier = Array.from({ length: 40 }, (_, i) => ({ id: `shift-${i}`, kind: 'user', text: `Shift ${i}` }));
  const tail = { ...session, earlierHistory: true, messages: [...earlier, ...messages] };
  await send({ type: 'snapshot', session: tail, sequence: 2, streamGroup: 1 });
  const remaining = `$('.transcript').scrollHeight - $('.transcript').clientHeight - $('.transcript').scrollTop`;
  assert.ok(await evaluate(remaining) <= 2);
  await evaluate(`$('.transcript').scrollTop = 80; paint()`);
  assert.ok(await evaluate(remaining) > 300);
  const text = 'Overnight coverage needs one more test.';
  await send({ type: 'stream', group: 1, part: { kind: 'text', text } });
  const copies = `$('.messages').textContent.split(${JSON.stringify(text)}).length - 1`;
  assert.equal(await evaluate(copies), 1);
  const reply = { id: 'reply', kind: 'assistant', text };
  await send({ type: 'snapshot', session: { ...tail, messages: [reply] },
    sequence: 3, keep: earlier.length + messages.length, streamGroup: 2 });
  assert.equal(await evaluate(copies), 1);
  assert.equal(await evaluate(`$('.transcript').scrollTop`), 80);
  assert.equal(await evaluate(`$('.prompt-editor').textContent`), draft);
  assert.equal(await evaluate('saved.draft'), draft);
  await evaluate(`$('.transcript').scrollTop = 0; paint()`);
  const anchor = `$('main [data-message-id="shift-0"]').getBoundingClientRect().top`;
  const top = await evaluate(anchor);
  await click('.thread-content > button');
  assert.ok(await evaluate(`sent.some(m => m.type === 'loadHistory')`));
  const older = Array.from({ length: 128 }, (_, i) => ({ id: `past-${i}`, kind: 'user', text: `Past ${i}` }));
  await send({ type: 'snapshot', session: { ...tail, messages: [...older, ...tail.messages, reply] }, sequence: 4, streamGroup: 2 });
  await send({ type: 'historyLoaded' });
  assert.ok(Math.abs(await evaluate(anchor) - top) <= 1, 'prepending a page moved the first visible message');
  assert.ok(await evaluate(`$('.thread-content > button').matches(':enabled')`));
  assert.equal(await evaluate(`$('.prompt-editor').textContent`), draft);
  await click('[aria-label="Scroll to bottom"]');
  assert.ok(await evaluate(remaining) <= 2);
});
