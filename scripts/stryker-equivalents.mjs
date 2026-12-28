#!/usr/bin/env node
// Proven-equivalent mutants that cannot hold a `// Stryker disable next-line` (#1609).
// Static check (default): `node scripts/stryker-equivalents.mjs [--equivalents <file>] [--root <dir>]`
// Report gate: `node scripts/stryker-equivalents.mjs --report [--equivalents <file>] [--package <pkg>] <report.json> [...]`
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeReportMutants,
  inferPackage,
  instrumentFile,
  matchesEntry,
  problemsOfList,
} from "./stryker-equivalents-match.mjs";

export { describeReportMutants, inferPackage, instrumentFile, matchesEntry, problemsOfList };

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_EQUIVALENTS = join(here, "stryker-equivalent-mutants.json");
const groupKey = (entry) => `${entry.package}\0${entry.file}`;
const readyEntry = (pkg, file, d) => ({
  package: pkg,
  file,
  mutator: d.mutator,
  line: d.line,
  original: d.original,
  replacement: d.replacement,
  nth: d.nth,
});

async function auditStaticGroup(root, pkg, file, group) {
  const fullPath = join(root, "packages", pkg, file);
  if (!existsSync(fullPath))
    return group.map(
      (entry) => `${pkg}/${file}: stale — file does not exist (nth ${String(entry.nth)})`,
    );
  const { warnings, mutants } = await instrumentFile(file, readFileSync(fullPath, "utf8"));
  const problems = warnings.map((warning) => `${pkg}/${file}: ${warning}`);
  for (const entry of group) {
    const hits = mutants.filter((mutant) => matchesEntry(entry, mutant));
    if (hits.length === 0)
      problems.push(
        `${pkg}/${file}: stale — matches no mutant (${entry.mutator} -> ${entry.replacement}, nth ${String(entry.nth)})`,
      );
    else if (hits.length > 1)
      problems.push(
        `${pkg}/${file}: matches ${String(hits.length)} mutants (must match exactly one)`,
      );
    else if (hits[0].ignored)
      problems.push(
        `${pkg}/${file}:${String(hits[0].start.line)}: already hidden by a Stryker disable (${entry.mutator})`,
      );
  }
  return problems;
}

/** Static check (no mutation run): every entry matches exactly one unignored mutant in the current source. */
export async function auditEquivalentsStatic(root, entries) {
  const listed = problemsOfList(entries);
  if (listed.length > 0) return listed;
  const groups = new Map();
  for (const entry of entries) {
    const key = groupKey(entry);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const problems = [];
  for (const group of groups.values())
    problems.push(...(await auditStaticGroup(root, group[0].package, group[0].file, group)));
  return problems;
}

const isReport = (report) =>
  report !== null &&
  typeof report === "object" &&
  report.files !== null &&
  typeof report.files === "object";

async function auditReportFile(name, pkg, file, fileData, fileEntries) {
  if (fileData === null || typeof fileData !== "object" || !Array.isArray(fileData.mutants))
    return { problems: [`${name}: ${file} has no mutants array`], unlisted: [], excused: 0 };
  const needs =
    fileEntries.length > 0 ||
    fileData.mutants.some((m) => m.status === "Survived" || m.status === "NoCoverage");
  const { descriptors, warnings } = await describeReportMutants(file, fileData, needs);
  const problems = warnings.map((warning) => `${name}: ${file}: ${warning}`);
  const unlisted = [];
  let excused = 0;
  fileData.mutants.forEach((mutant, index) => {
    const d = descriptors[index];
    const matched = fileEntries.some((entry) => matchesEntry(entry, d));
    const at = `${name}: ${file}:${String(d.start.line)}`;
    if (mutant.status === "Survived" && matched) excused += 1;
    else if (mutant.status === "Survived") {
      problems.push(`${at}: unlisted Survived ${d.mutator} -> ${d.replacement}`);
      unlisted.push(readyEntry(pkg, file, d));
    } else if (mutant.status === "NoCoverage")
      problems.push(`${at}: NoCoverage of a ${d.mutator} mutant -> ${d.replacement}`);
    else if (mutant.status === "Killed" && matched)
      problems.push(
        `${at}: listed equivalent mutant was Killed (${d.mutator} -> ${d.replacement}, nth ${String(d.nth)}); remove it`,
      );
  });
  return { problems, unlisted, excused };
}

/** Report gate: fails on unlisted Survived, any NoCoverage, or Killed listed equivalent. */
export async function auditEquivalentsReport(reports, entries) {
  const listed = problemsOfList(entries);
  if (listed.length > 0) return { problems: listed, unlisted: [], excused: 0 };
  const problems = [];
  const unlisted = [];
  let excused = 0;
  for (const { name, pkg, report } of reports) {
    if (!isReport(report)) {
      problems.push(`${name}: not a Stryker JSON report (no "files")`);
      continue;
    }
    for (const [file, fileData] of Object.entries(report.files)) {
      const fileEntries = entries.filter((entry) => entry.package === pkg && entry.file === file);
      const one = await auditReportFile(name, pkg, file, fileData, fileEntries);
      problems.push(...one.problems);
      unlisted.push(...one.unlisted);
      excused += one.excused;
    }
  }
  return { problems, unlisted, excused };
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `${label} "${path}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseArgs(args) {
  const parsed = {
    equivalents: DEFAULT_EQUIVALENTS,
    root: fileURLToPath(new URL("..", import.meta.url)),
    reportMode: false,
    paths: [],
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--equivalents") parsed.equivalents = resolve(args[(i += 1)] ?? "");
    else if (arg === "--root") parsed.root = resolve(args[(i += 1)] ?? "");
    else if (arg === "--package") parsed.pkg = args[(i += 1)];
    else if (arg === "--report") parsed.reportMode = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option "${arg}"`);
    else parsed.paths.push(arg);
  }
  return parsed;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const entries = readJson(parsed.equivalents, "equivalents file");
  if (!parsed.reportMode) {
    const problems = await auditEquivalentsStatic(parsed.root, entries);
    if (problems.length > 0) {
      console.error(
        `Stryker equivalents (#1609) — static check failed:\n  ${problems.join("\n  ")}`,
      );
      process.exit(1);
    }
    console.log(
      `Stryker equivalents: ${String(entries.length)} entries each match one unignored mutant`,
    );
    return;
  }
  if (parsed.paths.length === 0) {
    console.error(
      "usage: node scripts/stryker-equivalents.mjs --report [--equivalents <file>] [--package <agboss|agboss-cli>] <report.json> [...]",
    );
    process.exit(2);
  }
  const reports = parsed.paths.map((path) => ({
    name: path,
    pkg: inferPackage(path, parsed.pkg),
    report: readJson(path, "report"),
  }));
  const { problems, unlisted, excused } = await auditEquivalentsReport(reports, entries);
  if (problems.length > 0) {
    console.error(`Stryker equivalents (#1609) — report gate failed:\n  ${problems.join("\n  ")}`);
    if (unlisted.length > 0)
      console.error(
        `\nReady-to-paste entries (add "reason"):\n${JSON.stringify(unlisted, null, 2)}`,
      );
    process.exit(1);
  }
  console.log(
    `Stryker equivalents: ${parsed.paths.join(", ")} passed (${String(excused)} excused, ${String(entries.length)} listed)`,
  );
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(
      `Stryker equivalents (#1609): ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
