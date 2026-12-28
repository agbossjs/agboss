#!/usr/bin/env node
// A mutation report (Stryker's JSON, packages/agboss/reports/mutation/<shard>.json, or the CLI's packages/agboss-cli/reports/mutation/cli-<shard>.json) as text an agent can read:
// the score, the counts by status and the Survived / NoCoverage mutants as `file:line mutator -> replacement` (listed equivalents as `Survived (excused)`, #1609).
//
//   node scripts/mutation-summary.mjs [--shard <name>] [--equivalents <file>] [--summary] <report.json | folder of reports>...
//   node scripts/mutation-summary.mjs --table [--equivalents <file>] [--summary] <folder>     one row per shard, then the lists
// Printed to the log; with --summary also appended to $GITHUB_STEP_SUMMARY (a job summary, 1 MiB at most: the lists are
// cut at LIMIT mutants per shard). Always exits 0: the gate steps decide red or green.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describeReportMutants, inferPackage, matchesEntry } from "./stryker-equivalents.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_EQUIVALENTS = join(here, "stryker-equivalent-mutants.json");
const LIMIT = 300;
const LISTED = new Set(["Survived", "NoCoverage"]);
const COUNTED = [
  "Killed",
  "Survived",
  "Excused",
  "NoCoverage",
  "Timeout",
  "RuntimeError",
  "CompileError",
  "Ignored",
];

/** The report files under `path`: the file, or every `*.json` in the folder and its sub-folders. */
function reportsIn(path) {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const full = join(path, entry.name);
    if (entry.isDirectory()) return reportsIn(full);
    return entry.name.endsWith(".json") ? [full] : [];
  });
}

const shortReplacement = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 80);

/** The counts, the score and the listed mutants of one report (excused equivalents excluded from Survived and total). */
export async function read(report, options = {}) {
  const equivalents = options.equivalents ?? [];
  const pkg = options.pkg ?? "agboss";
  const counts = Object.fromEntries(COUNTED.map((status) => [status, 0]));
  const listed = [];
  for (const [file, data] of Object.entries(report.files ?? {})) {
    const mutants = data.mutants ?? [];
    const fileEntries = equivalents.filter((entry) => entry.package === pkg && entry.file === file);
    const { descriptors } =
      fileEntries.length > 0
        ? await describeReportMutants(file, data, true, { allowMissingInstrumenter: true })
        : { descriptors: [] };
    mutants.forEach((mutant, index) => {
      const excused =
        mutant.status === "Survived" &&
        fileEntries.some((entry) => matchesEntry(entry, descriptors[index]));
      if (excused) {
        counts.Excused += 1;
        listed.push(
          `${file}:${mutant.location.start.line} Survived (excused) ${mutant.mutatorName} -> ${shortReplacement(mutant.replacement)}`,
        );
        return;
      }
      counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
      if (!LISTED.has(mutant.status)) return;
      listed.push(
        `${file}:${mutant.location.start.line} ${mutant.status} ${mutant.mutatorName} -> ${shortReplacement(mutant.replacement)}`,
      );
    });
  }
  const detected = counts.Killed + counts.Timeout;
  const total = detected + counts.Survived + counts.NoCoverage;
  const score = total === 0 ? 100 : Math.round((detected / total) * 10000) / 100;
  return { counts, score, listed };
}

function section(name, result) {
  const { counts, score, listed } = result;
  const excusedPart = counts.Excused > 0 ? `, Excused ${counts.Excused}` : "";
  const head = `### mutation shard ${name}: ${score} % (Killed ${counts.Killed}, Survived ${counts.Survived}, NoCoverage ${counts.NoCoverage}, Timeout ${counts.Timeout}${excusedPart})`;
  const cut =
    listed.length > LIMIT ? [`... ${listed.length - LIMIT} more (see the report artifact)`] : [];
  return [head, ...listed.slice(0, LIMIT), ...cut].join("\n");
}

function table(rows) {
  const lines = [
    "| shard | score | killed | survived | excused | no coverage | timeout |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const [name, r] of rows)
    lines.push(
      `| ${name} | ${r.score} % | ${r.counts.Killed} | ${r.counts.Survived} | ${r.counts.Excused} | ${r.counts.NoCoverage} | ${r.counts.Timeout} |`,
    );
  return lines.join("\n");
}

function loadEquivalents(path) {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return Array.isArray(parsed) ? parsed : [];
}

function parseCli(args) {
  let named;
  let equivalentsFile = DEFAULT_EQUIVALENTS;
  const paths = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--shard") named = args[(i += 1)];
    else if (args[i] === "--equivalents") equivalentsFile = resolve(args[(i += 1)] ?? "");
    else if (!args[i].startsWith("--")) paths.push(args[i]);
  }
  return { named, equivalentsFile, paths };
}

async function main() {
  const args = process.argv.slice(2);
  const { named, equivalentsFile, paths } = parseCli(args);
  const equivalents = loadEquivalents(equivalentsFile);
  const rows = [];
  for (const file of paths.flatMap(reportsIn)) {
    const pkg = inferPackage(file, named?.startsWith("cli-") ? "agboss-cli" : undefined);
    const result = await read(JSON.parse(readFileSync(file, "utf8")), { equivalents, pkg });
    rows.push([named ?? basename(file, ".json"), result]);
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  const out =
    rows.length === 0
      ? `mutation-summary: no report found (${paths.join(", ")}): the shard's run did not get as far as writing one`
      : [args.includes("--table") ? table(rows) : "", ...rows.map(([name, r]) => section(name, r))]
          .filter((part) => part !== "")
          .join("\n\n");
  console.log(out);
  if (args.includes("--summary") && process.env.GITHUB_STEP_SUMMARY !== undefined)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out}\n`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  await main();
