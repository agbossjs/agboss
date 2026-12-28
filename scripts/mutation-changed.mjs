#!/usr/bin/env node
// The mutation shards a change touches, and a run of only those (nightly root cause 2026-11-27, #1356): a shard
// whose mutated `src` file, test, vitest mutation config or definition changed since the base. Never all 45.
//
//   node scripts/mutation-changed.mjs                  list the touched shards (base: the merge base with origin/main)
//   node scripts/mutation-changed.mjs --base <ref>     another base
//   node scripts/mutation-changed.mjs --all            every shard (a manual dispatch)
//   node scripts/mutation-changed.mjs --shards a,b|all the shards named (a dispatch: `-f shards=a,b`); an unknown name fails
//   node scripts/mutation-changed.mjs --github-output  `shards=<json>` and `any=<bool>` for a workflow's matrix
//   node scripts/mutation-changed.mjs --run [--workers n] [--dry-run]   per shard, as CI's shard job did: the reach check
//                                                      (check-mutation-reach.mjs), its incremental Stryker run
//                                                      (`npm run test:mutation`), the equivalents gate
//                                                      (stryker-equivalents.mjs --report, #1609), the Timeout check
//                                                      (stryker-timeouts.mjs --rerun, #1367); exits 1 when a shard has an
//                                                      unlisted survivor, NoCoverage, Killed equivalent, or unjustified
//                                                      Timeout, 0 when none is touched; --dry-run prints the commands
// `npm run mutation:touched` is `--run`, the local gate before a merge: a pull request's CI runs no mutation (the nightly,
// mutation-nightly.yml, runs every shard cold). `npm run mutation:touched -- --base <ref>` takes another base. Changes to shared test helpers (tests/helpers, src/testing) are
// not followed: run the shard by hand (`MUTATION_SHARD=<shard> npm run test:mutation -w @agboss/core`, or
// `-w @agboss/cli` for a shard named `cli-<shard>`: the CLI's, packages/agboss-cli/stryker-shards.mjs).
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { affectedShards, readShards, ROOT } from "./mutation-shards.mjs";

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

function baseRef() {
  const given = option("--base");
  if (given !== undefined) return given;
  return execFileSync("git", ["merge-base", "HEAD", "origin/main"], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
}

/** The shards a `--shards a,b` (or `all`) names; a name that is no shard is an error, never an empty run. */
async function named(list) {
  const all = Object.keys(shards);
  const wanted =
    list.trim() === "" || list.trim() === "all" ? all : list.split(",").map((n) => n.trim());
  const unknown = wanted.filter((name) => !all.includes(name));
  if (unknown.length > 0)
    throw new Error(`no mutation shard ${unknown.join(", ")}; the shards are ${all.join(", ")}`);
  return wanted;
}

const shards = await readShards();
const names = process.argv.includes("--shards")
  ? await named(option("--shards") ?? "")
  : process.argv.includes("--all")
    ? Object.keys(shards)
    : await affectedShards(baseRef());

if (process.argv.includes("--github-output")) {
  const out = `shards=${JSON.stringify(names)}\nany=${names.length > 0}\n`;
  if (process.env.GITHUB_OUTPUT === undefined) process.stdout.write(out);
  else appendFileSync(process.env.GITHUB_OUTPUT, out);
} else console.log(names.length === 0 ? "no mutation shard is touched" : names.join("\n"));

if (process.argv.includes("--run")) process.exit(runShards(names));

/**
 * What CI's shard job runs (mutation-shards.yml), in the order it runs it: the reach check, the incremental Stryker run
 * (`thresholds.break: null`), the equivalents gate (#1609), and the check that no Timeout is an unproven hang (#1367).
 * A shard of the CLI (`cli-<shard>`) runs in the CLI's package; its report is `reports/mutation/<shard>.json` there.
 */
function stepsOf(shard, definition, workers = "1") {
  const dir = definition.package;
  const report = `${dir}/reports/mutation/${shard}.json`;
  return [
    {
      command: "node",
      args: ["scripts/check-mutation-reach.mjs", "--shard", shard, "--workers", workers],
    },
    {
      command: "npm",
      args: ["run", "test:mutation", "-w", definition.workspace],
      env: { MUTATION_SHARD: shard },
    },
    {
      command: "node",
      args: ["scripts/stryker-equivalents.mjs", "--report", report],
      keepGoing: true,
    },
    {
      command: "node",
      args: ["scripts/stryker-timeouts.mjs", "--rerun", "--rerun-dir", dir, report],
    },
  ];
}

/** `--run`: the touched shards one after another; 0 when every one passes (or none is touched), else 1. */
function runShards(list) {
  if (list.length === 0) return 0; // "no mutation shard is touched" is printed above
  const dry = process.argv.includes("--dry-run");
  let status = 0;
  for (const shard of list) {
    console.log(`\n== mutation shard ${shard}`);
    for (const { command, args, env, keepGoing } of stepsOf(
      shard,
      shards[shard],
      option("--workers") ?? "1",
    )) {
      if (dry) {
        console.log(`${env ? `MUTATION_SHARD=${shard} ` : ""}${command} ${args.join(" ")}`);
        continue;
      }
      const run = spawnSync(command, args, {
        cwd: ROOT,
        stdio: "inherit",
        env: { ...process.env, ...env },
      });
      if (run.status !== 0) {
        status = 1;
        // a file no test reaches is NoCoverage at the run's end, and a Stryker crash leaves no verdict;
        // when the equivalents gate fails, the #1367 Timeout check still runs
        if (!keepGoing) break;
      }
    }
  }
  return status;
}
