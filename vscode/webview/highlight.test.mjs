import { test } from "node:test";
import assert from "node:assert/strict";
import { configureHighlighting, receiveHighlightResult, requestHighlight, segments } from "./highlight.ts";

test("shares pending highlights and slices multiline UTF-16 ranges safely", () => {
  const sent = [];
  configureHighlighting(message => sent.push(message));
  const results = [];
  requestHighlight("rust", "😀\nfn main()", ranges => results.push(ranges));
  requestHighlight("rust", "😀\nfn main()", ranges => results.push(ranges));
  assert.equal(sent.length, 1);
  const ranges = [{ start: 3, end: 5, kind: "keyword" }];
  receiveHighlightResult({ type: "highlightResult", id: sent[0].id, ranges });
  assert.deepEqual(results, [ranges, ranges]);
  assert.deepEqual(segments("fn main()", ranges, 3), [
    { text: "fn", kind: "keyword" },
    { text: " main()", kind: "" },
  ]);
  requestHighlight("rust", "😀\nfn main()", ranges => results.push(ranges));
  assert.equal(sent.length, 1);
  assert.deepEqual(results[2], ranges);
});

test("diff lines clip multiline tokens and skip tokens ending at the line boundary", () => {
  const ranges = [
    { start: 0, end: 2, kind: "keyword" },
    { start: 2, end: 12, kind: "comment" },
    { start: 13, end: 15, kind: "number" },
  ];
  assert.deepEqual(segments("😀*/ 42", ranges, 8), [
    { text: "😀*/", kind: "comment" }, { text: " ", kind: "" }, { text: "42", kind: "number" },
  ]);
  assert.deepEqual(segments("tail", ranges, 15), [{ text: "tail", kind: "" }]);
  assert.deepEqual(segments("", ranges, 10), []);
});

test("rejects invalid ranges and leaves source text intact", () => {
  const sent = [];
  configureHighlighting(message => sent.push(message));
  let result;
  requestHighlight("nix", "<script>", ranges => { result = ranges; });
  receiveHighlightResult({ type: "highlightResult", id: sent[0].id, ranges: [{ start: 0, end: 999, kind: "string" }] });
  assert.deepEqual(result, []);
  assert.deepEqual(segments("<script>", result), [{ text: "<script>", kind: "" }]);
});
