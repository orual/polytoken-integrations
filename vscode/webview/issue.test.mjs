import assert from "node:assert/strict";
import test from "node:test";
import { extensionIssue } from "./issue.ts";

test("GitHub drafts preserve the report without interpreting text as URL parameters", () => {
  const report = "Can't paste #1 &labels=bug 🐈\n\nhttps://example.org/?test=1+2%";
  const draft = extensionIssue(report);
  const url = new URL(draft.url);
  assert.equal(draft.prefilled, true);
  assert.equal(url.origin + url.pathname, "https://github.com/orual/polytoken-integrations/issues/new");
  assert.equal(url.searchParams.get("title"), "[VS Code] Can't paste #1 &labels=bug 🐈");
  assert.equal(url.searchParams.get("body"), report);
  assert.equal(url.searchParams.has("labels"), false);
  assert.equal(url.hash, "");
});

test("oversize encoded reports open a blank issue, never a partial draft", () => {
  const draft = extensionIssue("🐈".repeat(800));
  assert.equal(draft.prefilled, false);
  assert.equal(new URL(draft.url).search, "");
});
