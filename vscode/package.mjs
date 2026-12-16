import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";

copyFileSync("../LICENSE", "LICENSE");
const platform = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime
  ? "alpine" : process.platform;
execFileSync("vsce", ["package", "--no-dependencies", "--target", `${platform}-${process.arch}`], {
  stdio: "inherit",
});
