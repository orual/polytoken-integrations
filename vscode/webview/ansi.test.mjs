import assert from "node:assert/strict";
import test from "node:test";
import { ansiRuns } from "./ansi.ts";

test("ANSI foreground and background use the theme and reset independently", () => {
  const runs = ansiRuns("\x1b[1;32;104mOK\x1b[39m!\x1b[0m\nnormal");
  assert.match(runs[0].colour, /--vscode-terminal-ansiGreen/);
  assert.match(runs[0].background, /--vscode-terminal-ansiBrightBlue/);
  assert.equal(runs[1].colour, undefined);
  assert.equal(runs[1].background, runs[0].background);
  assert.equal(runs[2].background, undefined);
  assert.equal(runs.map(run => run.text).join(""), "OK!\nnormal");
});

test("256-colour and RGB output retains spacing and ignores invalid colours", () => {
  const runs = ansiRuns("\x1b[38;5;196mred\x1b[48:2::5:10:15m  bg\x1b[38;5;999m\ttext");
  assert.equal(runs[0].colour, "rgb(255,0,0)");
  assert.equal(runs[1].background, "rgb(5,10,15)");
  assert.equal(runs[2].colour, runs[0].colour);
  assert.equal(runs.map(run => run.text).join(""), "red  bg\ttext");
});
