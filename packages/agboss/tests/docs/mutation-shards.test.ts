/**
 * #1186 — the nightly cold mutation run covers every shard the PR run does. `mutation-nightly.yml`
 * once missed `a2a-direct`, so the run that trusts no cache never touched it. Both workflows take their shards from
 * the plan (`scripts/mutation-changed.mjs`, which reads `stryker.config.mjs`: every shard, the ones a dispatch names,
 * or the touched ones, never a list of their own); the plan's `--shards all` must be the config's set.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";

const repo = new URL("../../../../", import.meta.url).pathname;
const read = (path: string): string => readFileSync(join(repo, path), "utf8");

/** The names of a workflow's `matrix.shard: [ … ]` list (the mutation job's matrix). */
const shardsOfWorkflow = (workflow: string): string[] => {
  const list = /^\s*shard:\s*\[([^\]]*)\]/m.exec(workflow)?.[1];
  if (list === undefined) throw new Error("no `shard: [ … ]` matrix list in the workflow");
  return list
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
};

/**
 * The shard names `stryker.config.mjs` defines: the keys of its `SHARDS` object, at two spaces — an
 * object, or one a function of a `stryker-ranges*.mjs` module builds (`ranges.filesPiiShard()`, #1269;
 * `core.fencingShard()`, `a2a.streamShard()`, #1376).
 */
const shardsOfStryker = (config: string): string[] => {
  const body = /(?:export )?const SHARDS = \{\n([\s\S]*?)\n\};\n/.exec(config)?.[1];
  if (body === undefined) throw new Error("no `const SHARDS = { … };` in stryker.config.mjs");
  return [...body.matchAll(/^ {2}"?([\w-]+)"?: (?:\{|\w+\.\w+\(\),)$/gm)].map(
    (found) => found[1] ?? "",
  );
};

const sorted = (names: readonly string[]): string[] => [...names].sort();

/** What `node scripts/mutation-changed.mjs <args>` prints and whether it succeeded. */
async function plan(
  ...args: string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // inside GitHub Actions the plan writes `shards=` to $GITHUB_OUTPUT's file: here it must print
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  return runProcess("node", [join(repo, "scripts/mutation-changed.mjs"), ...args], {
    cwd: repo,
    env,
  });
}

describe("#1186: the mutation workflows run the shards stryker.config.mjs defines", () => {
  // the CLI's shards (packages/agboss-cli/stryker-shards.mjs) run as `cli-<shard>` beside the core's (#1485)
  const defined = [
    ...shardsOfStryker(read("packages/agboss/stryker.config.mjs")),
    ...shardsOfStryker(read("packages/agboss-cli/stryker-shards.mjs")).map((name) => `cli-${name}`),
  ];

  it("`--shards all` (the nightly) is every shard the config defines, once", async () => {
    const run = await plan("--shards", "all", "--github-output");
    const listed = JSON.parse(/^shards=(.*)$/m.exec(run.stdout)?.[1] ?? "null") as string[];

    expect(defined.length).toBeGreaterThan(10);
    expect(new Set(listed).size).toBe(listed.length);
    expect(sorted(listed)).toEqual(sorted(defined));
  });

  it("`--shards a,b` (a dispatch) is those shards, and a name that is no shard fails", async () => {
    const some = await plan("--shards", "fence-tree,mesh-charge", "--github-output");
    const bad = await plan("--shards", "fence-tree,no-such-shard", "--github-output");

    expect(some.stdout).toContain('shards=["fence-tree","mesh-charge"]');
    expect({
      status: bad.status,
      stderr: bad.stderr.includes("no mutation shard no-such-shard"),
    }).toEqual({
      status: 1,
      stderr: true,
    });
  });

  it("both workflows take their shards from the plan, in the reusable job, never from a list of their own", () => {
    for (const file of ["mutation-nightly.yml"]) {
      const workflow = read(`.github/workflows/${file}`);

      expect(workflow).toContain("uses: ./.github/workflows/mutation-shards.yml");
      expect(() => shardsOfWorkflow(workflow)).toThrow(/no `shard/);
    }
    expect(read(".github/workflows/mutation-shards.yml")).toContain(
      "shard: ${{ fromJSON(inputs.shards) }}",
    );
  });

  it("the reusable job runs, reports and reruns a shard `cli-<shard>` in the CLI's package, as one of the core in the core's (#1485)", () => {
    const job = read(".github/workflows/mutation-shards.yml");

    expect(job).toContain("startsWith(matrix.shard, 'cli-') && 'packages/agboss-cli'");
    expect(job).toContain("startsWith(matrix.shard, 'cli-') && '@agboss/cli'");
    expect(job).toContain('npm run test:mutation -w "$WORKSPACE" -- $FORCE');
    expect(job).toContain("id: mutation");
    expect(job).toContain(
      "node scripts/stryker-equivalents.mjs --report ${{ env.PACKAGE_DIR }}/reports/mutation/${{ matrix.shard }}.json",
    );
    expect(job).toContain("if: ${{ !cancelled() && steps.mutation.outcome == 'success' }}");
    expect(job.indexOf("stryker-equivalents.mjs --report")).toBeGreaterThan(
      job.indexOf("npm run test:mutation"),
    );
    expect(job.indexOf("stryker-timeouts.mjs --rerun")).toBeGreaterThan(
      job.indexOf("stryker-equivalents.mjs --report"),
    );
    expect(job).toContain(
      "path: ${{ env.PACKAGE_DIR }}/reports/stryker-incremental-${{ matrix.shard }}.json",
    );
    expect(job).toContain(
      "--rerun --rerun-dir ${{ env.PACKAGE_DIR }} ${{ env.PACKAGE_DIR }}/reports/mutation/${{ matrix.shard }}.json",
    );
    // the cache key holds the shard's own conditions, of either package, and a failed shard's run is kept too
    expect(job).toContain("node scripts/mutation-cache-key.mjs ${{ matrix.shard }}");
    expect(job).toContain("if: always()\n        uses: actions/cache/save@");
    // the CLI's stream path is a shard of its own now, never a step of the core's `stream` shard
    expect(job).not.toContain("matrix.shard == 'stream'");
  });

  it("a pull request's CI runs no mutation: `check` waits for five jobs, and only the nightly calls the shards' job", () => {
    const pull = read(".github/workflows/ci.yml");

    expect(pull).toContain(
      "needs: [static, tests, coverage, packages, packages-coverage, engines-floor]",
    );
    expect(pull).toContain("length == 6 and (to_entries | all(.[];");
    expect(pull).not.toMatch(/MUTATION_BLOCKING|mutation-plan/);
    expect(pull).not.toContain("uses: ./.github/workflows/mutation-shards.yml");
    expect(pull).not.toMatch(/^ {2}mutation[\w-]*:/m);
    const nightly = read(".github/workflows/mutation-nightly.yml");
    expect(nightly).toContain("cold: ${{ inputs.cold }}");
    expect(nightly).toMatch(/cold:\n(.*\n){2} {8}default: true/);
  });

  it("a new push cancels the older run of its own pull request, and no other run", () => {
    const ci = read(".github/workflows/ci.yml");

    expect(ci).toContain(
      "\nconcurrency:\n  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}\n" +
        "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
    );
  });

  // The user's decision of 2026-12-23: the heavy jobs leave the pull request, they do not leave CI.
  it("a pull request skips engines-floor, the faults shards and the merged coverage; main, the nightly and a dispatch run them", () => {
    const ci = read(".github/workflows/ci.yml");
    const on = ci.slice(ci.indexOf("\non:"), ci.indexOf("\npermissions:"));
    const job = (name: string) => ci.slice(ci.indexOf(`\n  ${name}:`)).split(/\n {2}\S/)[1] ?? "";
    const heavy = "if: ${{ github.event_name != 'pull_request' }}";

    expect(on).toContain("pull_request:");
    expect(on).toContain("push:");
    expect(on).toMatch(/schedule:\s+- cron: "/);
    expect(on).toContain("workflow_dispatch:");

    expect(ci.slice(ci.indexOf("\n  engines-floor:"))).toMatch(
      new RegExp(`^\\n  engines-floor:\\n    ${heavy.replace(/[$.{}|']/g, "\\$&")}`),
    );
    expect(ci.slice(ci.indexOf("\n  coverage:"))).toMatch(
      new RegExp(`^\\n  coverage:\\n    needs: tests\\n    ${heavy.replace(/[$.{}|']/g, "\\$&")}`),
    );
    const matrix =
      /matrix: \$\{\{ fromJSON\(github\.event_name == 'pull_request' && '(.*)' \|\| '(.*)'\) \}\}/.exec(
        job("tests"),
      );
    expect(matrix).not.toBeNull();
    expect(matrix?.[1]).toContain('"project":"unit"');
    expect(matrix?.[1]).not.toContain("faults");
    expect(matrix?.[2]).toContain('"project":"faults"');
    expect(matrix?.[2]).toContain(matrix?.[1]?.slice(11, -2) ?? "unreachable");

    // `check` stays red for a skipped job, except these two on a pull request
    expect(ci).toContain(
      "LIGHT: ${{ github.event_name == 'pull_request' && '[\"coverage\",\"engines-floor\"]' || '[]' }}",
    );
  });
});

describe("`npm run mutation:touched` (the local gate before a merge)", () => {
  it("is `mutation-changed.mjs --run`", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> })
      .scripts;

    expect(scripts["mutation:touched"]).toBe("node scripts/mutation-changed.mjs --run");
  });

  it("runs per shard what CI's shard job ran: the reach check, the incremental run, the Timeout check; a CLI shard in the CLI's package", async () => {
    const run = await plan("--shards", "fence-tree,cli-stream", "--run", "--dry-run");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("== mutation shard fence-tree");
    expect(run.stdout).toContain(
      "node scripts/check-mutation-reach.mjs --shard fence-tree --workers 1",
    );
    expect(run.stdout).toContain("MUTATION_SHARD=fence-tree npm run test:mutation -w @agboss/core");
    expect(run.stdout).toContain(
      "node scripts/stryker-equivalents.mjs --report packages/agboss/reports/mutation/fence-tree.json",
    );
    expect(run.stdout).toContain(
      "node scripts/stryker-timeouts.mjs --rerun --rerun-dir packages/agboss packages/agboss/reports/mutation/fence-tree.json",
    );
    expect(run.stdout).toContain("MUTATION_SHARD=cli-stream npm run test:mutation -w @agboss/cli");
    expect(run.stdout).toContain(
      "node scripts/stryker-equivalents.mjs --report packages/agboss-cli/reports/mutation/cli-stream.json",
    );
    expect(run.stdout).toContain(
      "--rerun-dir packages/agboss-cli packages/agboss-cli/reports/mutation/cli-stream.json",
    );
  });
});

describe("#1186: the readers", () => {
  it("read a matrix list across lines, and a SHARDS object with quoted keys", () => {
    expect(
      shardsOfWorkflow(
        "        shard:\n          [\n            a,\n            b-c,\n          ]\n",
      ),
    ).toEqual(["a", "b-c"]);
    expect(
      shardsOfStryker(
        'const SHARDS = {\n  // note\n  a: {\n    x: 1,\n  },\n  "b-c": {\n  },\n  "d-e": ranges.dShard(),\n  f: core.fShard(),\n};\n',
      ),
    ).toEqual(["a", "b-c", "d-e", "f"]);
  });

  it("refuse a file where they find no list, so a renamed key cannot pass as an empty equal list", () => {
    expect(() => shardsOfWorkflow("jobs: {}")).toThrow(/no `shard/);
    expect(() => shardsOfStryker("export default {}")).toThrow(/no `const SHARDS/);
  });
});

describe("the shard summary (scripts/mutation-summary.mjs)", () => {
  it("lists the survivors and the lines no test runs as file:line, with the score", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mutation-summary-"));
    const report = join(dir, "demo.json");
    const at = (line: number): object => ({ start: { line, column: 1 }, end: { line, column: 5 } });
    writeFileSync(
      report,
      JSON.stringify({
        files: {
          "src/a.ts": {
            mutants: [
              { status: "Killed", mutatorName: "X", location: at(1) },
              {
                status: "Survived",
                mutatorName: "ConditionalExpression",
                replacement: "true",
                location: at(12),
              },
              {
                status: "NoCoverage",
                mutatorName: "StringLiteral",
                replacement: '""',
                location: at(30),
              },
            ],
          },
        },
      }),
    );
    const run = await runProcess("node", [
      join(repo, "scripts/mutation-summary.mjs"),
      "--shard",
      "demo",
      report,
    ]);

    expect(run.stdout).toContain(
      "### mutation shard demo: 33.33 % (Killed 1, Survived 1, NoCoverage 1, Timeout 0)",
    );
    expect(run.stdout).toContain("src/a.ts:12 Survived ConditionalExpression -> true");
    expect(run.stdout).toContain('src/a.ts:30 NoCoverage StringLiteral -> ""');
  });

  it("shows listed equivalent survivors as excused and excludes them from Survived and total (#1609)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mutation-summary-eq-"));
    const source = "export const pick = (a: string) => a === a ? a : a;\n";
    const list = join(dir, "equivalents.json");
    const report = join(dir, "demo.json");
    const instrumenterOut = await runProcess(
      "node",
      [
        "--input-type=module",
        "-e",
        "const { instrumentFile } = await import(process.argv[2]); console.log(JSON.stringify((await instrumentFile('src/a.ts', process.argv[3])).mutants));",
        "inline",
        join(repo, "scripts/stryker-equivalents.mjs"),
        source,
      ],
      { cwd: repo },
    );
    const instrumented = JSON.parse(instrumenterOut.stdout) as {
      mutator: string;
      line: string;
      original: string;
      replacement: string;
      nth: number;
      start: { line: number; column: number };
      end: { line: number; column: number };
    }[];
    const target = instrumented.find((m) => m.mutator === "ConditionalExpression");
    if (target === undefined) throw new Error("expected ConditionalExpression mutant");
    writeFileSync(
      list,
      JSON.stringify([
        {
          package: "agboss",
          file: "src/a.ts",
          mutator: target.mutator,
          line: target.line,
          original: target.original,
          replacement: target.replacement,
          nth: target.nth,
          reason: "both branches return a",
        },
      ]),
    );
    writeFileSync(
      report,
      JSON.stringify({
        files: {
          "src/a.ts": {
            source,
            mutants: instrumented.map((m) => ({
              id: "ignored",
              mutatorName: m.mutator,
              replacement: m.replacement,
              status: m === target ? "Survived" : "Killed",
              location: { start: m.start, end: m.end },
            })),
          },
        },
      }),
    );
    const run = await runProcess("node", [
      join(repo, "scripts/mutation-summary.mjs"),
      "--shard",
      "demo",
      "--equivalents",
      list,
      "--table",
      report,
    ]);

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("100 %");
    expect(run.stdout).toContain("Excused 1");
    expect(run.stdout).toContain("Survived 0");
    expect(run.stdout).toContain(
      `src/a.ts:${String(target.start.line)} Survived (excused) ${target.mutator} -> ${target.replacement}`,
    );
    expect(run.stdout).toContain("| shard | score | killed | survived | excused |");
  });
});
