/**
 * #1625 AC5 — `agboss test`: one JSON envelope (schema 1) on stdout whatever the runner prints, component and
 * workflow names resolved to the tests that cover them, the cassette mode and target reaching the tests as the
 * #1622 variables, exit 0 on pass and 7 (`tests.failed` / `test.missing`) on failure, 2 for an unknown target.
 */
import { afterAll, describe, expect, it } from "vitest";
import { agboss } from "../cli/agboss.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const PASSING =
  'import { expect, it } from "vitest";\nit("adds", () => {\n  expect(1 + 1).toBe(2);\n});\n';
const FAILING =
  'import { expect, it } from "vitest";\nit("breaks", () => {\n  expect(1).toBe(2);\n});\n';
const SEES_ENV = (mode: string, targets: string): string =>
  `import { expect, it } from "vitest";\nit("env", () => {\n  expect([process.env.AGBOSS_VCR_MODE, process.env.AGBOSS_VCR_TARGETS]).toEqual([${mode}, ${targets}]);\n});\n`;

describe("AC5: agboss test runs the project's vitest as one envelope", () => {
  it("AC5: all pass → exit 0 and a single JSON envelope on stdout, the runner's output on stderr only", async () => {
    const root = freshRoot("test-pass");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/a.test.ts": PASSING,
    });

    const run = await agboss(["test", "--json"], root);

    expect(run.code).toBe(0);
    const envelope = JSON.parse(run.stdout) as {
      schema: number;
      ok: boolean;
      result: { totals: unknown; files: unknown[] };
    };
    expect(envelope).toMatchObject({
      schema: 1,
      ok: true,
      result: { totals: { passed: 1, failed: 0, skipped: 0 } },
    });
    expect(envelope.result.files).toHaveLength(1);
    expect((envelope.result.files as { file: string }[])[0]?.file).toBe("tests/a.test.ts");
  }, 120_000);

  it("AC5: a failing test → exit 7, tests.failed with the file, the test and the message", async () => {
    const root = freshRoot("test-fail");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/a.test.ts": PASSING,
      "tests/b.test.ts": FAILING,
    });

    const run = await agboss(["test", "--json"], root);

    expect(run.code).toBe(7);
    const envelope = JSON.parse(run.stdout) as {
      ok: boolean;
      error: {
        code: string;
        exitCode: number;
        details: { failures: { file: string; test: string; message: string }[] };
      };
    };
    expect(envelope).toMatchObject({ ok: false, error: { code: "tests.failed", exitCode: 7 } });
    expect(envelope.error.details.failures[0]).toMatchObject({
      file: "tests/b.test.ts",
      test: "breaks",
    });
    expect(envelope.error.details.failures[0]?.message).toContain("expected 1 to be 2");
  }, 120_000);

  it("AC5: a file target runs only that file; --vcr and --vcr-node reach the tests as AGBOSS_VCR_MODE and AGBOSS_VCR_TARGETS", async () => {
    const root = freshRoot("test-env");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/off.test.ts": SEES_ENV("undefined", "undefined"),
      "tests/on.test.ts": SEES_ENV('"record-stale"', '"refund-agent"'),
      "tests/broken.test.ts": FAILING,
    });

    const off = await agboss(["test", "tests/off.test.ts", "--json"], root);
    const on = await agboss(
      ["test", "tests/on.test.ts", "--vcr", "record-stale", "--vcr-node", "refund-agent", "--json"],
      root,
    );
    const bad = await agboss(["test", "--vcr", "update", "--json"], root);

    expect([off.code, on.code]).toEqual([0, 0]);
    expect((JSON.parse(on.stdout) as { result: { vcr: string } }).result.vcr).toBe("record-stale");
    expect(bad.code).toBe(2);
  }, 180_000);

  it("AC5: --vcr replay runs with no AGBOSS_VCR_TARGETS, whatever the environment says", async () => {
    const root = freshRoot("test-replay");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/replay.test.ts": SEES_ENV('"replay"', "undefined"),
    });

    const run = await agboss(["test", "--vcr", "replay", "--json"], root, {
      AGBOSS_VCR_TARGETS: "refund-agent",
    });

    expect(run.code, run.stdout).toBe(0);
  }, 120_000);

  it("AC5: a run that does not end within --timeout is tests.failed", async () => {
    const root = freshRoot("test-timeout");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/slow.test.ts":
        'import { it } from "vitest";\nit("waits", async () => {\n  await new Promise((resolve) => setTimeout(resolve, 20000));\n}, 30000);\n',
    });

    const run = await agboss(["test", "--timeout", "1500", "--json"], root);

    expect(run.code).toBe(7);
    expect(JSON.parse(run.stdout)).toMatchObject({ error: { code: "tests.failed" } });
  }, 120_000);
});

const WRITES_SUMMARY = (kind: string, summary: string): string =>
  `import { appendFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nit("summary", () => {\n  appendFileSync(process.env.AGBOSS_TEST_SUMMARY_FILE ?? "", JSON.stringify({ kind: "${kind}", summary: ${summary} }) + "\\n");\n  expect([process.env.AGBOSS_FUZZ, process.env.AGBOSS_FUZZ_SEED, process.env.AGBOSS_CHAOS]).toEqual(SEEN);\n});\n`;

describe("AC5: --fuzz, --chaos and --seed", () => {
  it("AC5: --fuzz --seed reach the tests as AGBOSS_FUZZ and AGBOSS_FUZZ_SEED and the suite's summary is result.fuzz", async () => {
    const root = freshRoot("test-fuzz");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/fuzz.test.ts": WRITES_SUMMARY(
        "fuzz",
        "{ seed: 42, pathsRun: 3, violations: [] }",
      ).replace("SEEN", '["1", "42", undefined]'),
    });

    const run = await agboss(["test", "--fuzz", "--seed", "42", "--json"], root);

    expect(run.code, run.stdout).toBe(0);
    expect(JSON.parse(run.stdout).result).toMatchObject({
      fuzz: { seed: 42, runs: [{ seed: 42, pathsRun: 3, violations: [] }] },
    });
    expect(JSON.parse(run.stdout).result.chaos).toBeUndefined();
  }, 120_000);

  it("AC5: --chaos reaches the tests as AGBOSS_CHAOS and its summary is result.chaos; without the flags nothing is set", async () => {
    const root = freshRoot("test-chaos");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/chaos.test.ts": WRITES_SUMMARY(
        "chaos",
        "{ seams: 2, scenarios: 3, violations: [] }",
      ).replace("SEEN", '[undefined, undefined, "1"]'),
    });

    const run = await agboss(["test", "--chaos", "--json"], root);

    expect(run.code, run.stdout).toBe(0);
    expect(JSON.parse(run.stdout).result).toMatchObject({
      chaos: { runs: [{ seams: 2, scenarios: 3, violations: [] }] },
    });
    expect(JSON.parse(run.stdout).result.fuzz).toBeUndefined();
  }, 120_000);

  it("AC5: a violation in a summary is exit 7 even when the suite's own test passed, and the summary is in the error's details", async () => {
    const root = freshRoot("test-violation");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/fuzz.test.ts": WRITES_SUMMARY(
        "fuzz",
        '{ seed: 5, violations: [{ code: "fuzz.uncovered-edges", seed: 5 }] }',
      ).replace("SEEN", '["1", "5", undefined]'),
    });

    const run = await agboss(["test", "--fuzz", "--seed", "5", "--json"], root);

    expect(run.code).toBe(7);
    const envelope = JSON.parse(run.stdout) as {
      error: { code: string; message: string; details: { fuzz: unknown[] } };
    };
    expect(envelope.error).toMatchObject({
      code: "tests.failed",
      message: "1 fuzz or chaos violations",
    });
    expect(envelope.error.details.fuzz).toHaveLength(1);
  }, 120_000);

  it("AC5: a seed that is no whole number from 0 is exit 2 and nothing runs", async () => {
    const root = freshRoot("test-seed");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/a.test.ts": PASSING,
    });

    const codes = await Promise.all(
      ["-1", "1.5", "abc", " "].map(
        async (seed) => (await agboss(["test", "--seed", seed, "--json"], root)).code,
      ),
    );

    expect(codes).toEqual([2, 2, 2, 2]);
  }, 120_000);
});
