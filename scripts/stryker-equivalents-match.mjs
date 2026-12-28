// Schema, instrumenter and source-matching helpers for scripts/stryker-equivalents.mjs (#1609);
// also used by scripts/mutation-summary.mjs (lazy instrumenter load so jobs without node_modules still run).
import { basename, resolve } from "node:path";

export const PACKAGES = ["agboss", "agboss-cli"];
const FIELDS = ["package", "file", "mutator", "line", "original", "replacement", "nth", "reason"];
const FIELD_SET = new Set(FIELDS);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const mutantKey = (d) => JSON.stringify([d.mutator, d.line, d.original, d.replacement]);
const spanKey = (d) =>
  `${String(d.start.line)}:${String(d.start.column)}-${String(d.end.line)}:${String(d.end.column)}\0${d.mutator}\0${d.replacement}`;
const identityOf = (e) =>
  JSON.stringify([e.package, e.file, e.mutator, e.line, e.original, e.replacement, e.nth]);

const ENTRY_RULES = [
  [
    (e) => PACKAGES.includes(e.package),
    (e) => `package "${String(e.package)}" is none of ${PACKAGES.join(", ")}`,
  ],
  [(e) => isText(e.file), () => "needs file"],
  [(e) => !isText(e.file) || !e.file.startsWith("/"), () => "file must be relative to its package"],
  [(e) => isText(e.mutator), () => "needs mutator"],
  [(e) => isText(e.line), () => "needs line"],
  [
    (e) => !isText(e.line) || (e.line === e.line.trim() && !e.line.includes("\n")),
    () => "line must be the single trimmed source line",
  ],
  [(e) => typeof e.original === "string" && e.original.length > 0, () => "needs original"],
  [(e) => typeof e.replacement === "string", () => "needs replacement"],
  [(e) => Number.isInteger(e.nth) && e.nth >= 1, () => "nth must be a positive integer"],
  [(e) => isText(e.reason), () => "needs reason"],
];

const checkEntryValues = (entry, at) =>
  ENTRY_RULES.flatMap(([ok, message]) => (ok(entry) ? [] : [`${at}: ${message(entry)}`]));

/** Schema and duplicate violations for a list of equivalent-mutant entries. */
export function problemsOfList(entries) {
  if (!Array.isArray(entries)) return ["EQUIVALENT_MUTANTS is not an array"];
  const problems = [];
  const seen = new Set();
  entries.forEach((entry, index) => {
    const at = `EQUIVALENT_MUTANTS[${String(index)}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${at}: needs ${FIELDS.join(", ")}`);
      return;
    }
    const extra = Object.keys(entry).filter((key) => !FIELD_SET.has(key));
    if (extra.length > 0) problems.push(`${at}: unexpected field(s) ${extra.join(", ")}`);
    const entryIssues = checkEntryValues(entry, at);
    problems.push(...entryIssues);
    if (entryIssues.length > 0) return;
    const id = identityOf(entry);
    if (seen.has(id)) problems.push(`${at}: ${entry.package}/${entry.file} is listed twice`);
    else seen.add(id);
  });
  return problems;
}

const loggerOf = (warnings) => {
  const quiet = () => undefined;
  const off = () => false;
  return {
    warn: (message) => warnings.push(String(message)),
    debug: quiet,
    info: quiet,
    error: quiet,
    trace: quiet,
    fatal: quiet,
    isDebugEnabled: off,
    isTraceEnabled: off,
    isInfoEnabled: off,
    isWarnEnabled: () => true,
    isErrorEnabled: off,
    isFatalEnabled: off,
  };
};

function sliceSource(lines, start, end) {
  if (!start || !end || start.line < 1 || end.line > lines.length) return "";
  if (start.line === end.line)
    return (lines[start.line - 1] ?? "").slice(start.column - 1, end.column - 1);
  return [
    (lines[start.line - 1] ?? "").slice(start.column - 1),
    ...lines.slice(start.line, end.line - 1),
    (lines[end.line - 1] ?? "").slice(0, end.column - 1),
  ].join("\n");
}

const bySourceOrder = (a, b) =>
  a.start.line - b.start.line ||
  a.start.column - b.start.column ||
  a.end.line - b.end.line ||
  a.end.column - b.end.column ||
  a.mutator.localeCompare(b.mutator) ||
  a.replacement.localeCompare(b.replacement);

/** Assigns 1-based `nth` in source order per (mutator, line, original, replacement). */
function numberMutants(descriptors) {
  const counts = new Map();
  const ordered = [...descriptors].sort(bySourceOrder);
  for (const item of ordered) {
    const key = mutantKey(item);
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    item.nth = next;
  }
  return ordered;
}

const toDescriptor = (lines, mutant, offset = 0) => {
  const start = {
    line: mutant.location.start.line + offset,
    column: mutant.location.start.column + offset,
  };
  const rawEnd = mutant.location.end;
  const end = rawEnd
    ? { line: rawEnd.line + offset, column: rawEnd.column + offset }
    : { line: 0, column: 0 };
  return {
    mutator: String(mutant.mutatorName ?? ""),
    line: (lines[start.line - 1] ?? "").trim(),
    original: sliceSource(lines, start, end),
    replacement: String(mutant.replacement ?? ""),
    ignored: mutant.statusReason !== undefined,
    start,
    end,
    nth: 1,
  };
};

async function loadInstrumenter(allowMissing) {
  try {
    return (await import("@stryker-mutator/instrumenter")).Instrumenter;
  } catch (error) {
    if (allowMissing) return undefined;
    throw error;
  }
}

/** Runs Stryker's instrumenter on `content` and returns normalized, source-ordered, `nth`-numbered descriptors. */
export async function instrumentFile(name, content, options = {}) {
  const Instrumenter = await loadInstrumenter(options.allowMissingInstrumenter === true);
  if (Instrumenter === undefined) return undefined;
  const warnings = [];
  const { mutants } = await new Instrumenter(loggerOf(warnings)).instrument(
    [{ name, content, mutate: true }],
    { excludedMutations: [], ignorers: [], plugins: null },
  );
  const lines = content.split("\n");
  return {
    warnings,
    mutants: numberMutants(mutants.map((mutant) => toDescriptor(lines, mutant, 1))),
  };
}

/** True when a normalized mutant descriptor matches an entry of the equivalent list. */
export const matchesEntry = (entry, descriptor) =>
  entry.mutator === descriptor.mutator &&
  entry.line === descriptor.line &&
  entry.original === descriptor.original &&
  entry.replacement === descriptor.replacement &&
  entry.nth === descriptor.nth;

/** Determines which package (`agboss` or `agboss-cli`) a report belongs to. */
export function inferPackage(reportPath, explicitPkg) {
  if (explicitPkg !== undefined) {
    if (!PACKAGES.includes(explicitPkg))
      throw new Error(`--package "${explicitPkg}" is none of ${PACKAGES.join(", ")}`);
    return explicitPkg;
  }
  const normalized = resolve(reportPath).replaceAll("\\", "/");
  if (normalized.includes("/packages/agboss-cli/")) return "agboss-cli";
  if (normalized.includes("/packages/agboss/")) return "agboss";
  return basename(reportPath, ".json").startsWith("cli-") ? "agboss-cli" : "agboss";
}

/** Computes descriptors for every reported mutant, using the instrumenter on full `source` when requested. */
export async function describeReportMutants(file, fileData, needsInstrumenter, options = {}) {
  const lines = typeof fileData.source === "string" ? fileData.source.split("\n") : [];
  const raw = fileData.mutants.map((mutant) => toDescriptor(lines, mutant, 0));
  numberMutants([...raw]);
  if (!needsInstrumenter || typeof fileData.source !== "string")
    return { descriptors: raw, warnings: [] };
  const instrumented = await instrumentFile(file, fileData.source, options);
  if (instrumented === undefined) return { descriptors: raw, warnings: [] };
  const bySpan = new Map();
  for (const item of instrumented.mutants) {
    const key = spanKey(item);
    bySpan.set(key, [...(bySpan.get(key) ?? []), item]);
  }
  const descriptors = raw.map((item) => bySpan.get(spanKey(item))?.shift() ?? item);
  return { descriptors, warnings: instrumented.warnings };
}
