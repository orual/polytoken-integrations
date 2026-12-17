import assert from "node:assert/strict";
import test from "node:test";
import { disclosure, recentToolsStart } from "./disclosure.ts";

test("only two later agent calls age a shell command, and reopening it sticks", () => {
  const messages = [{ kind: "shell", source: "Agent", status: "Failed" },
    { kind: "thought" }, { kind: "tool" }, { kind: "shell", source: "Private" }, { kind: "notice" }];
  const node = new EventTarget();
  const action = disclosure(node, recentToolsStart(messages) === 0);
  assert.equal(node.open, true);
  messages.push({ kind: "shell", source: "Agent", status: "Running" });
  assert.equal(recentToolsStart(messages), 2);
  action.update(false);
  assert.equal(node.open, false);
  node.open = true;
  node.dispatchEvent(new Event("toggle"));
  action.update(true);
  action.update(false);
  assert.equal(node.open, true);
  action.destroy();
});
