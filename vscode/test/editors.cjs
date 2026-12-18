const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const vscode = require("vscode");
const native = require("../native/polytoken.node");

exports.run = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  assert.equal(process.env.POLYTOKEN_DATA_PATH, path.resolve(root, "../data"));
  assert.equal(process.env.HOME, path.resolve(root, "../home"));
  const sessions = () => native.listSessions(root);
  assert.deepEqual(await sessions(), [], "This test requires an empty, isolated project");
  const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
    .filter(tab => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes("polytoken.session"));
  function waitForTabs(count, title) {
    const ready = () => tabs().length === count && (!title || tabs().some(tab => tab.label === title));
    if (ready()) return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        subscription.dispose();
        reject(new Error(`Expected ${count} Polytoken tabs with ${title ?? "any title"}, found ${tabs().map(t => t.label)}`));
      }, 10_000);
      const subscription = vscode.window.tabGroups.onDidChangeTabs(() => {
        if (!ready()) return;
        subscription.dispose();
        clearTimeout(timer);
        resolve();
      });
    });
  }
  const create = () => vscode.commands.executeCommand("polytoken.newSession");
  await create();
  const [first] = await sessions();
  const session = await native.attachSession(root, first.id);
  const { state } = JSON.parse(await session.snapshot());
  session.detach();
  await waitForTabs(1, state.session_title || first.id);
  await create();
  const both = await sessions();
  assert.equal(both.length, 2);
  assert.ok(both.every(row => row.isLive));
  const second = both.find(row => row.id !== first.id);
  assert.ok(second);
  await waitForTabs(2);
  const open = sessionId => vscode.commands.executeCommand("polytoken.openSession", { projectPath: root, sessionId });
  await open(first.id);
  assert.equal(tabs().length, 2);
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  await waitForTabs(1);
  assert.ok((await sessions()).find(row => row.id === first.id)?.isLive);
  await open(first.id);
  await waitForTabs(2);
  const { Plans } = require("../dist/documents.js");
  const captured = [];
  const plans = new Plans({ add: (thread, part, comment, context) => captured.push({ thread, part, comment, context }) });
  try {
    const text = "# Review\nCheck the write path.";
    const directory = path.resolve(root, "../test-session");
    await fs.mkdir(directory);
    const file = path.join(directory, "plan-001.md");
    await fs.writeFile(file, text);
    await plans.show(first.id, text, file, directory, async () => "Sent");
    const editor = vscode.window.activeTextEditor;
    const doc = editor.document;
    assert.equal(doc.uri.fsPath, file);
    assert.equal(doc.languageId, "markdown");
    assert.equal(doc.getText(), text);
    const lenses = await vscode.commands.executeCommand("vscode.executeCodeLensProvider", doc.uri, 10);
    assert.ok(lenses.some(lens => lens.command?.command === "polytoken.submitReview"));
    assert.ok(await editor.edit(edit => edit.insert(doc.lineAt(1).range.end, " Include tests.")));
    assert.ok(plans.edited(first.id, text));
    await assert.rejects(plans.prepare(first.id, text, "Stale review"));
    const controller = vscode.comments.createCommentController("test-review", "Fixture");
    try {
      const thread = controller.createCommentThread(doc.uri, new vscode.Range(1, 10, 1, 20), []);
      plans.add({ thread, text: "Check atomicity." });
      assert.match(plans.feedback(first.id, text), /> write path\nCheck atomicity\./);
      assert.equal(plans.feedback(first.id, text + " updated"), "");
      assert.equal(plans.feedback(second.id, text), "");
      await plans.prepare(first.id, text, plans.feedback(first.id, text));
      assert.equal(await fs.readFile(file, "utf8"), `${text} Include tests.`);
      plans.remove(thread);
      assert.doesNotMatch(plans.feedback(first.id, text), /Check atomicity/);
      const source = path.join(root, "example.ts");
      await fs.writeFile(source, "const x = 1;\n");
      const sourceEditor = await vscode.window.showTextDocument(vscode.Uri.file(source));
      assert.ok(await sourceEditor.edit(edit => edit.replace(new vscode.Range(0, 10, 0, 11), "42")));
      const range = new vscode.Range(0, 10, 0, 12);
      const note = controller.createCommentThread(sourceEditor.document.uri, range, []);
      plans.add({ thread: note, text: "Explain this number" });
      assert.equal(captured.length, 1);
      const { part } = captured[0];
      assert.equal(part.projectPath, root);
      assert.equal(part.path, source);
      assert.equal(part.text, "42");
      assert.equal(part.dirty, true);
      assert.equal(part.startColumn, 11);
      assert.equal(part.endColumn, 13);
      assert.equal(await fs.readFile(source, "utf8"), "const x = 1;\n");
      const { locate } = require("../dist/commentAnchors.js");
      const sample = await vscode.workspace.openTextDocument({ content: "function f() {\r\n  return 42;\r\n}\r\n" });
      const sampleEditor = await vscode.window.showTextDocument(sample);
      const selection = new vscode.Range(1, 9, 1, 11);
      plans.add({ thread: controller.createCommentThread(sample.uri, selection, []), text: "Check value" });
      const { part: selected, context } = captured[1];
      assert.ok(await sampleEditor.edit(edit => {
        edit.insert(sample.lineAt(0).range.start, "// moved\n");
        edit.replace(selection, "value");
      }));
      const moved = locate(sample, selected.text, context);
      assert.ok(moved.changed && moved.range.isEqual(sample.lineAt(2).range));
      assert.ok(await sampleEditor.edit(edit => edit.replace(new vscode.Range(2, 9, 2, 14), "42")));
      const restored = locate(sample, selected.text, context);
      assert.ok(!restored.changed && restored.range.isEqual(new vscode.Range(2, 9, 2, 11)));
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      const { formatExcerpt } = require("../dist/selection.js");
      const feedback = formatExcerpt(part, captured[0].comment);
      const receiver = await native.attachSession(root, second.id);
      try {
        assert.equal(await receiver.sendFeedback(feedback), false);
        const history = JSON.parse(await receiver.snapshot()).history;
        assert.ok(history.some(item => item.type === 'user' && item.content === feedback));
      } finally {
        receiver.detach();
      }
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } finally { controller.dispose(); }
  } finally { plans.dispose(); }
};
