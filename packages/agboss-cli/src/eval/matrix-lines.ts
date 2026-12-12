import type { MatrixProfileRow, MatrixReport } from "./matrix-report.js";

/** What `agboss eval matrix` prints: the table of the profiles, then what the candidates did to each cohort and case. */

const latencyText = (ms: number | null): string =>
  ms === null ? "-" : `${String(Math.round(ms))}ms`;

const rateText = (rate: number): string => rate.toFixed(2);

/** One profile's cells. */
function cellsOf(row: MatrixProfileRow, base: string): string[] {
  return [
    row.profile === base ? `${row.profile} (base)` : row.profile,
    row.status,
    `${String(row.passAtK)}/${String(row.cases)}`,
    `${String(row.passHatK)}/${String(row.cases)}`,
    `$${row.spentUsd.toFixed(4)}`,
    String(Math.round(row.tokens)),
    latencyText(row.latencyP50Ms),
    latencyText(row.latencyP95Ms),
    row.pareto,
  ];
}

/** The table of the profiles, columns padded to the longest value. */
function tableOf(report: MatrixReport): string[] {
  const header = ["profile", "status", "pass@k", "pass^k", "USD", "tokens", "p50", "p95", "pareto"];
  const rows = report.profiles.map((row) => cellsOf(row, report.base));
  const widths = header.map((title, column) =>
    // Stryker disable next-line OptionalChaining: every row has a cell for every column
    Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  return [header, ...rows].map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

/** The report as lines: the table, each cohort of each candidate against the base, each regressed case. */
export function matrixLines(report: MatrixReport): string[] {
  const slices = report.slices.map(
    (one) =>
      `slice ${one.cohort} · ${one.profile}: pass rate ${rateText(one.baseRate)} → ${rateText(one.candidateRate)} over ${String(one.cases)} case${one.cases === 1 ? "" : "s"}${one.isRegressed ? " (regressed)" : ""}`,
  );
  const regressions = report.comparisons.flatMap((one) =>
    one.comparison.regressed.length === 0
      ? []
      : [`regressed · ${one.profile} · ${one.suite}: ${one.comparison.regressed.join(", ")}`],
  );
  return [...tableOf(report), ...slices, ...regressions];
}
