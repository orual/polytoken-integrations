import assert from "node:assert/strict";
import test from "node:test";
import { historyRows, pageSize, pageStart, promptBeyond, recentStart } from "./history.ts";

test("opening old pages, appending a turn and rewinding keep the right rows at their original indices", () => {
  const messages = Array.from({ length: 1000 }, (_, i) => ({ id: `m${i}`, kind: "assistant" }));
  const tail = recentStart(messages.length);
  const loaded = new Set();
  const visible = () => historyRows(messages, tail, loaded).filter(row => row.message);
  assert.ok(visible().length < 100);
  assert.equal(visible().at(-1).message, messages.at(-1));
  loaded.add(pageStart(201));
  const before = visible();
  assert.equal(before.find(row => row.index === 201).message, messages[201]);
  for (let i = 0; i < pageSize; i++) messages.push({ id: `new${i}`, kind: "user" });
  assert.deepEqual(visible().slice(0, before.length), before);
  messages.length = 205;
  assert.equal(visible().at(-1).message, messages[204]);
  assert.deepEqual(historyRows(messages, 0, loaded).map(row => row.message), messages);
});

test("prompt jumps cross unloaded pages in both directions without stopping on inline replies", () => {
  const messages = Array.from({ length: 500 }, () => ({ kind: "tool" }));
  messages[1] = messages[490] = { kind: "user" };
  messages[205] = { kind: "user", replyTo: { id: "note" } };
  const inline = row => !!row.replyTo;
  assert.equal(promptBeyond(messages, pageStart(205), -1, inline), 1);
  assert.equal(promptBeyond(messages, pageStart(205), 1, inline), 490);
  assert.equal(promptBeyond(messages, pageStart(205), 1, () => false), 205);
});
