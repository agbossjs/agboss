import { lstatSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";

/**
 * Mutation testing of `agboss run`'s stream path (#1048): the stream listener that prints, the text
 * it keeps (a retracted step is gone), the answer printed from the result when the kept text is not it,
 * and the resumed runs that stream to the same terminal (#1123). Every mutant is killed by a test or
 * justified where it stands. CI runs it beside the core's `stream` shard.
 */

/** A top-level function of `file` as a Stryker range: from its first line to the `}` at column 0. */
function functionOf(file, firstLine) {
  const lines = readFileSync(new URL(file, import.meta.url), "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(firstLine));
  const end = start + lines.slice(start).findIndex((line) => line === "}");
  if (start < 0 || end < start) throw new Error(`${file}: ${firstLine} not found`);
  return `${file}:${String(start + 1)}-${String(end + 1)}`;
}

const TEMP_DIR = ".stryker-tmp-cli-stream";

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * The tests import the core's fixtures and test server by paths beside this package
 * (`../../../agboss/tests/...`, `../../../../../agboss/src/...`). The sandbox is a copy of this package
 * in `<TEMP_DIR>/sandbox-...`, exactly as deep as the package is in `packages/`, so every one of those
 * paths resolves in the sandbox to `<TEMP_DIR>/agboss`: a link to the core package, made here when the
 * config is read (#1210). That is what lets the run go in a sandbox, not in place: an in-place run
 * edits the working tree and drops the executable bit of `bin/agboss.js`.
 */
function linkCoreBesideSandbox() {
  const tempDir = fileURLToPath(new URL(TEMP_DIR, import.meta.url));
  const link = `${tempDir}/agboss`;
  mkdirSync(tempDir, { recursive: true });
  if (!isLink(link)) symlinkSync("../../agboss", link, "dir");
}

linkCoreBesideSandbox();

export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation-stream.config.ts" },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/cli/kept-text.ts",
    functionOf("src/cli/approve.ts", "export function unstreamedAnswer("),
    functionOf("src/cli.ts", "function streamTo("),
  ],
  coverageAnalysis: "perTest",
  concurrency: 3,
  incremental: true,
  incrementalFile: "reports/stryker-incremental-cli-stream.json",
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/cli-stream.json" },
  thresholds: { high: 100, low: 95, break: 100 },
  timeoutMS: 30000,
  tempDirName: TEMP_DIR,
};
