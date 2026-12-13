// #1553: the supported LangGraph / LangChain versions — `langchain-matrix.json` at the root — and
// what must agree with it: `@agboss/core`'s ranges (`^<floor>`), the lockfile (`<ceiling>`), the CLI's
// Studio pin, and the supported-versions table of the docs (between the matrix markers).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MATRIX_FILE = "langchain-matrix.json";
export const CORE_PACKAGE = "packages/agboss/package.json";
export const CLI_PACKAGE = "packages/agboss-cli/package.json";
/** The documents that carry the table, each between the markers. */
export const MATRIX_DOCS = ["README.md", "packages/agboss/README.md", "wiki/Architecture.md"];
export const START_MARKER = "<!-- langchain-matrix:start -->";
export const END_MARKER = "<!-- langchain-matrix:end -->";

const readJson = (root, file) => JSON.parse(readFileSync(join(root, file), "utf8"));

/** The matrix: `{ floor, ceiling, studio }`, each package → exact version. */
export const matrixOf = (root) => readJson(root, MATRIX_FILE);

/** `1.2.3` → [1, 2, 3]; a prerelease or anything else → undefined. */
export function stableOf(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

/** Negative, zero or positive as `a` sorts before, with or after `b` (stable versions). */
export function compareVersions(a, b) {
  const [x, y] = [stableOf(a), stableOf(b)];
  if (!x || !y) throw new Error(`not a stable version: ${x ? b : a}`);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The newest stable version of `versions` in the major of `current`, never older than it. */
export function latestInMajor(current, versions) {
  const major = stableOf(current)?.[0];
  return versions
    .filter((v) => stableOf(v)?.[0] === major)
    .reduce((best, v) => (compareVersions(v, best) > 0 ? v : best), current);
}

/** The floor and ceiling against each other and the core's ranges. */
function bandProblemsOf(matrix, core) {
  return Object.entries(matrix.floor).flatMap(([name, floor]) => {
    const ceiling = matrix.ceiling[name];
    const ordered =
      ceiling === undefined
        ? [`${name}: a floor without a ceiling`]
        : compareVersions(floor, ceiling) > 0
          ? [`${name}: floor ${floor} above ceiling ${ceiling}`]
          : [];
    const range =
      core[name] === `^${floor}`
        ? []
        : [`${CORE_PACKAGE}: ${name} is ${core[name]}, not ^${floor}`];
    return [...ordered, ...range];
  });
}

/** The ceiling against the lockfile. */
function lockProblemsOf(matrix, lock) {
  return Object.entries(matrix.ceiling).flatMap(([name, ceiling]) => {
    const locked = lock[`node_modules/${name}`]?.version;
    return [
      ...(matrix.floor[name] === undefined ? [`${name}: a ceiling without a floor`] : []),
      ...(locked === ceiling
        ? []
        : [`package-lock.json: ${name} resolves ${locked}, not ${ceiling}`]),
    ];
  });
}

/** The docs' tables against the matrix. */
function docProblemsOf(root, matrix) {
  return MATRIX_DOCS.flatMap((doc) => {
    const block = tableBlockOf(readFileSync(join(root, doc), "utf8"));
    if (block === undefined) return [`${doc}: no ${START_MARKER} … ${END_MARKER} block`];
    return block === matrixTable(matrix)
      ? []
      : [`${doc}: the supported-versions table is not the matrix's`];
  });
}

/** Every disagreement of the repository with its matrix, as sentences (none: in sync). */
export function matrixProblems(root) {
  const matrix = matrixOf(root);
  const cli = readJson(root, CLI_PACKAGE).dependencies ?? {};
  return [
    ...bandProblemsOf(matrix, readJson(root, CORE_PACKAGE).dependencies ?? {}),
    ...lockProblemsOf(matrix, readJson(root, "package-lock.json").packages ?? {}),
    ...Object.entries(matrix.studio)
      .filter(([name, pin]) => cli[name] !== pin)
      .map(([name, pin]) => `${CLI_PACKAGE}: ${name} is ${cli[name]}, not ${pin}`),
    ...docProblemsOf(root, matrix),
  ];
}

/** The table the docs carry, rendered from the matrix (Prettier's own table layout). */
export function matrixTable(matrix) {
  const rows = [
    ["Package", "Floor (oldest supported)", "Ceiling (newest tested)"],
    ...Object.keys(matrix.ceiling).map((name) => [
      `\`${name}\``,
      matrix.floor[name],
      matrix.ceiling[name],
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  const line = (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(" | ")} |`;
  const rule = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;
  return [line(rows[0]), rule, ...rows.slice(1).map(line)].join("\n");
}

/** The text between the markers, trimmed; undefined without them. */
export function tableBlockOf(text) {
  const start = text.indexOf(START_MARKER);
  const end = text.indexOf(END_MARKER);
  if (start === -1 || end < start) return undefined;
  return text.slice(start + START_MARKER.length, end).trim();
}

/** `text` with the block between the markers replaced by the matrix's table. */
export function withMatrixTable(text, matrix) {
  const start = text.indexOf(START_MARKER);
  const end = text.indexOf(END_MARKER);
  if (start === -1 || end < start) throw new Error(`no ${START_MARKER} … ${END_MARKER} block`);
  return `${text.slice(0, start + START_MARKER.length)}\n\n${matrixTable(matrix)}\n\n${text.slice(end)}`;
}
