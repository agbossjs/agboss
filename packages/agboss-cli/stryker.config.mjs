import { lstatSync, mkdirSync, symlinkSync } from "node:fs";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { timeoutOf } from "../../scripts/stryker-timeouts-ms.mjs";
import { SHARDS } from "./stryker-shards.mjs";

/**
 * Mutation testing of the CLI's trust-model code, as the core's `packages/agboss/stryker.config.mjs` does it for the
 * core (#1048, #1485, #1467): every mutant is killed by a test or justified in writing where it stands (a `Stryker
 * disable` comment naming one mutator whose one mutant on the next line is equivalent, with the reason, #619, #1353:
 * `scripts/stryker-disables.mjs` audits it for every package). The score is gated in CI by
 * `scripts/stryker-equivalents.mjs --report` (`thresholds.break: null`; #1609). The
 * shards (`stryker-shards.mjs`) are one CI job each, named `cli-<shard>` there: `MUTATION_SHARD` picks one (the name
 * with or without `cli-`) — its files, the tests that kill them and its own incremental file
 * (`reports/stryker-incremental-cli-<shard>.json`, cached by CI per shard).
 * Locally: `MUTATION_SHARD=<shard> npm run test:mutation -w @agboss/cli` (under a gate slot; 3 workers at most).
 */

const shard = (process.env.MUTATION_SHARD ?? "stream").replace(/^cli-/, "");
const chosen = SHARDS[shard];
if (chosen === undefined)
  throw new Error(`MUTATION_SHARD: "${shard}" is none of ${Object.keys(SHARDS).join(", ")}`);

const TEMP_DIR = `.stryker-tmp-cli-${shard}`;

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * The tests import the core's fixtures and test server by paths beside this package (`../../../agboss/tests/...`,
 * `../../../../../agboss/src/...`). The sandbox is a copy of this package in `<tempDir>/sandbox-...`, exactly as deep as
 * the package is in `packages/`, so every one of those paths resolves in the sandbox to `<tempDir>/agboss`: a link to
 * the core package, made here when the config is read (#1210). That is what lets the run go in a sandbox, not in place:
 * an in-place run edits the working tree and drops the executable bit of `bin/agboss.js`. The rerun of a Timeout
 * (`scripts/stryker-rerun.mjs`) runs in `<tempDir>-rerun`: it has the link too.
 */
function linkCoreBesideSandbox(tempDirName) {
  const tempDir = fileURLToPath(new URL(tempDirName, import.meta.url));
  const link = `${tempDir}/agboss`;
  mkdirSync(tempDir, { recursive: true });
  if (!isLink(link)) symlinkSync("../../agboss", link, "dir");
}

/**
 * The fixtures' `tsconfig.json` files extend the repository's `tsconfig.base.json` by a path of the depth they have in
 * the tree (`../../../../../../tsconfig.base.json` from `tests/fixtures/cli/<x>/`); in the sandbox, two folders deeper,
 * the same path ends in this package's folder (#1467): a link there (git-ignored), else every spawned CLI run on a
 * fixture project fails in the dry run with a tsconfig that cannot be parsed.
 */
function linkBaseTsconfig() {
  const link = fileURLToPath(new URL("tsconfig.base.json", import.meta.url));
  if (!isLink(link)) symlinkSync("../../tsconfig.base.json", link, "file");
}

/**
 * The tests of the generated operational artifacts (#1612) run the CLI on `examples/flow-patterns` by
 * `../../../../examples/` from `tests/cli/`: in the sandbox, two folders deeper, that is this package's folder. A link
 * there (git-ignored, and no part of the sandbox's copy: `ignorePatterns`), else the run exits 2 in the dry run.
 */
function linkExamples() {
  const link = fileURLToPath(new URL("examples", import.meta.url));
  if (!isLink(link)) symlinkSync("../../examples", link, "dir");
}

linkBaseTsconfig();
linkExamples();
linkCoreBesideSandbox(TEMP_DIR);
linkCoreBesideSandbox(`${TEMP_DIR}-rerun`);

export default {
  testRunner: "vitest",
  vitest: { configFile: chosen.configFile },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: chosen.mutate,
  coverageAnalysis: "perTest",
  concurrency: 3,
  incremental: true,
  // FORCE=1 is `--force`: every mutant runs again, a reused incremental file cannot report a false 100 %
  force: process.env.FORCE === "1",
  incrementalFile: `reports/stryker-incremental-cli-${shard}.json`,
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: `reports/mutation/cli-${shard}.json` },
  // #1609: scripts/stryker-equivalents.mjs --report gates survivors (allowing proven equivalents); Stryker itself does not break
  thresholds: { high: 100, low: 95, break: null },
  // #1367: timeoutFactor x the covering tests' net time + timeoutMS is above 3 x the whole run (stryker-timeouts-ms.mjs)
  timeoutMS: timeoutOf(`cli-${shard}`),
  timeoutFactor: 3,
  dryRunTimeoutMinutes: 10,
  // the sandboxes of the other shards, and the links in them, are no part of this one's copy
  ignorePatterns: [".stryker-tmp-*", "examples"],
  tempDirName: TEMP_DIR,
};
