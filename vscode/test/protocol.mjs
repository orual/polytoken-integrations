import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchSessions } from '../dist/sessions/search.js';
import { compactionEvent, projectTranscript, queuedNotice, streamPart, transcript } from '../dist/protocol.js';
import { QueueEvents } from '../dist/conversation/inputQueue.js';
import { sessionFromNative } from '../dist/conversation/snapshot.js';
import { ChildHistory, projectJobs } from '../dist/activity.js';
import { parseCommand } from '../dist/commands.js';
import { promptHistory } from '../dist/promptHistory.js';
import { modelOptions, optionValue } from '../dist/modelOptions.js';
import { Approvals, pendingRequests } from '../dist/permissions.js';
import { providerNotice } from '../dist/provider.js';
import { ThreadDiagnostics, inspectionReport, providerReport } from '../dist/diagnostics.js';

test('a damaged log record does not hide later public search hits or expose raw messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polytoken-search-'));
  const previous = process.env.POLYTOKEN_DATA_PATH;
  process.env.POLYTOKEN_DATA_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.POLYTOKEN_DATA_PATH;
    else process.env.POLYTOKEN_DATA_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const folder = join(dir, 'sessions-v1', 'example');
  await mkdir(folder, { recursive: true });
  const entry = { sessionId: 'example', label: 'Some session' };
  const row = { message: { type: 'assistant', text: 'private match' }, public_payload: {
    state: 'present', item: { raw_index: 5, body: { type: 'assistant_message',
      blocks: [null, { type: 'text', text: { text: 'public match' } }] } },
  } };
  await writeFile(join(folder, 'log.jsonl'), `{"user_message":"private match"\n${JSON.stringify(row)}\n`);
  const result = await searchSessions([entry], 'MATCH', new AbortController().signal);
  assert.deepEqual(result.hits.map(hit => hit.preview), ['public match']);
  assert.equal(result.skipped, 0);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
});

test('inspection reports omit private fields and preserve tool exposure when filtered', () => {
  const lsp = inspectionReport('lsp', {
    active: [{ server_id: 'rust', state: 'failed', command: 'private', failure: 'private' }],
    installed: [], missing: [], failure_history: [{ server_id: 'rust', root: 'private', events: [{ phase: 'startup', kind: 'timeout' }] }],
  });
  const plugins = inspectionReport('plugins', { plugins: [{
    name: 'example', version: '1', state: 'ready', health: { last_error: 'private' }, tool_names: ['probe'],
    skill_count: 0, facet_count: 0, subagent_count: 0,
  }] });
  const tools = inspectionReport('tools', { facet: 'plan', model: 'example',
    plan: { full_schema: [{ name: 'file_read', input_schema: 'private' }, { name: 'other' }], hidden: ['file_write'] },
  }, 'FILE');
  assert.match(lsp, /startup.*timeout/);
  assert.match(plugins, /example.*ready/);
  assert.match(tools, /Loaded.*file_read\nHidden.*file_write/);
  assert.doesNotMatch(lsp + plugins + tools, /private|other/);
});

test('inspection and model options isolate malformed daemon rows without logging payloads', t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const report = inspectionReport('plugins', { plugins: [null, {
    name: 'valid', version: '1', state: 'ready', tool_names: [],
    skill_count: 0, facet_count: 0, subagent_count: 0,
  }, { name: { secret: 'private' } }] });
  assert.match(report, /valid.*ready/);
  const data = modelOptions({ model: 'example', declarations: [null,
    { key: 'enabled', value_kind: 'boolean' }], defaults: {}, assignments: { enabled: false, bad: { secret: 'private' } },
    effective: {}, quarantined: [] });
  assert.equal(data.options.find(option => option.key === 'enabled').explicit, false);
  assert.equal(data.options.some(option => option.key === 'bad'), false);
  assert.ok(warnings.length);
  assert.doesNotMatch(JSON.stringify([report, warnings]), /private/);
});

test('diagnostics stay inline across snapshots, coalesce retries and omit raw server messages', () => {
  const diagnostics = new ThreadDiagnostics();
  const messages = [{ id: 'a', kind: 'user', text: 'first' }, { id: 'b', kind: 'assistant', text: 'second' }];
  const data = { providers: { mock: 2 },
    servers: [{ server_name: 'docs', status: 'disconnected', tool_count: 0, reason: 'sensitive' }],
    notices: [{ provider: 'mock', code: 'discovery_failed', cached: true, message: 'sensitive' }] };
  diagnostics.update('a', data);
  data.servers[0].status = 'reconnecting';
  diagnostics.update('b', data);
  diagnostics.update('b', data);
  const rows = diagnostics.merge(messages);
  assert.equal(diagnostics.merge(messages), rows);
  data.servers[0].status = 'disconnected';
  diagnostics.update('b', data);
  assert.match(diagnostics.merge(messages)[2].text, /disconnected/);
  assert.deepEqual(rows.map(row => row.kind), ['user', 'diagnostic', 'diagnostic', 'assistant']);
  assert.match(rows[1].text, /cached models available/);
  assert.match(rows[2].text, /reconnecting/);
  assert.doesNotMatch(JSON.stringify(rows) + providerReport(data), /sensitive/);
  data.servers[0].status = 'connected';
  diagnostics.update('b', data);
  assert.match(diagnostics.merge(messages).at(-1).text, /connected/);
  diagnostics.clear();
  assert.deepEqual(diagnostics.merge(messages), messages);
});

test('provider failures stay on the affected turn; cancellation and retries are not failed turns', () => {
  const history = [
    { type: 'user', content: 'first', prompt_id: 'a' },
    { type: 'turn_outcome_v1', prompt_id: 'a', outcome: 'errored' },
    { type: 'user', content: 'second', prompt_id: 'b' },
    { type: 'turn_outcome_v1', prompt_id: 'b', outcome: 'cancelled' },
  ];
  assert.equal(transcript(history)[1].kind, 'failure');
  const notice = providerNotice({ type: 'model_error', error: {
    type: 'transport', kind: 'stream_interrupted', message: 'HTTP 502: sensitive body', source_detail: 'secret',
  } });
  const rows = transcript(history, new Map([['a', notice.text]]));
  assert.deepEqual(rows.map(row => row.kind), ['user', 'failure', 'user']);
  assert.match(rows[1].text, /502/);
  assert.doesNotMatch(rows[1].text, /sensitive|secret/);
  const retry = providerNotice({ type: 'retry_wait', error_type: 'rate_limited', error_summary: 'HTTP 429: secret',
    attempt: 2, max_retries: 4, delay_ms: 3000 });
  assert.equal(retry.level, 'warning');
  assert.match(retry.text, /2\/4.*3s.*429/);
  assert.doesNotMatch(retry.text, /secret/);
});

test('model overrides distinguish inherited, false, aliased and quarantined choices', () => {
  const data = modelOptions({
    model: 'example', declarations: [
      { key: 'enabled', value_kind: 'boolean' },
      { key: 'service_tier', value_kind: 'enum', accepted_values: ['priority'], value_aliases: { fast: 'priority' } },
    ], defaults: { enabled: true }, assignments: { enabled: false, retired: 'old' },
    effective: { enabled: false }, quarantined: ['retired'],
    lastModel: 'previous', lastStatus: 'completed', interpretation: 'downgraded',
  });
  const [enabled, tier, retired] = data.options;
  assert.equal(enabled.explicit, false);
  assert.equal(enabled.defaultValue, true);
  assert.equal(optionValue(enabled, 'false'), false);
  assert.equal(optionValue(tier, 'fast'), 'priority');
  assert.throws(() => optionValue(tier, 'unknown'));
  assert.throws(() => optionValue(retired, 'old'));
  assert.equal(optionValue(retired, 'unset'), undefined);
  assert.match(data.report, /previous.*downgraded/);
  assert.equal(parseCommand('/model-options status').name, 'model-option');
});

test('history recalls distinct human prompts newest first and keeps literal commands inert', () => {
  const messages = transcript([
    { type: 'user', content: 'first\nline', emitted_at: 'old' },
    { type: 'assistant', blocks: [{ type: 'text', text: 'assistant text' }] },
    { type: 'user', kind: 'reiterated', content: 'synthetic' },
    { type: 'user', content: '  /clear' },
    { type: 'user', content: 'first\nline', emitted_at: 'new' },
    { type: 'user', content: '' },
  ]);
  const prompts = promptHistory(messages);
  assert.deepEqual(prompts.map(item => item.text), ['first\nline', '  //clear']);
  assert.equal(prompts[0].timestamp, 'new');
  assert.equal(parseCommand(prompts[1].text), null);
  assert.equal(parseCommand('/history').name, 'history');
});

test('shell cards separate failed command output from log paths and preserve unrecognised output', () => {
  const command = { type: 'assistant', emitted_at: '2026-01-01T00:00:00.000Z', blocks: [
    { type: 'tool_use', name: 'shell_exec', id: 'a', input: { command: 'run tests', timeout: 10 } },
  ] };
  const result = { type: 'tool_result', emitted_at: '2026-01-01T00:00:00.250Z', call_id: 'a', is_error: true,
    content: { text: 'exit_code=1\nfull_output:\n  stdout_log: /tmp/out\n  stderr_log: /tmp/err\nstdout:\nfirst\nsecond\nstderr:\nerror' } };
  const [entry] = transcript([command, result]);
  assert.equal(entry.command, 'run tests');
  assert.equal(entry.durationMs, 250);
  assert.equal(entry.exitCode, 1);
  assert.equal(entry.stdout, 'first\nsecond');
  assert.equal(entry.stderr, 'error');
  assert.match(entry.details, /timeout: 10/);
  assert.match(entry.details, /stdout_log: \/tmp\/out/);
  const raw = 'exit_code=1\ninterrupted';
  assert.equal(transcript([command, { ...result, content: raw }])[0].stdout, raw);
});

test('standalone slash commands stay local and destructive aliases use the same confirmation path', () => {
  assert.deepEqual(parseCommand('/todos delete 12'), { name: 'todo', args: 'delete 12' });
  assert.deepEqual(parseCommand('/notifications off'), { name: 'notifications', args: 'off' });
  assert.deepEqual(parseCommand('/auto-handoff status'), { name: 'auto-handoff', args: 'status' });
  assert.throws(() => parseCommand('/auto-handoff on please'));
  assert.throws(() => parseCommand('/todo delete ../1'));
  assert.equal(parseCommand('!!echo literal'), null);
  assert.deepEqual(parseCommand('/new'), { name: 'clear', args: '' });
  assert.deepEqual(parseCommand('/permission standard'), { name: 'permissions', args: 'standard' });
  assert.deepEqual(parseCommand('/goal set check tests\nand docs'), { name: 'goal', args: 'set check tests\nand docs' });
  assert.throws(() => parseCommand('/goal clear something'));
  assert.throws(() => parseCommand('/quit'));
  assert.equal(parseCommand('Explain /clear'), null);
  assert.equal(parseCommand('//clear'), null);
  assert.equal(parseCommand('/src/main.rs'), null);
});

test('thoughts group by run and expose only provider display fields', () => {
  const messages = transcript([{ type: 'assistant', thinking_run_durations: [
    { first_block_index: 7, duration_ms: 123 }, { first_block_index: 11, duration_ms: 900 },
  ], blocks: [
    { type: 'thinking', text: 'First', signature: 'private' },
    { type: 'redacted_thinking', data: 'private' },
    { type: 'open_ai_reasoning_opaque', data: 'private', summary: 'Second' },
    { type: 'text', text: 'Answer' },
    { type: 'copilot_reasoning_v1', record: { payload: 'private', reasoning_text: 'Third' } },
  ] }]);
  assert.deepEqual(messages.map(m => [m.kind, m.text, m.durationMs]), [
    ['thought', 'First\n\nSecond', 123], ['assistant', 'Answer', undefined], ['thought', 'Third', 900],
  ]);
  assert.ok(!JSON.stringify(messages).includes('private'));
  for (const type of ['thinking', 'open_ai_reasoning_summary', 'copilot_reasoning_text_v1']) {
    assert.deepEqual(streamPart({ type, text: 'visible', data: 'private' }), { kind: 'thought', text: 'visible' });
  }
  for (const type of ['signature_delta', 'open_ai_reasoning_opaque', 'copilot_reasoning_evidence_v1', 'redacted_thinking']) {
    assert.equal(streamPart({ type, text: 'private' }), undefined);
  }
});

test('a busy turn never repeats committed messages from active_blocks after tool calls', () => {
  const blocks = [{ type: 'text', text: 'Starting' }, { type: 'tool_use', name: 'glob', id: 'first' }];
  const snapshot = {
    sync: { active_blocks: blocks }, turnInFlight: true,
    state: { flags: [], todos: [], pending_interrogatives: [],
      context_usage: { used_tokens: 12500, limit_tokens: 50000, source: 'estimated' } },
    history: [{ type: 'assistant', blocks }, { type: 'tool_result', call_id: 'first', content: 'a.rs' }],
  };
  const { messages, usage } = sessionFromNative(snapshot, { id: 'example', projectPath: '/work' });
  assert.deepEqual(usage, { used: 12500, limit: 50000, estimated: true });
  assert.deepEqual(messages.map(m => m.text), ['Starting', 'a.rs']);
  assert.equal(messages[1].status, 'Completed');
});

test('worker history follows nested directory changes independently of parent and job identity', async () => {
  const jobs = projectJobs([
    { handle: 'job:1', kind: 'subagent', subagent_handle: 'worker:a', model: 'fallback', status: { status: 'running' } },
    { handle: 'job:2', kind: 'shell', parent: { handle: 'worker:a' }, status: { status: 'running' } },
  ], [{ type: 'subagent_spawn_v2', handle: 'worker:a', model: 'initial', selection: { reasoning_effort: 'high' }, launch: { cwd: '/project' } }]);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].parentHandle, jobs[0].subagentHandle);
  assert.equal(jobs[0].location, '/project');
  assert.equal(jobs[0].spawnModel, 'initial');
  assert.equal(jobs[0].reasoningEffort, 'high');
  assert.equal(jobs[0].model, 'fallback');
  const history = new ChildHistory();
  const items = [];
  const source = { subagentHistory: async (_, offset) => items.slice(offset) };
  for (const [type, path, cwd] of [['pushd', '/worktree', '/worktree'], ['pushd', '/worktree/src', '/worktree/src'],
    ['popd', null, '/worktree'], ['popd', null, undefined]]) {
    items.push({ type: 'state_update', delta: { type, path } });
    await history.read(source, 'worker:a');
    assert.equal(history.cwd, cwd);
  }
});

test('job projection isolates malformed records and retains valid archived workers', () => {
  const jobs = projectJobs([null, { handle: 'bad', kind: 'shell', status: null },
    { handle: 'shell', kind: 'shell', status: { status: 'running', exit_code: '0' }, current_tool: 'invalid' }],
  [null, { type: 'subagent_spawn_v2', handle: 'worker', launch: { cwd: '/work' } },
    { type: 'subagent_complete', handle: 'worker', result_summary: 'done' }]);
  assert.equal(jobs.filter(job => job.unavailable).length, 2);
  assert.deepEqual(jobs.filter(job => !job.unavailable).map(job => [job.handle, job.status, job.location, job.progress, job.exitCode]),
    [['shell', 'running', undefined, undefined, undefined], ['worker', 'history', '/work', 'done', undefined]]);
});

test('new or broken daemon rows keep their place without hiding siblings or leaking private data', t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const session = sessionFromNative({
    sync: {}, turnInFlight: false,
    state: {
      flags: [null, { path: 'a', mode: 'included' }, { path: 'a', mode: 'referenced' }],
      todos: [{ id: 1, title: 'ok', status: 'pending' }, { id: 2, title: 'private', status: 'future' }],
      conversation_updates: [{ text: 'ready' }, null],
    },
    history: [
      { type: 'user', content: 'before' }, { type: 'future_message', token: 'private' },
      { type: 'assistant', blocks: [{ type: 'text', text: 'first' }, null,
        { type: 'future_block', payload: 'private' }, { type: 'text', text: 'last' }] },
      { type: 'system_reminder', body: 'private' }, { type: 'local_command', command: 'private' },
      { type: 'assistant', harness_generated: true, blocks: [{ type: 'text', text: 'private' }] },
    ],
  }, { id: 'session', projectPath: '/work' });
  assert.deepEqual(session.messages.map(row => row.kind === 'notice' ? row.kind : row.text),
    ['before', 'notice', 'first', 'notice', 'notice', 'last']);
  assert.equal(new Set(session.messages.map(row => row.id)).size, session.messages.length);
  assert.deepEqual(session.todos.map(todo => todo.title), ['ok']);
  assert.deepEqual(session.flags.map(flag => flag.path), ['a']);
  assert.equal(session.updates[0].text, 'ready');
  assert.equal(session.unavailable.length, 4);
  assert.match(JSON.stringify(warnings), /future_block/);
  assert.doesNotMatch(JSON.stringify([session, warnings]), /private/);
});

test('an unreadable newest queue entry cannot expose an older one for withdrawal', () => {
  const events = new QueueEvents();
  events.observe({ type: 'pending_turn_input_queued', item_id: 'first' });
  const { queue } = sessionFromNative({
    sync: { turn: { phase: 'running' }, actions: { can_dequeue_newest: true },
      queue: { revision: '3', items: [{ queue_item_id: 'first', content_preview: 'visible', image_count: 0 }, null] } },
    state: {}, turnInFlight: true, history: [],
  }, { id: 's', projectPath: '/work' }, undefined, events);
  assert.equal(queue.items[0].preview, 'visible');
  assert.equal(queue.canWithdraw, false);
});

test('status and flags stay outside the transcript, and capability grants are distinct from tool permissions', () => {
  const state = {
    flags: [{ path: 'src/main.rs', mode: 'included' }],
    todos: [],
    conversation_updates: [{ text: 'Starting' }, { text: 'Checking edits', emitted_at: '2026-06-15T12:45:00Z' }],
    source_control: { kind: 'git', label: 'main', ahead: 2, behind: 0, dirty: true },
    current_goal: { summary: 'Ship it', lifecycle: 'blocked', file: { path: '/session/goal.md' },
      terminal_reason: { detail: 'Missing approval' } },
    pending_interrogatives: [
      { type: 'interrogative', interrogative_type: 'capability', question: 'Grant access?', interrogative_id: 'persistent' },
      { interrogative_type: 'permission', question: 'Run tool?', interrogative_id: 'once' },
    ],
  };
  const view = sessionFromNative({
    state, sync: { turn: { prompt_id: 'current' } }, turnInFlight: true,
    history: [{ type: 'user', content: 'Review the changes' }],
  }, { id: 'example', projectPath: '/work' });
  assert.deepEqual(view.updates, [{ text: 'Starting', timestamp: undefined },
    { text: 'Checking edits', timestamp: '2026-06-15T12:45:00Z' }]);
  assert.deepEqual(view.sourceControl, state.source_control);
  assert.deepEqual(view.goal, { summary: 'Ship it', lifecycle: 'blocked', path: '/session/goal.md', reason: 'Missing approval' });
  assert.deepEqual(view.messages.map(m => m.text), ['Review the changes']);
  assert.equal(view.flags[0].path, 'src/main.rs');
  const pending = pendingRequests(state.pending_interrogatives);
  assert.deepEqual(pending.permissions.map(p => p.id), ['once']);
  assert.equal(pending.decisions[0].interrogative_type, 'capability');
  assert.equal(pending.needsTui, false);
  assert.equal(view.promptId, 'current');
});

test('completed turns reuse rendered rows while the active tool and cross-turn context match full replay', () => {
  const history = [
    { type: 'user', content: 'Review notes:\n\nComment c_0123456789abcdef: original' },
    { type: 'state_update', delta: { type: 'pushd', path: '/work' } },
    { type: 'model_switch', from_model: 'first', to_model: 'next' },
    { type: 'subagent_spawn', handle: 'child' },
    { type: 'image_reference', prompt_id: 'p' },
    { type: 'assistant', blocks: [{ type: 'text', text: 'Ready' }] },
    { type: 'turn_outcome_v1', outcome: 'completed', prompt_id: 'p', ended_at: 'now' },
    { type: 'user', content: 'Review notes:\n\nReply to comment c_0123456789abcdef:\nagain' },
    { type: 'assistant', blocks: [{ type: 'tool_use', name: 'shell_exec', id: 's', input: { command: 'echo hi > file' } }] },
  ];
  const first = projectTranscript(history);
  assert.equal(first.checkpoint.turn.offset, 6);
  history.push({ type: 'tool_result', call_id: 's', content: 'exit_code=0\nstdout:\n\nstderr:\n' });
  const next = projectTranscript(history.slice(6), undefined, first.checkpoint);
  assert.deepEqual(next.messages, transcript(history));
  assert.equal(next.messages[0], first.messages[0]);
  assert.equal(next.messages.at(-1).cwd, '/work');
  assert.equal(next.messages.at(-2).replyTo.quote, 'original');
  assert.equal(first.messages.at(-1).status, 'Running');
  assert.deepEqual(next.references, history.slice(3, 5));
});

test('replies before and after a model switch retain the model that wrote them', () => {
  const reply = { type: 'assistant', blocks: [{ type: 'text', text: 'reply' }] };
  const view = sessionFromNative({
    state: { flags: [], todos: [], active_model: 'google/gemini' }, sync: {}, turnInFlight: false,
    history: [reply, { type: 'model_switch', from_model: 'codex/gpt', to_model: 'anthropic/claude' }, reply,
      { type: 'model_switch_v2', selection: { from_model: 'anthropic/claude', to_model: 'google/gemini' } }, reply],
  }, { id: 'example', projectPath: '/work' });
  assert.deepEqual(view.messages.map(m => m.kind === 'notice' ? m.text : m.model), [
    'codex/gpt', 'Model: codex/gpt → anthropic/claude', 'anthropic/claude',
    'Model: anthropic/claude → google/gemini', 'google/gemini',
  ]);
});

test('history keeps compactions and facet switches in order without exposing private prompt fields', () => {
  const entries = transcript([
    { type: 'user', content: 'first' },
    { type: 'compaction_fencepost', item_id: 'raw:2', compaction_id: 'first', summary: 'Summary', continuation_prompt: 'private' },
    { type: 'facet_switch', item_id: 'raw:3', from_facet: 'plan', to_facet: 'execute' },
    { type: 'model_switch_v2', selection: { from_model: 'same', to_model: 'same' }, facet_from: 'plan', facet_to: 'execute' },
    { type: 'native_compaction_boundary_v1', item_id: 'raw:6', boundary: { compaction_id: 'second', carriers: ['private'] } },
    { type: 'subagent_compaction_notice', item_id: 'raw:7', subagent_handle: 'child', compaction_id: 'child' },
    { type: 'user', content: 'next' },
  ]);
  assert.deepEqual(entries.map(e => e.text ?? e.summary ?? e.id),
    ['first', 'Summary', 'Facet: plan → execute', 'compaction:second', 'compaction:child', 'next']);
  assert.deepEqual(entries.flatMap(entry => entry.rewind ? [entry.rewind.itemId] : []), ['raw:2', 'raw:3', 'raw:6']);
  assert.ok(!JSON.stringify(entries).includes('private'));
});

test('a stale sync cannot resurrect consumed input or make an unseen newest item withdrawable', () => {
  const events = new QueueEvents();
  const current = '01a28231-7cd1-7912-b568-fd8931a59588';
  const older = '01a28231-7cd0-7912-b568-fd8931a59588';
  const newer = '01a28231-7ce6-7823-bd30-3522517f916e';
  const tied = '01a28231-7cd1-7fff-b568-fd8931a59588';
  const queue = (...ids) => sessionFromNative({
    state: { flags: [], todos: [] }, turnInFlight: true, history: [],
    sync: { turn: { prompt_id: current }, actions: { can_dequeue_newest: true },
      queue: { revision: '5', items: ids.map(queue_item_id => ({ queue_item_id, content_preview: 'same', image_count: 0 })) } },
  }, { id: 'session', projectPath: '/work' }, undefined, events).queue;
  assert.equal(queue(older, tied, 'opaque'), undefined);
  assert.deepEqual(queue(older, newer).items.map(item => item.id), [newer]);
  assert.equal(queue(newer, 'opaque').canWithdraw, false);
  events.observe({ type: 'pending_turn_input_queued', item_id: tied });
  events.observe({ type: 'pending_turn_input_queued', item_id: 'opaque' });
  events.observe({ type: 'pending_turn_input_drained', item_ids: [newer], subagent_handle: 'child' });
  assert.equal(queue(tied, newer, 'opaque').items.length, 3);
  events.observe({ type: 'pending_turn_input_drained', item_ids: [newer] });
  events.observe({ type: 'pending_turn_input_dequeued', item_id: tied });
  events.observe({ type: 'pending_turn_input_discarded', item_ids: ['opaque'] });
  assert.equal(queue(tied, newer, 'opaque'), undefined);
});

test('queued notifications appear once, without private payloads or a second subagent completion', () => {
  const event = { type: 'notification_queued', notification: {
    id: 'n1', notification_type: { type: 'job_complete', exit_code: 1 },
    summary: 'job build failed\nCheck dependencies', detail: { output_tail: 'private' },
  } };
  const notice = queuedNotice(event);
  assert.equal(notice.failed, true);
  assert.equal(notice.detail, 'Check dependencies');
  assert.ok(!JSON.stringify(notice).includes('private'));
  const thread = new ThreadDiagnostics();
  thread.append(undefined, notice);
  thread.append(undefined, queuedNotice(event));
  assert.deepEqual(thread.merge([]), [notice]);
  assert.equal(queuedNotice({ ...event, subagent_handle: 'worker' }), undefined);
  event.notification.notification_type = { type: 'subagent_complete', handle: 'worker' };
  assert.equal(queuedNotice(event), undefined);
  const completion = { type: 'subagent_complete_v1', handle: 'worker', outcome: { kind: 'failure' }, result_summary: 'Failed to build' };
  const replay = transcript([completion, { type: 'system_reminder', slug: 'notification_drain', body: 'private' }]);
  assert.equal(replay.length, 1);
  assert.equal(replay[0].failed, true);
  assert.equal(replay[0].detail, 'Failed to build');
});

test('compaction progress distinguishes failures from success and excludes subagents', () => {
  assert.equal(compactionEvent({ type: 'compaction_queued' }).active, true);
  assert.equal(compactionEvent({ type: 'compaction_complete', compaction_id: 'done' }).id, 'done');
  const failure = compactionEvent({ type: 'compaction_failed', reason: { type: 'rate_limited', detail: 'private' } });
  assert.equal(failure.active, false);
  assert.match(failure.text, /rate limited/);
  assert.ok(!failure.text.includes('private'));
  assert.equal(compactionEvent({ type: 'compaction_started', subagent_handle: 'other' }), undefined);
});

test('unknown and malformed requests stay with the terminal', () => {
  const pending = pendingRequests([
    { type: 'interrogative', interrogative_type: 'unknown', interrogative_id: 'unknown', question: '?' },
    { type: 'ask_user_question', interrogative_id: 'incomplete', payload: { questions: [] } },
  ]);
  assert.deepEqual(pending, { decisions: [], permissions: [], needsTui: true });
});

test('a stale read cannot resurrect an answered request or cause a second submission', async () => {
  const items = [{ interrogative_type: 'permission', interrogative_id: 'p', question: 'Write?' }];
  const stale = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let reads = 0;
  const writes = [];
  let screen;
  const approvals = new Approvals({
    pendingPermissions: () => ++reads === 1 ? Promise.resolve(items) : stale.promise,
    answerPermission: (id, granted) => { writes.push([id, granted]); return answer.promise; },
  }, value => { screen = value; });
  await approvals.refresh();
  const read = approvals.refresh();
  const submit = approvals.answer('p', true);
  await approvals.answer('p', false);
  answer.resolve();
  await submit;
  stale.resolve(items);
  await read;
  assert.deepEqual(screen.permissions, []);
  await approvals.answer('p', true);
  assert.deepEqual(writes, [['p', true]]);
});
