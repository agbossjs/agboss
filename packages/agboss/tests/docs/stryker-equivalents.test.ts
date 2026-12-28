/**
 * #1609: proven-equivalent mutants that cannot sit under a `// Stryker disable next-line` comment.
 * `scripts/stryker-equivalents.mjs` checks the list statically against Stryker's instrumenter and
 * gates shard JSON reports (with `thresholds.break: null` in both Stryker configs).
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";

const repo = new URL("../../../../", import.meta.url).pathname;
const script = join(repo, "scripts/stryker-equivalents.mjs");

interface Descriptor {
  readonly mutator: string;
  readonly line: string;
  readonly original: string;
  readonly replacement: string;
  readonly nth: number;
  readonly ignored: boolean;
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

interface ReportMutant {
  readonly id: string;
  readonly mutatorName: string;
  readonly replacement: string;
  readonly status: string;
  readonly location: {
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  };
}

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "stryker-equivalents-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const writeSrc = (pkg: string, file: string, content: string): void => {
  const full = join(dir, "packages", pkg, file);
  fs.mkdirSync(join(full, ".."), { recursive: true });
  fs.writeFileSync(full, content);
};

async function realMutantsOf(file: string, content: string): Promise<Descriptor[]> {
  const run = await runProcess(
    "node",
    [
      "--input-type=module",
      "-e",
      "const { instrumentFile } = await import(process.argv[2]); console.log(JSON.stringify((await instrumentFile(process.argv[3], process.argv[4])).mutants));",
      "inline",
      script,
      file,
      content,
    ],
    { cwd: repo },
  );
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout) as Descriptor[];
}

const toReportMutant = (d: Descriptor, status: string, id = "1"): ReportMutant => ({
  id,
  mutatorName: d.mutator,
  replacement: d.replacement,
  status,
  location: { start: d.start, end: d.end },
});

const atOf = <T>(items: readonly T[], index: number, label: string): T => {
  const item = items[index];
  if (item === undefined) throw new Error(`missing ${label}`);
  return item;
};

const toEntry = (
  pkg: string,
  file: string,
  d: Descriptor,
  reason = "equivalent by construction",
): Record<string, unknown> => ({
  package: pkg,
  file,
  mutator: d.mutator,
  line: d.line,
  original: d.original,
  replacement: d.replacement,
  nth: d.nth,
  reason,
});

async function runStatic(entries: unknown): Promise<{ code: number | null; said: string }> {
  const list = join(dir, "equivalents.json");
  fs.writeFileSync(list, JSON.stringify(entries));
  const run = await runProcess("node", [script, "--equivalents", list, "--root", dir], {
    cwd: repo,
  });
  return { code: run.status, said: run.stdout + run.stderr };
}

async function runGate(
  report: unknown,
  entries: unknown,
  reportName = "shard.json",
  extraArgs: readonly string[] = [],
): Promise<{ code: number | null; said: string }> {
  const list = join(dir, "equivalents.json");
  const reportFile = join(dir, reportName);
  fs.writeFileSync(list, JSON.stringify(entries));
  fs.writeFileSync(reportFile, JSON.stringify(report));
  const run = await runProcess(
    "node",
    [script, "--report", "--equivalents", list, ...extraArgs, reportFile],
    { cwd: repo },
  );
  return { code: run.status, said: run.stdout + run.stderr };
}

const DUP_LINE =
  'export const pair = (a: string, b: string): string => (a ?? "") + ":" + (b ?? "");\n';
const SPLIT_LINE =
  "export const first = (): boolean => true;\nexport const second = (): boolean => true;\n";

describe("scripts/stryker-equivalents.mjs — static check", () => {
  it("passes the repository's committed list", async () => {
    const run = await runProcess("node", [script], { cwd: repo });

    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("each match one unignored mutant");
  });

  it("matches an unignored mutant and distinguishes two identical mutants on one line", async () => {
    writeSrc("agboss", "src/dup.ts", DUP_LINE);
    const mutants = await realMutantsOf("src/dup.ts", DUP_LINE);
    const empties = mutants.filter((m) => m.mutator === "StringLiteral" && m.original === '""');

    expect(empties).toHaveLength(2);
    expect(empties.map((m) => m.nth)).toEqual([1, 2]);
    const secondEmpty = atOf(empties, 1, "second empty string literal");
    const ok = await runStatic([toEntry("agboss", "src/dup.ts", secondEmpty)]);
    expect(ok.code).toBe(0);

    const staleNth = await runStatic([{ ...toEntry("agboss", "src/dup.ts", secondEmpty), nth: 3 }]);
    expect(staleNth.code).toBe(1);
    expect(staleNth.said).toContain("stale — matches no mutant");
  });

  it("fails an entry already hidden by a Stryker disable, a missing file, or a duplicate", async () => {
    const disabled = [
      "export const keyOf = (id: string | undefined): string =>",
      "  // Stryker disable next-line StringLiteral: empty key matches undefined",
      '  id ?? "";',
      "",
    ].join("\n");
    writeSrc("agboss", "src/dis.ts", disabled);
    const mutants = await realMutantsOf("src/dis.ts", disabled);
    const ignored = mutants.find((m) => m.ignored);
    if (ignored === undefined) throw new Error("expected ignored mutant");

    const hidden = await runStatic([toEntry("agboss", "src/dis.ts", ignored)]);
    expect(hidden.code).toBe(1);
    expect(hidden.said).toContain("already hidden by a Stryker disable");

    const missing = await runStatic([toEntry("agboss", "src/gone.ts", ignored)]);
    expect(missing.code).toBe(1);
    expect(missing.said).toContain("file does not exist");

    writeSrc("agboss", "src/dup.ts", DUP_LINE);
    const one = atOf(await realMutantsOf("src/dup.ts", DUP_LINE), 0, "mutant");
    const dup = await runStatic([
      toEntry("agboss", "src/dup.ts", one),
      toEntry("agboss", "src/dup.ts", one),
    ]);
    expect(dup.code).toBe(1);
    expect(dup.said).toContain("listed twice");
  });

  it.each([
    ["empty reason", { reason: "   " }, /needs reason/],
    ["invalid package", { package: "other" }, /package "other"/],
    ["mutant id field", { id: "42" }, /unexpected field\(s\) id/],
    ["lineNumber field", { lineNumber: 1 }, /unexpected field\(s\) lineNumber/],
    ["zero nth", { nth: 0 }, /nth must be a positive integer/],
    ["untrimmed line", { line: "  x  " }, /single trimmed source line/],
  ])("rejects an entry with %s", async (_name, patch, pattern) => {
    const base = {
      package: "agboss",
      file: "src/a.ts",
      mutator: "StringLiteral",
      line: 'export const x = "";',
      original: '""',
      replacement: '"Stryker was here!"',
      nth: 1,
      reason: "equivalent",
    };
    const run = await runStatic([{ ...base, ...patch }]);

    expect(run.code).toBe(1);
    expect(run.said).toMatch(pattern);
  });
});

describe("scripts/stryker-equivalents.mjs — report gate", () => {
  it("compares report replacement to the instrumenter and tells apart two identical mutants on one line", async () => {
    const mutants = await realMutantsOf("src/dup.ts", DUP_LINE);
    const empties = mutants.filter((m) => m.mutator === "StringLiteral" && m.original === '""');
    const [first, second] = empties;
    if (!first || !second) throw new Error("expected two empty string literals");

    // Report fixture built from the real instrumenter's 1-based output
    const report = {
      schemaVersion: "2",
      files: {
        "src/dup.ts": {
          language: "typescript",
          source: DUP_LINE,
          mutants: mutants.map((m) =>
            toReportMutant(m, m === second ? "Survived" : "Killed", String(m.start.column)),
          ),
        },
      },
    };
    const entrySecond = toEntry("agboss", "src/dup.ts", second);
    const pass = await runGate(report, [entrySecond]);
    expect(pass.code).toBe(0);
    expect(pass.said).toContain("passed (1 excused, 1 listed)");

    // Listing only the first mutant fails twice: first was Killed, second is an unlisted survivor
    const wrongNth = await runGate(report, [toEntry("agboss", "src/dup.ts", first)]);
    expect(wrongNth.code).toBe(1);
    expect(wrongNth.said).toContain("listed equivalent mutant was Killed");
    expect(wrongNth.said).toContain("unlisted Survived");
    expect(wrongNth.said).toContain('"nth": 2');
    expect(wrongNth.said).not.toMatch(/"reason"\s*:/);
  });

  it("handles line-range shards: absent entries are not stale, and file-wide nth still matches", async () => {
    const all = await realMutantsOf("src/split.ts", SPLIT_LINE);
    const line2Bool = all.find((m) => m.mutator === "BooleanLiteral" && m.start.line === 2);
    const line1Bool = all.find((m) => m.mutator === "BooleanLiteral" && m.start.line === 1);
    if (!line1Bool || !line2Bool) throw new Error("expected boolean literals on lines 1 and 2");

    // Shard only reports line 2; file source still has both lines, so line 2 keeps nth: 2
    const report = {
      schemaVersion: "2",
      files: {
        "src/split.ts": {
          language: "typescript",
          source: SPLIT_LINE,
          mutants: [toReportMutant(line2Bool, "Survived")],
        },
      },
    };
    const run = await runGate(report, [
      toEntry("agboss", "src/split.ts", line1Bool),
      toEntry("agboss", "src/split.ts", line2Bool),
      toEntry("agboss-cli", "src/other.ts", line1Bool),
    ]);

    expect(run.code).toBe(0);
    expect(run.said).toContain("passed (1 excused, 3 listed)");
  });

  it("always fails NoCoverage even if listed, and fails missing/unreadable reports", async () => {
    const mutants = await realMutantsOf("src/dup.ts", DUP_LINE);
    const target = atOf(
      mutants.filter((m) => m.mutator === "StringLiteral" && m.original === '""'),
      0,
      "empty string literal",
    );
    const report = {
      schemaVersion: "2",
      files: {
        "src/dup.ts": {
          language: "typescript",
          source: DUP_LINE,
          mutants: [toReportMutant(target, "NoCoverage")],
        },
      },
    };
    const nocov = await runGate(report, [toEntry("agboss", "src/dup.ts", target)]);
    expect(nocov.code).toBe(1);
    expect(nocov.said).toContain("NoCoverage");

    const list = join(dir, "empty.json");
    fs.writeFileSync(list, "[]");
    const missing = await runProcess("node", [
      script,
      "--report",
      "--equivalents",
      list,
      join(dir, "does-not-exist.json"),
    ]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("could not be read");
  });

  it("infers agboss-cli from cli-* report names and supports --package", async () => {
    const mutants = await realMutantsOf("src/cli-file.ts", DUP_LINE);
    const target = atOf(
      mutants.filter((m) => m.mutator === "StringLiteral" && m.original === '""'),
      0,
      "empty string literal",
    );
    const report = {
      schemaVersion: "2",
      files: {
        "src/cli-file.ts": {
          language: "typescript",
          source: DUP_LINE,
          mutants: [toReportMutant(target, "Survived")],
        },
      },
    };
    const cliPass = await runGate(
      report,
      [toEntry("agboss-cli", "src/cli-file.ts", target)],
      "cli-demo.json",
    );
    expect(cliPass.code).toBe(0);

    const wrongPkg = await runGate(
      report,
      [toEntry("agboss", "src/cli-file.ts", target)],
      "cli-demo.json",
    );
    expect(wrongPkg.code).toBe(1);
  });
});

describe("#1609: Stryker configs leave breaking to the equivalents gate", () => {
  it("sets thresholds.break to null in both core and CLI Stryker configs", async () => {
    const run = await runProcess(
      "node",
      [
        "--input-type=module",
        "-e",
        "const { coreStrykerConfig } = await import(process.argv[2]); const { SHARDS } = await import(process.argv[3]); console.log(JSON.stringify(coreStrykerConfig(SHARDS, 'fencing-leases').thresholds));",
        "inline",
        join(repo, "scripts/stryker-core-config.mjs"),
        join(repo, "packages/agboss/stryker.config.mjs"),
      ],
      { cwd: repo },
    );
    expect(run.status).toBe(0);
    expect((JSON.parse(run.stdout) as { break: unknown }).break).toBeNull();

    const cli = fs.readFileSync(join(repo, "packages/agboss-cli/stryker.config.mjs"), "utf8");
    expect(cli).toMatch(/thresholds:\s*\{[^}]*break:\s*null\b/);
    expect(cli).not.toMatch(/break:\s*100\b/);
  });
});
