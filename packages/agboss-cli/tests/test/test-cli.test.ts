/**
 * #1625 AC5 — `agboss test`: one JSON envelope (schema 1) on stdout whatever the runner prints, component and
 * workflow names resolved to the tests that cover them, the cassette mode and target reaching the tests as the
 * #1622 variables, exit 0 on pass and 7 (`tests.failed` / `test.missing`) on failure, 2 for an unknown target.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agboss, agbossProcess, fixture, type AgbossCall } from "../cli/agboss.js";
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

    const run = await agboss(
      ["test", "tests/fuzz.test.ts", "--fuzz", "--seed", "42", "--json"],
      root,
    );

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

    const run = await agboss(["test", "tests/chaos.test.ts", "--chaos", "--json"], root);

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

    const run = await agboss(
      ["test", "tests/fuzz.test.ts", "--fuzz", "--seed", "5", "--json"],
      root,
    );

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

  it("AC5: a file target whose tests make no proof is exit 7: exit 0 under a flag means verified", async () => {
    const root = freshRoot("test-unproven");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/a.test.ts": PASSING,
    });

    const run = await agboss(["test", "tests/a.test.ts", "--fuzz", "--chaos", "--json"], root);

    expect(run.code).toBe(7);
    expect(JSON.parse(run.stdout)).toMatchObject({
      result: { totals: { passed: 1, failed: 0 } },
      error: {
        code: "test.unproven",
        message: expect.stringContaining("--fuzz and --chaos:") as string,
      },
    });
  }, 120_000);
});

describe("AC5: --fuzz and --chaos when the tests that ran make no proof", () => {
  /** The proof fixture's project with an ordinary test of one of its workflows. */
  function tested(test: string): string {
    const root = freshRoot("test-covered");
    const files = ["package.json", "tsconfig.json", "pay.application.ts"];
    writeFiles(root, {
      ...Object.fromEntries(
        files.map((file) => [file, readFileSync(join(fixture("cli/prove"), file), "utf8")]),
      ),
      "tests/pay.test.ts": `import { expect, it } from "vitest";\nimport { PayWorkflow } from "../pay.application.js";\nit("covers", () => {\n  ${test}\n});\n`,
    });
    return root;
  }
  const COVERS = "expect(PayWorkflow).toBeDefined();";
  interface Told {
    readonly result: {
      readonly totals: { readonly passed: number; readonly failed: number };
      readonly fuzz: { readonly runs: readonly { readonly workflow: string }[] };
    };
    readonly error?: { readonly code: string };
  }
  const toldBy = ({ stdout }: AgbossCall): Told => JSON.parse(stdout) as Told;

  it("AC5: the named workflow is proved itself, beside its test", async () => {
    const run = await agboss(["test", "pay-workflow", "--fuzz", "--json"], tested(COVERS));

    expect(run.code, run.stderr).toBe(0);
    const { result } = toldBy(run);
    expect(result.totals).toMatchObject({ passed: 1, failed: 0 });
    expect(result.fuzz.runs).toMatchObject([{ workflow: "pay-workflow", violations: [] }]);
  }, 120_000);

  it("AC5: with no target every workflow the application runs is proved", async () => {
    const run = await agboss(["test", "--fuzz", "--json"], tested(COVERS));

    expect(run.code, run.stderr).toBe(0);
    expect(toldBy(run).result.fuzz.runs.map((one) => one.workflow)).toEqual([
      "pay-workflow",
      "look-workflow",
      "break-workflow",
    ]);
  }, 120_000);

  /** A test of `covered` that tells of proofs of the workflows `proved` names, as a suite of the toolkit does. */
  const PROVES = (kind: string, ...proved: readonly string[]): string =>
    `require("node:fs").appendFileSync(process.env.AGBOSS_TEST_SUMMARY_FILE, '${JSON.stringify({ kind, summary: { workflow: "by the suite", workflows: proved, violations: [] } })}\\n'); ${COVERS}`;
  const provedBy = (run: AgbossCall): readonly string[] =>
    toldBy(run).result.fuzz.runs.map((one) => one.workflow);

  it("AC5: a suite answers for the workflows it fuzzed alone: the others are proved beside it", async () => {
    const run = await agboss(["test", "--fuzz", "--json"], tested(PROVES("fuzz", "pay-workflow")));

    expect(run.code, run.stderr).toBe(0);
    expect(provedBy(run)).toEqual(["by the suite", "look-workflow", "break-workflow"]);
  }, 120_000);

  it("AC5: a suite that proved every workflow leaves none to prove", async () => {
    const run = await agboss(
      ["test", "--fuzz", "--json"],
      tested(PROVES("fuzz", "pay-workflow", "look-workflow", "break-workflow")),
    );

    expect(run.code, run.stderr).toBe(0);
    expect(provedBy(run)).toEqual(["by the suite"]);
  }, 120_000);

  it("AC5: a named workflow whose test fuzzed another one is proved itself", async () => {
    const run = await agboss(
      ["test", "pay-workflow", "--fuzz", "--json"],
      tested(PROVES("fuzz", "look-workflow")),
    );

    expect(run.code, run.stderr).toBe(0);
    expect(provedBy(run)).toEqual(["by the suite", "pay-workflow"]);
  }, 120_000);

  it("AC5: --fuzz with no target needs the application, to know its workflows: exit 3 before a test runs", async () => {
    const root = freshRoot("test-no-application");
    writeFiles(root, {
      "package.json": '{"name":"p","type":"module"}',
      "tests/a.test.ts": PASSING,
    });

    const run = await agboss(["test", "--fuzz", "--json"], root);

    expect(run.code).toBe(3);
    expect(run.stderr).not.toContain("a.test.ts");
  }, 120_000);

  describe("AC5: --profile", () => {
    /** `tested` with two profiles: `tight` lets the paying workflow take no step, which it needs; `calm` lets it take five. */
    function limited(test: string): string {
      const root = tested(test);
      const stepsOf = (maxSteps: number): string =>
        `workflows:\n  pay-workflow:\n    executionLimits:\n      maxSteps: ${String(maxSteps)}\n`;
      writeFiles(root, {
        "config/tight.config.yaml": stepsOf(0),
        "config/calm.config.yaml": stepsOf(5),
      });
      return root;
    }
    const PROOFS = ["pay-workflow", "--fuzz", "--chaos", "--json"];
    const resultOf = ({ stdout }: AgbossCall) =>
      (JSON.parse(stdout) as { readonly result: { readonly profile?: string } }).result;

    // one or two CLI runs a test: three in a row did not fit the timeout on a slow runner
    it("AC5: both proofs run on the profile named, else on test, and the result says which", async () => {
      const root = limited(COVERS);

      const usual = await agboss(["test", ...PROOFS], root);
      const calm = await agboss(["test", ...PROOFS, "--profile", "calm"], root);

      expect([usual.code, calm.code], usual.stderr + calm.stderr).toEqual([0, 0]);
      expect([resultOf(usual).profile, resultOf(calm).profile]).toEqual(["test", "calm"]);
    }, 120_000);

    it("AC5: a profile that breaks a limit fails both proofs", async () => {
      const root = limited(COVERS);

      const tight = await agboss(["test", ...PROOFS, "--profile", "tight"], root);

      expect(tight.code, tight.stderr).toBe(3);
      expect(tight.stderr).toContain("[limits.max-steps-too-low] pay-workflow");
    }, 120_000);

    const namingProfiles = () => {
      const root = limited(COVERS);
      const testOn = (options: string): string =>
        `import { expect } from "vitest";\nimport { testWith } from "@agboss/core/testing";\nimport { PayApplication } from "../pay.application.js";\ntestWith(PayApplication${options})("assembles", async ({ app }) => {\n  await app.ready();\n  expect(app.settings).toBeDefined();\n});\n`;
      writeFiles(root, {
        "tests/usual.test.ts": testOn(""),
        "tests/own.test.ts": testOn(', { profile: "calm" }'),
      });
      const run = (...args: readonly string[]) => agboss(["test", ...args, "--json"], root);
      return { run };
    };

    it("AC5: a test that names no profile runs on the one named here", async () => {
      const { run } = namingProfiles();

      const usual = await run("tests/usual.test.ts");
      const tight = await run("tests/usual.test.ts", "--profile", "tight");

      expect([usual.code, tight.code], usual.stdout).toEqual([0, 7]);
      expect(tight.stdout).toContain("[limits.max-steps-too-low] pay-workflow");
      expect(resultOf(usual).profile).toBeUndefined();
    }, 120_000);

    it("AC5: a test that names its own profile does not run on the one named here", async () => {
      const { run } = namingProfiles();

      const own = await run("tests/own.test.ts", "--profile", "tight");

      expect(own.code, own.stdout).toBe(0);
      expect(resultOf(own).profile).toBe("tight");
    }, 120_000);

    it("AC5: a suite may choose its own profile, so its proof does not answer for the one named", async () => {
      const root = limited(PROVES("fuzz", "pay-workflow", "look-workflow", "break-workflow"));

      const named = await agboss(
        ["test", "pay-workflow", "--fuzz", "--profile", "calm", "--json"],
        root,
      );
      const file = await agboss(
        ["test", "tests/pay.test.ts", "--fuzz", "--profile", "calm", "--json"],
        root,
      );

      expect(named.code, named.stderr).toBe(0);
      expect(provedBy(named)).toEqual(["by the suite", "pay-workflow"]);
      expect(toldBy(file).error?.code).toBe("test.unproven");
    }, 120_000);

    it("AC5: an unknown profile is the error of every other command", async () => {
      const root = limited(COVERS);

      const unknown = await agboss(["test", ...PROOFS, "--profile", "ghost"], root);
      const inspected = await agboss(
        ["inspect", "pay-workflow", "--profile", "ghost", "--json"],
        root,
      );

      expect(toldBy(unknown).error).toMatchObject({ code: "profile.invalid", exitCode: 3 });
      expect(toldBy(inspected).error).toMatchObject({ code: "profile.invalid", exitCode: 3 });
    }, 120_000);
  });

  it("AC5: a proof that holds does not hide a failing test", async () => {
    const run = await agboss(
      ["test", "pay-workflow", "--fuzz", "--json"],
      tested("expect(PayWorkflow).toBeUndefined();"),
    );

    expect(run.code).toBe(7);
    const { result, error } = toldBy(run);
    expect(result.totals.failed).toBe(1);
    expect(result.fuzz.runs).toHaveLength(1);
    expect(error?.code).toBe("tests.failed");
  }, 120_000);
});

describe("AC5: --fuzz and --chaos on a workflow no test covers", () => {
  const root = fixture("cli/prove");
  const test = (...argv: string[]): Promise<AgbossCall> =>
    agboss(["test", ...argv, "--json"], root);
  const envelopeOf = ({ stdout }: AgbossCall) =>
    JSON.parse(stdout) as {
      readonly result: Readonly<Record<string, unknown>>;
      readonly warnings: readonly string[];
      readonly error?: { readonly code: string; readonly message: string };
    };

  it("AC5: the command proves the workflow itself: exit 0, both summaries, stdout one JSON object", async () => {
    const run = await agbossProcess(
      ["test", "pay-workflow", "--fuzz", "--chaos", "--seed", "42", "--json"],
      root,
    );

    expect(run.code, run.stderr).toBe(0);
    const { result, warnings } = envelopeOf(run);
    expect(result).toMatchObject({
      files: [],
      totals: { passed: 0, failed: 0, skipped: 0 },
      targets: ["pay-workflow"],
      fuzz: { seed: 42, runs: [{ workflow: "pay-workflow", seed: 42, violations: [] }] },
      chaos: { runs: [{ workflow: "pay-workflow", seams: 1, violations: [] }] },
    });
    expect(warnings).toEqual([expect.stringContaining("unmocked")]);
    expect(run.stderr).toContain("printed by the action");
  }, 120_000);

  it("AC5: the project's own error is a failed test, exit 7", async () => {
    const broken = await test("break-workflow", "--chaos");

    expect(broken.code, broken.stderr).toBe(7);
    expect(envelopeOf(broken)).toMatchObject({
      result: { totals: { failed: 1 }, failures: [{ test: "break-workflow --chaos" }] },
      error: { code: "tests.failed", message: "1 tests failed" },
    });
  }, 120_000);

  it("AC5: a workflow with no Idempotency seam has nothing to verify: exit 0, and neither the result nor the output calls it held", async () => {
    const look = await test("look-workflow", "--chaos");

    expect(look.code, look.stderr).toBe(0);
    const { result, warnings, error } = envelopeOf(look);
    expect(error).toBeUndefined();
    expect(result.chaos).toMatchObject({
      runs: [{ workflow: "look-workflow", seams: 0, violations: [], nothingToVerify: true }],
    });
    expect(warnings).toContainEqual(
      expect.stringMatching(/--chaos verified nothing of look-workflow: .*Idempotency/u),
    );
    expect(look.stderr).not.toContain("held");
  }, 120_000);

  it("AC5: an application that does not run the workflow is exit 2; proofs past --timeout are tests.failed", async () => {
    const spare = await test("spare-workflow", "--fuzz");
    const slow = await test("pay-workflow", "--fuzz", "--timeout", "1");

    expect([spare.code, slow.code], spare.stderr).toEqual([2, 7]);
    expect(envelopeOf(spare).error?.code).toBe("test.target-not-found");
    expect(envelopeOf(slow).error).toMatchObject({
      code: "tests.failed",
      message: "the tests did not end within 1 ms",
    });
  }, 120_000);

  it("AC5: test.missing stays for a workflow without the flags and for an action with them", async () => {
    const bare = await test("pay-workflow");
    const action = await test("pay-order-action", "--fuzz", "--chaos");

    expect([bare.code, action.code]).toEqual([7, 7]);
    expect([envelopeOf(bare).error?.code, envelopeOf(action).error?.code]).toEqual([
      "test.missing",
      "test.missing",
    ]);
  });
});
