#!/usr/bin/env node
// #1553: moves the ceiling of `langchain-matrix.json` to the newest stable release of each package
// within its major, as old as an install may take (#523: published before `npmBeforeOf()`), then
// the docs' supported-versions tables and the lockfile. The floor is never touched: raising it is a
// maintainer's decision, recorded in CHANGELOG.md. The weekly workflow (`langchain-bump.yml`) runs
// it, verifies both bands and opens the pull request; it never merges one.
//   node scripts/bump-langchain-ceiling.mjs                       → the matrix, the docs and package-lock.json
//   node scripts/bump-langchain-ceiling.mjs --dry-run             → the matrix and the docs only (no npm install)
//   --registry <file.json>  { "<package>": { "<version>": "<published ISO time>" } } in place of the registry
//   --root <dir>            another repository root (the tests)
// Prints `changed=true|false` last (the workflow's output).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_PACKAGE,
  MATRIX_DOCS,
  MATRIX_FILE,
  latestInMajor,
  matrixOf,
  withMatrixTable,
} from "./langchain-matrix.mjs";
import { npmBeforeOf, rangeInstallArguments } from "./packed/npm-before.mjs";

/** Each package's versions with their publish times, from the registry (`npm view <name> time`). */
function registryTimes(names) {
  return Object.fromEntries(
    names.map((name) => {
      const view = spawnSync("npm", ["view", name, "time", "--json"], { encoding: "utf8" });
      if (view.status !== 0) throw new Error(`npm view ${name} failed: ${view.stderr}`);
      // `created` and `modified` are the package's own times, not versions
      const times = Object.entries(JSON.parse(view.stdout)).filter(([key]) => /^\d/.test(key));
      return [name, Object.fromEntries(times)];
    }),
  );
}

/** The new ceiling: each package's newest stable version in its major published before `before`. */
export function nextCeiling(ceiling, times, before) {
  return Object.fromEntries(
    Object.entries(ceiling).map(([name, current]) => {
      const old = Object.entries(times[name] ?? {})
        .filter(([, published]) => Date.parse(published) <= Date.parse(before))
        .map(([version]) => version);
      return [name, latestInMajor(current, old)];
    }),
  );
}

const write = (root, file, text) => writeFileSync(join(root, file), text);

/** The matrix and the docs at the new ceiling. */
export function writeCeiling(root, ceiling) {
  const matrix = { ...matrixOf(root), ceiling };
  write(root, MATRIX_FILE, `${JSON.stringify(matrix, null, 2)}\n`);
  for (const doc of MATRIX_DOCS) {
    write(root, doc, withMatrixTable(readFileSync(join(root, doc), "utf8"), matrix));
  }
  return matrix;
}

/** package-lock.json at the ceiling, `@agboss/core`'s ranges kept at `^<floor>`. */
function lockCeiling(root, matrix) {
  const npm = (args) => {
    const run = spawnSync("npm", args, { cwd: root, stdio: "inherit" });
    if (run.status !== 0) throw new Error(`npm ${args.join(" ")} failed (exit ${run.status})`);
  };
  const pkgText = readFileSync(join(root, CORE_PACKAGE), "utf8");
  const specs = Object.entries(matrix.ceiling).map(([name, version]) => `${name}@${version}`);
  const flags = ["--package-lock-only", "--no-audit", "--no-fund", "--workspace", "@agboss/core"];
  try {
    npm(rangeInstallArguments([...flags, ...specs]));
  } finally {
    write(root, CORE_PACKAGE, pkgText);
  }
  npm(rangeInstallArguments(["--package-lock-only", "--no-audit", "--no-fund"]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (flag) => {
    const at = process.argv.indexOf(flag);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  const root = resolve(option("--root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const current = matrixOf(root);
  const names = Object.keys(current.ceiling);
  const registry = option("--registry");
  const times = registry
    ? JSON.parse(readFileSync(resolve(registry), "utf8"))
    : registryTimes(names);
  const ceiling = nextCeiling(current.ceiling, times, npmBeforeOf());
  const moved = names.filter((name) => ceiling[name] !== current.ceiling[name]);
  for (const name of moved) console.log(`${name}: ${current.ceiling[name]} → ${ceiling[name]}`);
  if (moved.length > 0) {
    const matrix = writeCeiling(root, ceiling);
    if (!process.argv.includes("--dry-run")) lockCeiling(root, matrix);
  } else console.log("the ceiling is the newest stable release of every package");
  console.log(`changed=${moved.length > 0}`);
}
