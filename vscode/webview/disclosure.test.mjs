import assert from "node:assert/strict";
import test from "node:test";
import { disclosure, recentToolsStart } from "./disclosure.ts";

test("only two later agent calls age a shell command, and reopening it sticks", () => {
  const messages = [{ kind: "shell", source: "Agent", status: "Failed" },
    { kind: "thought" }, { kind: "tool" }, { kind: "shell", source: "Private" }, { kind: "notice" }];
  const node = new EventTarget();
  const folds = new Map();
  const options = preferred => ({ id: "shell", folds, preferred });
  const action = disclosure(node, options(recentToolsStart(messages) === 0));
  assert.equal(node.open, true);
  messages.push({ kind: "shell", source: "Agent", status: "Running" });
  assert.equal(recentToolsStart(messages), 2);
  action.update(options(false));
  assert.equal(node.open, false);
  node.dispatchEvent(new Event("toggle"));
  assert.equal(folds.size, 0);
  node.open = true;
  node.dispatchEvent(new Event("toggle"));
  action.update(options(true));
  action.update(options(false));
  assert.equal(node.open, true);
  action.destroy();
  const restored = new EventTarget();
  const next = disclosure(restored, options(false));
  assert.equal(restored.open, true);
  restored.open = false;
  restored.dispatchEvent(new Event("toggle"));
  next.destroy();
  const reopened = new EventTarget();
  disclosure(reopened, options(true));
  assert.equal(reopened.open, false);
});
