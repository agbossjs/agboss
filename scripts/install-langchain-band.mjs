#!/usr/bin/env node
// #1553: puts one band of `langchain-matrix.json` into node_modules, or checks it is there.
//   node scripts/install-langchain-band.mjs --band floor                  → installs the floor (no save), then verifies
//   node scripts/install-langchain-band.mjs --band floor --verify-only    → verifies the floor is installed
//   node scripts/install-langchain-band.mjs --band ceiling [--verify-only] → verifies `npm ci` installed the ceiling
//                                                                            (the lockfile's versions; nothing installed)
// Verified means, as Node resolves modules from `@agboss/core` (packages/agboss): each package of the
// band resolves at exactly the band's version, and each of them resolves the same `@langchain/core`
// and `@langchain/langgraph-checkpoint` the core does — two copies would be two `BaseCheckpointSaver`
// classes; the lockfile resolves the ceiling. The floor goes to the root's node_modules, where a project
// that installs `@agboss/core` has it too; npm nests what the CLI's pinned Studio needs beside it.
// Any difference, or an npm that refuses the install (a peer conflict), exits non-zero.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matrixOf } from "./langchain-matrix.mjs";
import { rangeInstallArguments } from "./packed/npm-before.mjs";

/** The directory of `name` as Node resolves it from `dir` (the nearest node_modules up the tree), real path. */
export function resolvedDir(dir, name) {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(at) === at) return undefined;
  }
}

const versionAt = (dir) =>
  dir === undefined
    ? "nothing"
    : JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
/** The packages a second copy of which would split the runtime's classes. */
const SHARED = ["@langchain/core", "@langchain/langgraph-checkpoint"];

/** What is wrong with the installed band, as sentences (none: verified). */
export function bandProblems(root, band) {
  const matrix = matrixOf(root);
  const expected = matrix[band];
  if (expected === undefined) return [`no band "${band}" in langchain-matrix.json`];
  const core = join(root, "packages/agboss");
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages ?? {};
  const problems = [];
  for (const [name, version] of Object.entries(expected)) {
    const dir = resolvedDir(core, name);
    if (versionAt(dir) !== version)
      problems.push(`${name}: @agboss/core resolves ${versionAt(dir)}, the ${band} is ${version}`);
    for (const shared of SHARED.filter((s) => dir !== undefined && s !== name)) {
      const seen = resolvedDir(dir, shared);
      if (seen !== resolvedDir(core, shared)) {
        problems.push(
          `${name}: resolves another ${shared} (${versionAt(seen)} at ${relative(realpathSync(root), seen ?? "")})`,
        );
      }
    }
    const locked = lock[`node_modules/${name}`]?.version;
    if (locked !== matrix.ceiling[name])
      problems.push(
        `${name}: package-lock.json resolves ${locked}, the ceiling is ${matrix.ceiling[name]}`,
      );
  }
  return problems;
}

/** `npm install --before=… --no-save` (#523) of the band's exact versions at the root (package.json and the lockfile untouched). */
function install(root, band) {
  const specs = Object.entries(matrixOf(root)[band]).map(([name, version]) => `${name}@${version}`);
  console.log(`installing the ${band}: ${specs.join(" ")}`);
  const args = ["--no-save", "--no-audit", "--no-fund", ...specs];
  const npm = spawnSync("npm", rangeInstallArguments(args), { cwd: root, stdio: "inherit" });
  if (npm.status !== 0) throw new Error(`installing the ${band} failed (npm exit ${npm.status})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--band");
  const band = at === -1 ? undefined : process.argv[at + 1];
  const rootAt = process.argv.indexOf("--root");
  const root =
    rootAt === -1
      ? resolve(dirname(fileURLToPath(import.meta.url)), "..")
      : resolve(process.argv[rootAt + 1]);
  if (band !== "floor" && band !== "ceiling") {
    console.error("usage: install-langchain-band.mjs --band <floor|ceiling> [--verify-only]");
    process.exit(2);
  }
  if (band === "floor" && !process.argv.includes("--verify-only")) install(root, band);
  const problems = bandProblems(root, band);
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  if (problems.length > 0) {
    console.error(`the ${band} band is not installed`);
    process.exit(1);
  }
  for (const [name, version] of Object.entries(matrixOf(root)[band]))
    console.log(`  ✓ ${name}@${version}`);
  console.log(`the ${band} band is installed and verified`);
}
