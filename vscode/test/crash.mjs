import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const filename = fileURLToPath(import.meta.url);
const answer = 'the fixture completed after reattachment';
const prompt = 'hold this turn for the crash fixture';

function deadline(promise, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 30_000);
    }),
  ]).finally(() => clearTimeout(timer));
}

function message(child, kind) {
  return deadline(new Promise((resolve, reject) => {
    const onMessage = (value) => {
      if (value?.kind === 'error') {
        cleanup();
        reject(new Error(value.error));
      } else if (value?.kind === kind) {
        cleanup();
        resolve(value);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`Host exited before ${kind}: ${code ?? signal}`));
    };
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  }), `host ${kind}`);
}

function response(res, tool) {
  const events = [
    { type: 'message_start', message: { id: 'msg_test', role: 'assistant', type: 'message', model: 'test', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  if (tool) {
    events[1].content_block = { type: 'tool_use', name: tool.name, id: tool.id ?? `call_${tool.name}`, input: {} };
    events[2].delta = { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) };
    events[4].delta.stop_reason = 'tool_use';
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

if (process.argv[2] === '--host') {
  const native = createRequire(import.meta.url)('../native/polytoken.node');
  try {
    if (process.argv[3] === 'start') {
      const session = await native.createSession(process.argv[4]);
      const promptId = await session.prompt(prompt);
      process.send({ kind: 'started', id: session.id, promptId });
      await once(process, 'message');
    } else if (process.argv[3] === 'parallel') {
      const other = await native.createSession(process.argv[4]);
      const activity = async () => (await native.sessionActivity({ [other.id]: process.argv[4] }))[other.id];
      assert.equal((await activity()).busy, false);
      assert.deepEqual(await native.sessionActivity({ [other.id]: path.join(process.argv[4], 'nested') }), {});
      const diagnostics = async () => JSON.parse(await other.diagnostics());
      const catalogStatus = await diagnostics();
      assert.equal(catalogStatus.providers.mock, 2);
      const { inspectionReport } = createRequire(import.meta.url)('../dist/diagnostics.js');
      const report = async section => inspectionReport(section, await other.inspect(section));
      assert.ok(JSON.parse(await other.inspect('version')).version);
      await assert.rejects(other.reportFeedback('  '), /empty/);
      assert.match(await report('plugins'), /plugins/i);
      assert.match(await report('lsp'), /Language servers/);
      assert.match(await report('tools'), /ask_user_question/);
      await assert.rejects(other.inspect('/state'), /Unknown inspection section/);
      assert.equal(catalogStatus.servers.find(server => server.server_name === 'fixture').status, 'disabled');
      await assert.rejects(other.changeMcpServer('../turn', 'enable'), /Invalid MCP/);
      await assert.rejects(other.changeMcpServer('fixture', '../terminate'), /Unknown MCP action/);
      await assert.rejects(other.changeMcpServer('missing', 'enable'), /Unknown MCP server/);
      for (const [action, status] of [['enable', 'connected'], ['disconnect', 'disconnected'],
        ['reconnect', 'connected'], ['disable', 'disabled']]) {
        await other.changeMcpServer('fixture', action);
        await deadline((async () => {
          for (;;) {
            const server = (await diagnostics()).servers.find(server => server.server_name === 'fixture');
            if (server.status === status) {
              if (status === 'connected') {
                assert.equal(server.tool_count, 1);
                assert.match(await report('tools'), /mcp__fixture__probe/);
              }
              break;
            }
            await wait(100);
          }
        })(), `MCP ${action}`);
      }
      const before = JSON.parse(await other.snapshot());
      const refresh = async () => JSON.parse(await other.snapshot(before.historyRevision, before.history.length));
      assert.equal((await refresh()).history, null);
      assert.deepEqual(JSON.parse(await other.snapshot(before.historyRevision, before.history.length + 1)).history, before.history);
      assert.equal(before.turnInFlight, false);
      const local = JSON.parse(await other.localShell('printf private-marker', false));
      assert.equal(local.stdout, 'private-marker');
      assert.equal(local.shared_with_agent, false);
      await assert.rejects(other.localShell('  ', false));
      const shared = JSON.parse(await other.localShell('printf shared-marker; printf failure >&2; false', true));
      assert.equal(shared.exit_code, 1);
      const shellSnapshot = await refresh();
      assert.equal(shellSnapshot.turnInFlight, false);
      assert.ok(!JSON.stringify(shellSnapshot.history).includes('private-marker'));
      const { transcript } = createRequire(import.meta.url)('../dist/protocol.js');
      const outputEntry = transcript(shellSnapshot.history).find(entry => entry.kind === 'shell');
      assert.equal(outputEntry.source, 'Shared');
      assert.equal(outputEntry.exitCode, 1);
      assert.equal(outputEntry.stdout, 'shared-marker');
      assert.equal(outputEntry.stderr, 'failure');
      assert.ok(before.state.available_subagents.includes('critic'));
      assert.ok(before.state.model_groups.includes('reviewers'));
      assert.ok(before.state.available_models.some(model => model.label.includes('mocktest')));
      const catalog = await deadline((async () => {
        for (;;) {
          const page = JSON.parse(await other.searchFiles('reference & notes'));
          if (!page.building) return page;
          await wait(100);
        }
      })(), 'file catalogue');
      assert.deepEqual(catalog.files, ['nested/reference & notes.md']);
      assert.ok((await native.listSessions()).some(row => row.id === other.id && row.projectPath === process.argv[4]));
      assert.ok(!before.history.some(item => item.content === prompt));
      const active = await native.listSessions(process.argv[4]);
      assert.equal(active.filter(row => row.isLive).length, 2);
      assert.notEqual(other.id, process.argv[5]);
      const settings = JSON.parse(await other.settings());
      assert.equal(settings.model.value, 'mocktest');
      const { modelOptions } = createRequire(import.meta.url)('../dist/modelOptions.js');
      const options = async () => modelOptions(await other.modelOptions());
      assert.ok((await options()).options.some(item => item.key === 'speed' && item.values.includes('fast')));
      await assert.rejects(other.setModelOption('second', 'speed', 'fast'), /Model changed/);
      await other.setModelOption('mocktest', 'speed', 'fast');
      assert.equal((await options()).options.find(item => item.key === 'speed').explicit, 'fast');
      await other.setModelOption('mocktest', 'speed');
      assert.equal((await options()).options.find(item => item.key === 'speed').explicit, undefined);
      assert.ok(settings.facet.options.some(facet => facet.value === settings.facet.value));
      assert.ok(settings.permission.options.some(mode => mode.value === 'standard'));
      await other.setSetting('model', 'second');
      assert.equal(JSON.parse(await other.settings()).model.value, 'second');
      await other.setSetting('model', 'mocktest');
      await assert.rejects(other.setSetting('permission', 'invalid'));
      assert.equal(JSON.parse(await other.settings()).permission.value, settings.permission.value);
      await other.command('title', 'Monitor fixture');
      assert.equal(JSON.parse(await other.snapshot()).state.session_title, 'Monitor fixture');
      await assert.rejects(other.command('quit', ''));
      const { Approvals } = createRequire(import.meta.url)('../dist/permissions.js');
      let pending;
      const approvals = new Approvals(other, state => { pending = state; });
      const notifications = JSON.parse(await other.notificationAutodrain());
      await other.notificationAutodrain(!notifications.enabled);
      assert.deepEqual(JSON.parse(await other.notificationAutodrain()), {
        enabled: !notifications.enabled, config_default: notifications.config_default,
      });
      await other.notificationAutodrain(notifications.enabled);
      assert.equal(await other.planHandoff(), false);
      await other.planHandoff(true);
      assert.equal(JSON.parse(await other.snapshot()).state.adventurous_handoff_active, false);
      await other.setSetting('facet', 'plan');
      await other.planHandoff(true);
      assert.equal(await other.planHandoff(), true, 'repeated requests must not invert the flag');
      assert.equal(JSON.parse(await other.snapshot()).state.adventurous_handoff_active, true);
      await other.planHandoff(false);
      assert.equal(await other.planHandoff(), false);
      // Let the provider hold the active turn before exercising its queue.
      const reviewStarted = once(process, 'message');
      assert.equal(await other.submitReview('Please reconsider the outline.'), false);
      await deadline(reviewStarted, 'review provider request');
      assert.equal(await other.sendFeedback('Add an integration test.'), true);
      const { sessionFromNative } = createRequire(import.meta.url)('../dist/protocol.js');
      const models = sessionFromNative(before, { id: other.id, projectPath: process.argv[4] }).referenceModels;
      const second = models.find(model => model.label.includes('second'));
      assert.deepEqual(second.levels, ['none', 'low', 'high', 'max']);
      assert.equal(second.defaultLevel, 'high');
      const queue = async () => {
        const snapshot = JSON.parse(await other.snapshot());
        const view = sessionFromNative(snapshot, { id: other.id, projectPath: process.argv[4] });
        assert.equal(view.canQueue, true);
        assert.equal(view.queue?.canWithdraw, true);
        assert.equal(view.queue.revision, snapshot.sync.queue.revision);
        assert.deepEqual(view.queue.items.map(item => item.id), snapshot.sync.queue.items.map(item => item.queue_item_id));
        return snapshot.sync.queue;
      };
      const initial = await queue();
      assert.equal((await activity()).busy, true);
      assert.equal(initial.items.length, 1);
      const draft = 'Withdraw this message. '.repeat(40);
      const draftId = await other.sendMessage(draft);
      const pendingQueue = await queue();
      assert.equal(pendingQueue.items.length, 2);
      assert.equal(draftId, pendingQueue.items[1].queue_item_id);
      await assert.rejects(other.withdrawNewest(initial.revision), /409/);
      const restored = JSON.parse(await other.withdrawNewest(pendingQueue.revision));
      assert.equal(restored.id, pendingQueue.items[1].queue_item_id);
      assert.equal(restored.content, draft);
      assert.deepEqual((await queue()).items, initial.items);
      const edited = restored.content.replaceAll('Withdraw', 'Revise');
      const editedId = await other.sendMessage(edited);
      const revised = await queue();
      assert.notEqual(editedId, draftId);
      assert.deepEqual(revised.items.map(item => item.queue_item_id), [initial.items[0].queue_item_id, editedId]);
      assert.equal(JSON.parse(await other.withdrawNewest(revised.revision)).content, edited);
      const images = [{ media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }];
      const imageId = await other.sendMessage('', JSON.stringify(images));
      const withImage = await queue();
      assert.equal(imageId, withImage.items.at(-1).queue_item_id);
      assert.equal(withImage.items.at(-1).image_count, 1);
      const withdrawn = JSON.parse(await other.withdrawNewest(withImage.revision));
      assert.deepEqual(withdrawn.images, images);
      assert.deepEqual((await queue()).items, initial.items);
      process.send({ kind: 'queued' });
      while (true) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.type === 'session_idle' && JSON.parse(await other.snapshot()).history.some(item =>
            item.type === 'user' && item.content.includes('Add an integration test.'))) break;
      }
      const { Attachments } = createRequire(import.meta.url)('../dist/attachments.js');
      const attachments = new Attachments();
      const large = new Uint8Array(1536 * 1024);
      large.set(Buffer.from(images[0].data, 'base64'));
      attachments.add([
        { name: 'read me.txt', bytes: new TextEncoder().encode('staged for the agent').buffer },
        { name: 'clipboard.png', bytes: Uint8Array.from(Buffer.from(images[0].data, 'base64')).buffer },
        { name: 'clipboard', bytes: large.buffer },
      ]);
      const prepared = await attachments.prepare(attachments.list().map(part => part.id), before.state.session_dir, 'Inspect this image.');
      assert.equal(await readFile(prepared.paths[0], 'utf8'), 'staged for the agent');
      assert.equal(path.extname(prepared.paths[1]), '.png');
      assert.deepEqual(await readFile(prepared.paths[1]), Buffer.from(large));
      const caption = prepared.content;
      for (const file of prepared.paths) assert.ok(caption.includes(JSON.stringify(file)));
      assert.equal(await other.sendMessage(caption, JSON.stringify(prepared.images)), null);
      while (JSON.parse(await other.snapshot()).turnInFlight) assert.ok(await other.nextEvent());
      const imageSnapshot = JSON.parse(await other.snapshot());
      const completed = await activity();
      assert.equal(completed.outcome, 'completed');
      const cached = await native.sessionActivity({ [other.id]: process.argv[4] }, { [other.id]: completed });
      assert.equal(cached[other.id].outcome, 'completed');
      const identity = { id: other.id, projectPath: process.argv[4] };
      assert.equal(sessionFromNative(imageSnapshot, identity).queue, undefined);
      const imagePrompt = imageSnapshot.history.find(item => item.type === 'user' && item.content === caption);
      assert.ok(imagePrompt);
      const { presentAttachments, attachmentPreview } = createRequire(import.meta.url)('../dist/stagedFiles.js');
      const rows = transcript(imageSnapshot.history);
      const staged = presentAttachments(rows, imageSnapshot.state.session_dir);
      const rendered = rows.find(row => row.kind === 'user' && row.promptId === imagePrompt.prompt_id);
      assert.equal(rendered.staged.caption, 'Inspect this image.');
      assert.deepEqual(rendered.staged.files.map(file => file.path), prepared.paths);
      assert.equal(await attachmentPreview(prepared.paths[1], staged), `data:image/png;base64,${Buffer.from(large).toString('base64')}`);
      const recovered = JSON.parse(await other.promptImages());
      assert.equal(recovered[imagePrompt.prompt_id][0].data, images[0].data);
      const planning = await other.prompt('exercise interactive planning');
      const planningResults = [];
      let requestedChanges = false;
      let reviewed = false;
      let answered = false;
      while (true) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.type === 'tool_result' && !event.subagent_handle) planningResults.push(event.content);
        if (event.type === 'turn_outcome_v1' && event.prompt_id === planning) {
          assert.equal(event.outcome, 'completed');
          break;
        }
        if (!['interrogative', 'ask_user_question'].includes(event.type)) continue;
        await approvals.refresh();
        const requestId = event.interrogative_id;
        const request = pending.decisions.find(item => item.interrogative_id === requestId);
        assert.ok(request, `Missing pending ${event.interrogative_type ?? event.type}`);
        if (request.type === 'ask_user_question') {
          assert.equal((await activity()).attention, true);
          // A fresh client can see a drained item and a new, identical prompt in /sync.
          assert.ok(await other.sendMessage('Add an integration test.'));
          const peer = await native.reconnectSession(identity.projectPath, identity.id);
          try {
            const view = sessionFromNative(JSON.parse(await peer.snapshot()), identity);
            assert.equal(view.queue.items.length, 1);
            assert.notEqual(view.queue.items[0].id, initial.items[0].queue_item_id);
            const item = JSON.parse(await peer.withdrawNewest(view.queue.revision));
            assert.equal(item.id, view.queue.items[0].id);
            assert.equal(sessionFromNative(JSON.parse(await peer.snapshot()), identity).queue, undefined);
          } finally {
            peer.detach();
          }
          const questions = request.payload.questions;
          assert.equal(questions.length, 2);
          await assert.rejects(other.answerRequest(requestId, JSON.stringify({ kind: 'permission_answer', granted: true })));
          await approvals.respond(requestId, { kind: 'ask_user_question_answers', answers: [
            { question_id: questions[0].id, selected_option_ids: [questions[0].options[0].id] },
            { question_id: questions[1].id, free_text: 'Test the change' },
          ] });
          answered = true;
        } else {
          assert.equal(request.interrogative_type, 'plan_handoff');
          const plan = approvals.plan(requestId);
          assert.equal(plan, requestedChanges ? '# Revised fixture' : '# Original fixture');
          const { state } = JSON.parse(await other.snapshot());
          assert.equal(state.active_plan, plan);
          assert.equal(state.plan_path, request.plan_handoff.plan_path);
          assert.ok(path.relative(process.argv[4], state.plan_path).startsWith('..'));
          if (!requestedChanges) {
            await writeFile(state.plan_path, '# Original fixture\n\nHuman note.');
            await approvals.respond(requestId, { kind: 'plan_handoff_answer',
              decision: { refuse: { feedback: 'Plan 1:3\n> Original\nUse Revised instead. I added a human note.' } } });
            requestedChanges = true;
          } else {
            await approvals.respond(requestId, { kind: 'plan_handoff_answer', decision: 'implement_current_context' });
            reviewed = true;
          }
        }
      }
      assert.ok(answered && reviewed, `Expected questions and a plan handoff: ${JSON.stringify(planningResults)}`);
      assert.equal(JSON.parse(await other.settings()).facet.value, 'execute');
      const id = await other.prompt('exercise activity monitor');
      const { queuedNotice } = createRequire(import.meta.url)('../dist/protocol.js');
      const notices = [];
      let childDone = false;
      let commandDone = false;
      let parentDone = false;
      let allowedWrite = false;
      while (!childDone || !commandDone || !parentDone) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.type === 'notification_queued') {
          const notice = queuedNotice(event);
          if (notice) notices.push(notice);
        }
        if (event.type === 'subagent_completed') childDone = true;
        if (event.type === 'interrogative' && event.interrogative_type === 'permission') {
          await approvals.refresh();
          const request = pending.permissions.find(item => item.id === event.interrogative_id);
          assert.ok(request);
          await approvals.answer(request.id, true);
          assert.ok(!pending.permissions.some(item => item.id === request.id));
          if (request.question.includes('approval.txt')) allowedWrite = true;
        }
        if (event.type === 'turn_outcome_v1' && event.prompt_id === id) {
          assert.equal(event.outcome, 'completed');
          parentDone = true;
        }
        if (event.type === 'job_completed' || parentDone) {
          commandDone = JSON.parse(await other.jobs()).some(job => job.kind === 'shell' && job.status.status === 'completed');
        }
      }
      const { ActivityMonitor } = createRequire(import.meta.url)('../dist/activity.js');
      const snapshot = JSON.parse(await other.snapshot());
      assert.ok(allowedWrite, 'expected a permission request for the out-of-project fixture');
      assert.equal(await readFile(path.resolve(process.argv[4], '../approval.txt'), 'utf8'), 'approved\n');
      const view = sessionFromNative(snapshot, { id: other.id, projectPath: process.argv[4] });
      assert.equal(path.resolve(process.argv[4], view.cwd), path.join(process.argv[4], 'nested'));
      const tool = name => view.messages.find(m => m.kind === 'tool' && m.title === name);
      const lifecycle = view.messages.filter(m => m.kind === 'notice' && m.text.includes('critic:review'));
      assert.equal(lifecycle.length, 2);
      assert.ok(lifecycle[0].model.includes('mocktest'));
      assert.ok(lifecycle[1].detail.includes(answer));
      assert.ok(!notices.some(item => item.text.includes('critic:review')));
      const command = view.messages.find(m => m.kind === 'shell' && m.command === 'printf monitor-ok');
      assert.equal(command.source, 'Agent');
      assert.match(command.stdout, /backgrounded/);
      const foreground = view.messages.find(m => m.kind === 'shell' && m.command === 'printf foreground');
      assert.equal(foreground.stdout, 'foreground');
      assert.equal(foreground.exitCode, 0);
      assert.equal(tool('subagent').input.find(field => field.label === 'prompt').value, 'Review the fixture');
      assert.equal(tool('glob').summary, '1 file');
      assert.deepEqual(tool('glob').locations, [{ path: 'monitor.txt' }]);
      assert.equal(tool('file_write').diff.files[0].lines.find(line => line.kind === 'added').text, 'approved');
      assert.equal(tool('file_write').editCallId, 'call_file_write');
      const indexed = Promise.withResolvers();
      let update;
      const monitor = new ActivityMonitor(other, activity => {
        if (activity.detail?.state !== 'loading') update.resolve(activity);
      }, error => update.reject(error), undefined, (job, calls) => indexed.resolve({ job, calls }));
      async function inspect(action) {
        update = Promise.withResolvers();
        action();
        return deadline(update.promise, 'monitor update');
      }
      try {
        monitor.refresh(snapshot.history);
        const { job, calls: workerCalls } = await deadline(indexed.promise, 'background worker edits');
        assert.equal(job.subagentHandle, 'critic:review');
        assert.ok(tool('subagent').spawnHandles?.includes(job.subagentHandle));
        assert.equal(workerCalls[0].editCallId, 'worker_edit');
        assert.equal(workerCalls[0].diff.files[0].path, path.join(process.argv[4], 'nested', 'worker.txt'));
        assert.equal(workerCalls[0].diff.files[0].lines[0].text, 'worker line');
        const { jobs } = await inspect(() => monitor.show(true));
        const shell = jobs.find(job => job.kind === 'shell' && job.status === 'completed');
        const background = jobs.find(job => job.kind === 'shell' && job.status === 'running');
        const child = jobs.find(job => job.kind === 'subagent');
        assert.ok(child.spawnModel?.includes('mocktest'), `Unexpected launch model: ${child.spawnModel}`);
        assert.equal(tool('subagent').spawnModel, child.spawnModel);
        assert.ok(background, 'expected the cancellable shell job');
        await inspect(() => monitor.select(background.handle));
        await monitor.stop(background.handle);
        await deadline((async () => {
          for (;;) {
            const job = JSON.parse(await other.jobs()).find(row => row.handle === background.handle);
            if (job.status.status === 'cancelled') break;
            assert.equal(job.status.status, 'running');
            await wait(100);
          }
        })(), 'job cancellation');
        await assert.rejects(other.cancelJob('../turn'), /Invalid job handle/);
        assert.equal(shell.exitCode, 0);
        const output = await inspect(() => monitor.select(shell.handle));
        assert.equal(output.detail.stdout, 'monitor-ok');
        const worker = await inspect(() => monitor.revealEdit(child.subagentHandle, 'worker_edit'));
        assert.equal(worker.revealEdit, 'worker_edit');
        assert.equal(worker.selectedHandle, child.handle);
        assert.ok(worker.detail.messages.some(message => message.kind === 'assistant' && message.text === answer));
      } finally {
        monitor.show(false);
      }
      const target = view.messages.find(message => message.kind === 'user' && message.promptId === id);
      assert.equal(target?.text, 'exercise activity monitor');
      while (JSON.parse(await other.snapshot()).turnInFlight) {
        const next = await other.nextEvent();
        assert.ok(next);
      }
      const point = target.rewind;
      const todo = JSON.parse(await other.snapshot()).state.todos.find(item => item.title === 'Temporary task');
      assert.ok(todo);
      await assert.rejects(other.deleteTodo(-1));
      await other.deleteTodo(todo.id);
      assert.ok(!JSON.parse(await other.snapshot()).state.todos.some(item => item.id === todo.id));
      await assert.rejects(other.rewind(point, before.historyRevision), /history changed/);
      await other.setSetting('model', 'second');
      assert.equal(JSON.parse(await other.settings()).model.value, 'second');
      const current = JSON.parse(await other.snapshot());
      assert.ok(current.history.some(item => item.type === 'user' && item.prompt_id === id));
      const indexPath = path.join(process.argv[4], 'attribution.sqlite');
      const indexSaved = () => native.indexSavedEdits(indexPath, path.dirname(before.state.session_dir),
        process.argv[4], other.id, 'Saved fixture');
      const matches = async file => JSON.parse(await native.matchEdits(indexPath, file, await readFile(file, 'utf8')));
      const parentFile = path.resolve(process.argv[4], '../approval.txt');
      const workerFile = path.join(process.argv[4], 'nested', 'worker.txt');
      assert.equal(await indexSaved(), true);
      assert.equal((await matches(parentFile))[0]?.callId, 'call_file_write');
      assert.equal((await matches(workerFile))[0]?.worker, 'critic:review');
      const savedPreviews = async (pathName, handle) => JSON.parse(await native.savedEditPreviews(
        path.dirname(before.state.session_dir), process.argv[4], other.id, pathName, handle));
      const [workerPreview] = await savedPreviews(workerFile, 'critic:review');
      assert.equal(workerPreview.callId, 'worker_edit');
      assert.equal(workerPreview.preview.lines[0].added, 'worker line');
      assert.equal((await savedPreviews(parentFile))[0].callId, 'call_file_write');
      assert.deepEqual(await savedPreviews(workerFile), []);
      assert.equal(await indexSaved(), false);
      await other.rewind(point, current.historyRevision);
      assert.equal(await indexSaved(), true);
      assert.deepEqual(await matches(parentFile), []);
      assert.deepEqual(await matches(workerFile), []);
      const rewound = JSON.parse(await other.snapshot());
      const restoredSettings = JSON.parse(await other.settings());
      assert.equal(restoredSettings.model.value, 'mocktest');
      assert.equal(restoredSettings.reasoning, undefined);
      assert.ok(!rewound.history.some(item => item.prompt_id === id));
      assert.ok(rewound.history.some(item => item.type === 'user' && item.prompt_id === planning));
      assert.equal(await readFile(path.resolve(process.argv[4], '../approval.txt'), 'utf8'), 'approved\n');
      await other.command('compact', 'hold-for-cancellation');
      let cancellingId;
      for (;;) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.subagent_handle || !event.type.startsWith('compaction_')) continue;
        if (event.type === 'compaction_started') {
          cancellingId = event.compaction_id;
          await other.cancelCompaction(cancellingId);
        } else if (event.type === 'compaction_cancelled') {
          assert.ok(cancellingId);
          assert.equal(event.compaction_id, cancellingId);
          break;
        } else assert.equal(event.type, 'compaction_queued');
      }
      await other.command('compact', '');
      let compactId;
      for (;;) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.subagent_handle || !event.type.startsWith('compaction_')) continue;
        if (event.type === 'compaction_started') compactId = event.compaction_id;
        if (event.type === 'compaction_complete') {
          assert.ok(compactId);
          assert.equal(event.compaction_id, compactId);
          break;
        }
        assert.ok(['compaction_started', 'compaction_retry', 'compaction_queued'].includes(event.type),
          `${event.type}: ${event.reason?.type ?? event.reason}`);
      }
      const compacted = sessionFromNative(JSON.parse(await other.snapshot()), { id: other.id, projectPath: process.argv[4] });
      const marker = compacted.messages.find(message => message.id === `compaction:${compactId}`);
      assert.equal(marker?.kind, 'compaction');
      assert.ok(marker.summary?.includes(answer));
      const historySnapshot = async () => JSON.parse(await other.snapshot());
      async function rewindBoundary(type) {
        const prior = await historySnapshot();
        const boundary = prior.history.findLast(item => item.type === type);
        assert.ok(boundary, `Missing ${type}`);
        const entries = sessionFromNative(prior, { id: other.id, projectPath: process.argv[4] }).messages;
        const target = type === 'facet_switch' ? entries.findLast(entry => entry.kind === 'notice' && entry.text.startsWith('Facet:')) :
          entries.find(entry => entry.rewind?.itemId === boundary.item_id);
        assert.ok(target, `Missing ${type} action`);
        const index = prior.history.findIndex(item => item.item_id === target.rewind.itemId);
        assert.ok(index > 0);
        await other.rewind(target.rewind, prior.historyRevision);
        const after = await historySnapshot();
        assert.deepEqual(after.history.slice(0, index).map(item => item.type),
          prior.history.slice(0, index).map(item => item.type));
        assert.notEqual(after.history[index]?.type, prior.history[index].type);
      }
      await rewindBoundary('compaction_fencepost');
      await other.command('clear', '');
      await rewindBoundary('context_cleared');
      await other.setSetting('facet', 'plan');
      await rewindBoundary('facet_switch');
      assert.equal(JSON.parse(await other.settings()).facet.value, 'execute');
      assert.deepEqual((await historySnapshot()).history.map(item => item.type), rewound.history.map(item => item.type));
      await rewindBoundary('facet_switch');
      assert.equal(JSON.parse(await other.settings()).facet.value, 'plan');
      const { providerNotice } = createRequire(import.meta.url)('../dist/provider.js');
      const rejected = await other.prompt('exercise provider rejection');
      const failures = new Map();
      let ended = false;
      while (!ended || !failures.has(rejected)) {
        const { event } = JSON.parse(await other.nextEvent());
        if (event.prompt_id !== rejected || event.subagent_handle) continue;
        const notice = providerNotice(event);
        if (notice?.level === 'error') failures.set(rejected, notice.text);
        if (event.type === 'turn_outcome_v1') {
          assert.equal(event.outcome, 'errored');
          ended = true;
        }
      }
      const failed = sessionFromNative(JSON.parse(await other.snapshot()), { id: other.id, projectPath: process.argv[4] }, failures);
      assert.equal((await activity()).outcome, 'errored');
      const failure = failed.messages.findLast(message => message.kind === 'failure');
      assert.match(failure?.text, /authentication|401/i);
      assert.ok(!failure.text.includes('sensitive fixture'));
      const prior = await historySnapshot();
      const ask = prior.history.find(item => item.blocks?.some(block => block.name === 'ask_user_question'));
      const callId = ask.blocks.find(block => block.name === 'ask_user_question').id;
      await assert.rejects(other.rewind({ itemId: ask.item_id, callId: 'wrong' }, prior.historyRevision), /Unknown question/);
      const askTool = failed.messages.find(entry => entry.rewind?.callId === callId);
      assert.equal(askTool.brief, 'Choose one');
      await other.rewind(askTool.rewind, prior.historyRevision);
      const question = await deadline((async () => {
        for (;;) {
          const { event } = JSON.parse(await other.nextEvent());
          if (event.type === 'ask_user_question') return event;
          assert.notEqual(event.type, 'session_idle', 'model did not re-ask the question');
        }
      })(), 're-asked question');
      assert.equal(question.payload.questions[0].question, 'Choose one');
      await approvals.refresh();
      await approvals.respond(question.interrogative_id, { kind: 'ask_user_question_answers', answers: [
        { question_id: 'direction', selected_option_ids: ['b'] },
        { question_id: 'notes', free_text: 'Revised answer' },
      ] });
      while ((await historySnapshot()).turnInFlight) assert.ok(await other.nextEvent());
      const replay = await historySnapshot();
      assert.ok(JSON.stringify(replay.history).includes('Revised answer'));
      const replayed = sessionFromNative(replay, { id: other.id, projectPath: process.argv[4] }).messages;
      const disclosure = replayed.findIndex(entry => entry.kind === 'notice' && entry.text.includes('Rewound'));
      assert.ok(disclosure >= 0);
      assert.equal(replayed[disclosure].rewind, undefined);
      assert.ok(!replayed.slice(disclosure).some(entry => entry.kind === 'user'));
      assert.ok(replayed.slice(disclosure).some(entry => entry.rewind?.callId === 'reasked'));
      const detached = other.nextEvent();
      other.detach();
      await detached;
      assert.equal(await other.nextEvent(), null);
      await assert.rejects(other.prompt('must never be delivered'));
      const ref = { projectPath: process.argv[4], sessionId: other.id };
      const outputPath = path.join(ref.projectPath, 'saved conversation.html');
      let confirm = false;
      const dialogs = {
        EventEmitter: class { dispose() {} fire() {} },
        Uri: { file: p => ({ fsPath: p }), joinPath: (base, file) => ({ fsPath: path.join(base.fsPath, file) }) },
        window: {
          showInputBox: () => 'Sidebar title',
          showWarningMessage: (_message, _options, action) => confirm ? action : undefined,
          showSaveDialog: () => ({ scheme: 'file', fsPath: outputPath }),
          showInformationMessage() {},
        },
      };
      const load = Module._load;
      Module._load = function (request, ...args) {
        return request === 'vscode' ? dialogs : load.call(this, request, ...args);
      };
      let sessions;
      try {
        const { Sessions } = createRequire(import.meta.url)('../dist/sessions.js');
        sessions = new Sessions();
      } finally {
        Module._load = load;
      }
      const listed = async () => (await native.listSessions(ref.projectPath)).find(row => row.id === other.id);
      await sessions.edit('rename', ref);
      assert.equal((await listed()).title, 'Sidebar title');
      await sessions.edit('star', ref);
      assert.equal((await listed()).starred, true);
      await sessions.edit('star', ref);
      assert.equal((await listed()).starred, true, 'a stale star action must not unstar the session');
      await sessions.edit('unstar', ref);
      assert.equal((await listed()).starred, false);
      await sessions.stop(ref, () => assert.fail('dismissed stop closed a tab'));
      assert.equal((await listed()).isLive, true);
      await assert.rejects(native.reconnectSession(path.join(ref.projectPath, 'nested'), other.id), /roots must match/);
      await assert.rejects(native.stopSession(path.join(ref.projectPath, 'nested'), other.id), /roots must match/);
      confirm = true;
      const closed = [];
      await sessions.stop(ref, id => closed.push(id));
      assert.deepEqual(closed, [other.id]);
      await indexSaved();
      await assert.rejects(native.reconnectSession(ref.projectPath, other.id), /not running/);
      assert.equal(await activity(), undefined);
      confirm = false;
      await sessions.edit('star', ref);
      assert.equal((await listed()).isLive, false, 'cancelling must leave the session stopped');
      assert.equal((await listed()).starred, false);
      const { searchSessions, matchingRow } = createRequire(import.meta.url)('../dist/sessionSearch.js');
      const row = { ...ref, label: 'Sidebar title' };
      for (const query of ['private-marker', 'the user rewound the session', 'staged for the agent']) {
        assert.deepEqual((await searchSessions([row], query, new AbortController().signal)).hits, []);
      }
      for (const [query, source] of [['SIDEBAR TITLE', 'title'], ['integration test.', 'user'], [answer, 'assistant']]) {
        const { hits, skipped } = await searchSessions([row], query, new AbortController().signal);
        assert.equal(skipped, 0);
        assert.equal(hits[0]?.source, source);
        if (source !== 'title') assert.equal(matchingRow(replayed, hits[0], query)?.kind, source);
      }
      assert.equal((await listed()).isLive, false, 'search must not resume a stopped daemon');
      await assert.rejects(native.stopSession(ref.projectPath, other.id), /not running/);
      await sessions.exportHtml(ref);
      const html = await readFile(outputPath, 'utf8');
      assert.match(html, /<html/i);
      assert.ok(html.includes(other.id));
      assert.equal((await listed()).isLive, false);
      const resumed = await native.attachSession(ref.projectPath, other.id);
      assert.equal(resumed.id, other.id);
      assert.equal(JSON.parse(await resumed.snapshot()).state.session_title, 'Sidebar title');
      resumed.detach();
      sessions.dispose();
      process.send({ kind: 'independent' });
    } else {
      const session = await native.reconnectSession(process.argv[4], process.argv[5]);
      const snapshot = JSON.parse(await session.snapshot());
      process.send({ kind: 'attached', id: session.id, snapshot });
      await once(process, 'message');
      let text = '';
      while (true) {
        const raw = await session.nextEvent();
        if (raw === null) throw new Error('Event stream ended before turn completion');
        const { event } = JSON.parse(raw);
        if (event.type === 'content_block_delta' && event.delta?.type === 'text') {
          text += event.delta.text;
        }
        if (event.type === 'turn_outcome_v1' && event.prompt_id === process.argv[6]) {
          const snapshot = JSON.parse(await session.snapshot());
          process.send({ kind: 'completed', event, text, snapshot });
          break;
        }
      }
      await session.detach();
    }
  } catch (error) {
    process.send({ kind: 'error', error: error.stack ?? String(error) }, () => process.exit(1));
  }
} else {
  test('reattaches to a running turn after the Node host is killed', { skip: process.platform !== 'linux', timeout: 90_000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'polytoken-crash-'));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    await mkdir(path.join(home, '.config', 'polytoken'), { recursive: true });
    await mkdir(project);
    await mkdir(path.join(project, 'nested'));
    await writeFile(path.join(project, 'nested', 'reference & notes.md'), 'fixture');
    await writeFile(path.join(project, 'monitor.txt'), 'fixture');
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_RUNTIME_DIR: root,
      TMPDIR: root,
      POLYTOKEN_DATA_PATH: path.join(root, 'data'),
    };
    const children = [];
    const sockets = new Set();
    const server = http.createServer();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    let held;
    let heldReview;
    let deliveredReview = false;
    const planningCalls = [
      { name: 'ask_user_question', input: { questions: [
        { id: 'direction', question: 'Choose one', mode: 'single_select', options: [
          { id: 'a', label: 'First', description: 'First choice' },
          { id: 'b', label: 'Second', description: 'Second choice' },
        ] },
        { id: 'notes', question: 'What else?', mode: 'text' },
      ] } },
      { name: 'write_plan', input: { content: '# Original fixture' } },
      { name: 'handoff_plan', id: 'first_review', input: { facet: 'execute' } },
      { name: 'write_plan', id: 'revised_plan', input: { content: '# Revised fixture' } },
      { name: 'handoff_plan', input: { facet: 'execute', confirm_plan_path: 'plan-002.md' } },
    ];
    const calls = [
      { name: 'glob', input: { pattern: '*.txt' } },
      { name: 'todo_create', input: { title: 'Temporary task', description: 'Exercise deletion' } },
      { name: 'file_write', input: { path: path.join(root, 'approval.txt'), content: 'approved\n' } },
      { name: 'pushd', input: { path: 'nested' } },
      { name: 'shell_exec', id: 'foreground', input: { command: 'printf foreground' } },
      { name: 'shell_exec', input: { command: 'printf monitor-ok', background: true, name: 'monitor' } },
      { name: 'shell_exec', id: 'cancellable_shell', input: { command: 'sleep 60', background: true, name: 'cancellable' } },
      { name: 'subagent', input: { subagent_type: 'critic', name: 'review', prompt: 'Review the fixture' } },
    ];
    let childWrite = false;
    let providerReady;
    let receivedFeedback = false;
    const providerRequest = new Promise((resolve) => { providerReady = resolve; });
    server.on('request', async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      if (body.includes('hold-for-cancellation')) return;
      const tools = payload.tools ?? [];
      if (!childWrite && tools.some(tool => tool.name === 'file_write') &&
          !tools.some(tool => tool.name === 'shell_exec') && body.includes('Review the fixture')) {
        childWrite = true;
        response(res, { name: 'file_write', id: 'worker_edit', input: { path: 'worker.txt', content: 'worker line\n' } });
        return;
      }
      const directive = payload.messages.at(-1)?.content?.[0]?.text;
      if (directive?.includes('Re-ask that exact question') && tools.some(tool => tool.name === 'ask_user_question')) {
        const input = JSON.parse(directive.slice(directive.indexOf('{'), directive.lastIndexOf('}') + 1));
        response(res, { name: 'ask_user_question', id: 'reasked', input });
        return;
      }
      if (JSON.stringify(payload.messages).includes('exercise provider rejection')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'sensitive fixture' } }));
        return;
      }
      if (JSON.stringify(payload.messages).includes('Add an integration test.') && tools.some(tool => tool.name === 'write_plan')) {
        deliveredReview = true;
      }
      if (JSON.stringify(payload.messages).includes('exercise activity monitor') &&
          tools.some(tool => tool.name === 'shell_exec') && !tools.some(tool => tool.name === '_infer_title')) {
        response(res, calls.shift());
      } else if (JSON.stringify(payload.messages).includes('exercise interactive planning') &&
          tools.some(tool => tool.name === 'write_plan') && !tools.some(tool => tool.name === '_infer_title')) {
        if (JSON.stringify(payload.messages).includes('Use Revised instead.')) receivedFeedback = true;
        response(res, planningCalls.shift());
      } else if (JSON.stringify(payload.messages).includes('Please reconsider the outline.') &&
          tools.some(tool => tool.name === 'write_plan') && !heldReview) {
        heldReview = res;
        parallel.send('review started');
      } else if (JSON.stringify(payload.messages).includes(prompt) &&
          tools.length > 0 && !tools.some((tool) => tool.name === '_infer_title') && !held) {
        held = res;
        providerReady();
      } else {
        response(res);
      }
    });
    t.after(async () => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await deadline(exited, 'host cleanup');
        }
      }
      const reap = spawnSync('polytoken', ['reap', '--force'], { env, cwd: project, encoding: 'utf8', timeout: 15_000 });
      // A child job can delay daemon shutdown beyond reap's grace period.
      let remaining;
      for (let i = 0; i < 24; i++) {
        const result = spawnSync('polytoken', ['sessions', '--format', 'json'], { env, cwd: project, encoding: 'utf8', timeout: 15_000 });
        assert.equal(result.status, 0, result.stderr || String(result.error));
        remaining = JSON.parse(result.stdout);
        if (!remaining.length) break;
        await wait(250);
      }
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
      assert.deepEqual(remaining, [], `test daemons survived cleanup: ${reap.stderr || reap.error}`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const agents = path.join(home, '.config', 'polytoken', 'subagents');
    await mkdir(agents);
    const mcp = path.join(root, 'server.cjs');
    await writeFile(mcp, `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === 'initialize' ? {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' }
        } : method === 'tools/list' ? {
          tools: [{ name: 'probe', description: 'Test tool', inputSchema: { type: 'object', properties: {} } }]
        } : {};
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    `);
    await writeFile(path.join(agents, 'critic.md'), '---\nname: critic\npolytoken:\n  tools: [file_write]\n---\nReview the fixture.\n');
    await writeFile(path.join(home, '.config', 'polytoken', 'config.yaml'), `
defaults: {full: mocktest}
modelgroups: {reviewers: [mocktest, second]}
mcp_servers:
  fixture:
    transport: stdio
    default_enabled: false
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(mcp)}]
updates: {automatic_check: false}
daemon:
  scratch_space: false
  goal_driver: {max_continuations_per_goal: 0}
providers:
  mock:
    kind: {type: custom_anthropic_compatible}
    url: http://127.0.0.1:${server.address().port}
    auth: {type: static_key, key: unused}
models:
  mocktest:
    provider: mock
    provider_name: test
    supports_vision: true
    class: full
    variant: claude
    context_window: 100000
    max_output_tokens_per_turn: 4096
  second:
    provider: mock
    provider_name: second
    reasoning: {type: effort, can_disable: true, levels: [low, high, max], default_level: high, effort_set: zai_glm_5_4}
    class: full
    variant: claude
    context_window: 100000
    max_output_tokens_per_turn: 4096
`);
    if (process.env.POLYTOKEN_TEST_VSCODE) {
      const extension = path.resolve(path.dirname(filename), '..');
      const editorProject = path.join(root, 'editor');
      await mkdir(editorProject);
      const code = spawn(process.env.POLYTOKEN_TEST_VSCODE, [
        `--user-data-dir=${root}/user-data`, `--extensions-dir=${root}/extensions`,
        `--extensionDevelopmentPath=${extension}`, `--extensionTestsPath=${extension}/test/editors.cjs`,
        '--disable-workspace-trust', '--disable-extensions', '--disable-gpu', '--disable-telemetry',
        '--skip-welcome', '--skip-release-notes', editorProject,
      ], {
        env: { ...env, VSCODE_CLI: '1', DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY },
        stdio: 'inherit',
      });
      children.push(code);
      assert.equal((await deadline(once(code, 'exit'), 'VS Code integration'))[0], 0);
      const listed = spawnSync('polytoken', ['sessions', '--format', 'json'], {
        env, cwd: editorProject, encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(listed.status, 0, listed.stderr);
      const rows = JSON.parse(listed.stdout).filter(row => row.project_path === editorProject);
      assert.equal(new Set(rows.map(row => row.session_id)).size, 2, 'VS Code must leave two sessions running');
    }
    const host = (...args) => {
      const child = fork(filename, ['--host', ...args], { env, cwd: project, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      children.push(child);
      return child;
    };
    const first = host('start', project);
    const started = await message(first, 'started');
    await deadline(providerRequest, 'provider request');
    assert.ok(started.id);
    assert.ok(started.promptId);
    const parallel = host('parallel', project, started.id);
    await message(parallel, 'queued');
    response(heldReview);
    await message(parallel, 'independent');
    assert.ok(deliveredReview, 'queued feedback must reach the same session');
    assert.ok(receivedFeedback, 'review feedback must reach the model in the planning turn');
    const daemonPid = () => {
      const result = spawnSync('polytoken', ['sessions', '--format', 'json'], { env, cwd: project, encoding: 'utf8', timeout: 15_000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      return JSON.parse(result.stdout).find((session) => session.session_id === started.id)?.pid;
    };
    const pid = daemonPid();
    assert.ok(pid, 'daemon must be running before the host is killed');
    const exited = once(first, 'exit');
    first.kill('SIGKILL');
    assert.equal((await deadline(exited, 'crashed host'))[1], 'SIGKILL');

    const second = host('attach', project, started.id, started.promptId);
    const attached = await message(second, 'attached');
    assert.equal(attached.id, started.id);
    assert.equal(daemonPid(), pid, 'reattachment must use the original daemon');
    assert.equal(attached.snapshot.sync.turn.prompt_id, started.promptId);
    assert.notEqual(attached.snapshot.sync.turn.phase, 'idle');
    const completed = message(second, 'completed');
    second.send('continue');
    response(held);
    const result = await completed;
    assert.equal(result.event.outcome, 'completed');
    assert.equal(result.text, answer);
    const { sessionFromNative } = createRequire(import.meta.url)('../dist/protocol.js');
    const identity = { id: started.id, projectPath: project };
    const busy = sessionFromNative(attached.snapshot, identity);
    assert.equal(busy.status, 'busy');
    assert.ok(busy.messages.some(item => item.kind === 'user' && item.text === prompt));
    const finished = sessionFromNative(result.snapshot, identity);
    assert.ok(finished.messages.some(item => item.kind === 'assistant' && item.text === answer));
  });
}
