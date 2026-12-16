import assert from "node:assert/strict";
import test from "node:test";
import { referenceAt, references } from "./references.ts";

const catalogue = {
  skills: ["review"], referenceModels: [{ label: "host/reviewer", levels: [] }], modelGroups: ["reviewers"], subagents: ["reviewer"],
};

test("matching references stay visible among file results before and after file search", () => {
  const ref = referenceAt("see @rev");
  const values = ["@skill:review", "@model:host/reviewer", "@modelgroup:reviewers", "@subagent:reviewer"];
  assert.deepEqual(references(ref, [], catalogue, []).map(item => item.value), values);
  const files = ["review notes.md", ...Array.from({ length: 30 }, (_, i) => `review${i}`)];
  assert.deepEqual(references(ref, files, catalogue, []).slice(0, 5).map(item => item.value),
    ['@"review notes.md"', ...values]);
});

test("partial kinds precede matching paths and exclude interior matches", () => {
  const files = ["hosts/local-models/model.json", "modules/", "home/models.nix"];
  const matches = references(referenceAt("@mod"), files,
    { ...catalogue, skills: ["polytoken:modifying-polytoken"], referenceModels: [
      ...catalogue.referenceModels, { label: "host/second", levels: ["low", "high"], defaultLevel: "high" },
    ] }, []);
  assert.deepEqual(matches.map(item => item.value), ["@model:host/reviewer", "@model:host/second", "@modelgroup:reviewers", "@modules/"]);
  assert.equal(matches[1].model.defaultLevel, "high");
  assert.deepEqual(references(referenceAt("@model:view"), [], catalogue, []), []);
});

test("typed prefixes narrow the catalogue and insert canonical references", () => {
  for (const [prefix, expected] of [["mg:rev", "@modelgroup:reviewers"], ["modelgroup:", "@modelgroup:reviewers"],
    ["m:rev", "@model:host/reviewer"], ["s:", "@skill:review"], ["a:", "@subagent:reviewer"]]) {
    assert.deepEqual(references(referenceAt(`@${prefix}`), ["review"], catalogue, []).map(item => item.value), [expected]);
  }
  assert.equal(referenceAt("someone@example.com"), undefined);
});
