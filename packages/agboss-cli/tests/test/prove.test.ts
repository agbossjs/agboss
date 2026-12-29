/** #1625 AC5 — the proofs of a workflow with no test: what they find, what they refuse, and the process they run in. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { failuresOf, refusalOf } from "../../src/test/proof-failures.js";
import { linesOf, NOTHING_PROVED, prove, type ProofRequest } from "../../src/test/prove.js";
import { SealedError } from "../../src/test/sealed-error.js";
import { childEntryOf, runProofs } from "../../src/test/run-proofs.js";
import { fixture } from "../cli/agboss.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

const file = "pay.application.ts";
const pay = { name: "pay-workflow", className: "PayWorkflow", file };
const broken = { name: "break-workflow", className: "BreakWorkflow", file };
const look = { name: "look-workflow", className: "LookWorkflow", file };
const request: ProofRequest = {
  application: fixture(`cli/prove/${file}`),
  targets: [pay],
  fuzz: false,
  chaos: false,
};
/** In this process: vitest has compiled the fixture. */
const proveHere = (asked: Partial<ProofRequest>) =>
  prove({ ...request, ...asked }, { typescript: false });

afterAll(() => {
  removeRoots();
});

describe("AC5: the proofs of a workflow with no test", () => {
  it("AC5: only the proof asked for is made, on the seed given", async () => {
    const fuzzed = await proveHere({ fuzz: true, seed: 42 });
    const recovered = await proveHere({ chaos: true, seed: 42 });

    expect(fuzzed).toMatchObject({
      fuzz: [{ workflow: "pay-workflow", seed: 42, edges: 2, coveredEdges: 2, violations: [] }],
      chaos: [],
      failures: [],
    });
    expect(recovered).toEqual({
      fuzz: [],
      chaos: [
        {
          workflow: "pay-workflow",
          start: "pay-workflow-start",
          seed: 42,
          workflows: ["pay-workflow"],
          seams: 1,
          scenarios: 1,
          violations: [],
        },
      ],
      failures: [],
    });
  });

  it("AC5: both proofs of every workflow named; one with no seam has nothing to verify, and says so", async () => {
    const { fuzz, chaos, failures } = await proveHere({
      targets: [pay, look],
      fuzz: true,
      chaos: true,
    });

    expect(fuzz.map((run) => run.workflow)).toEqual(["pay-workflow", "look-workflow"]);
    expect(chaos).toMatchObject([
      { workflow: "pay-workflow", seams: 1, violations: [] },
      { workflow: "look-workflow", seams: 0, violations: [], nothingToVerify: true },
    ]);
    expect(chaos[0]).not.toHaveProperty("nothingToVerify");
    const lines = linesOf({ fuzz, chaos, failures });
    expect(lines).toContain(
      "chaos look-workflow from look-workflow-start: nothing to verify, this start reached no Idempotency seam (seed 10924117)",
    );
    expect(failures).toEqual([]);
  });

  it("AC5: a run that ends in the project's own error is a failure named after the workflow and the flag; the next one still runs", async () => {
    const { chaos, failures } = await proveHere({ targets: [broken, look], chaos: true });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ file, test: "break-workflow --chaos" });
    expect(failures[0]?.message).toContain("no payment client");
    expect(chaos.map((run) => run.workflow)).toEqual(["look-workflow"]);
  });

  it("AC5: a workflow the application does not run is a usage error, not a pass", async () => {
    const spare = { name: "spare-workflow", className: "SpareWorkflow", file };

    await expect(proveHere({ targets: [spare], fuzz: true })).rejects.toMatchObject({
      kind: "usage",
      code: "test.target-not-found",
      message: "spare-workflow is in the source but the application does not run it",
      advice: { hint: "agboss describe --json lists what the application has" },
    });
  });

  it("AC5: every workflow of the application, when none is named", async () => {
    const { fuzz } = await proveHere({ targets: "every", fuzz: true });

    expect(fuzz.map((run) => run.workflow)).toEqual([
      "pay-workflow",
      "look-workflow",
      "break-workflow",
    ]);
  });

  it("AC5: a proof a suite made already is not made again: by workflow and by flag", async () => {
    const proved = { fuzz: ["pay-workflow", "break-workflow"], chaos: ["look-workflow"] };

    const every = await proveHere({ targets: "every", fuzz: true, proved });
    const named = await proveHere({ targets: [pay, look], fuzz: true, chaos: true, proved });

    expect(every.fuzz.map((run) => run.workflow)).toEqual(["look-workflow"]);
    expect(named.fuzz.map((run) => run.workflow)).toEqual(["look-workflow"]);
    expect(named.chaos.map((run) => run.workflow)).toEqual(["pay-workflow"]);
  });

  it("AC5: a refusal of Node's own is told as the seal's, never with the flags of node", () => {
    const denied = (code: string, more: object = {}) =>
      Object.assign(new Error("Use --allow-fs-write to manage permissions."), { code, ...more });
    const write = denied("ERR_ACCESS_DENIED", { permission: "FileSystemWrite", resource: "/x/a" });
    const ended = (error: unknown, ...attempts: SealedError[]) =>
      failuresOf(pay, "chaos", attempts, { error }).map((one) => [one.code, one.message]);
    const told = (attempt: string) => ["proof.sealed", new SealedError(attempt).message];

    expect(ended(write)).toEqual([told("write /x/a")]);
    expect(
      ended(new Error("the step failed", { cause: write }), new SealedError("write /x/a")),
    ).toEqual([told("write /x/a")]);
    expect(ended(denied("ERR_DLOPEN_DISABLED"))).toEqual([told("load a native addon")]);
    expect(ended(denied("ERR_ACCESS_DENIED", { permission: "WASI", resource: "" }))).toEqual([
      told("use what needs a permission (WASI)"),
    ]);
    // an error of the project's own stays, after what was refused before it
    expect(ended(new Error("no receipt"), new SealedError("write /x/a"))).toEqual([
      told("write /x/a"),
      [undefined, "no receipt"],
    ]);
    expect(refusalOf(new Error("app.ts does not load", { cause: write }), [])).toMatchObject({
      kind: "gate",
      code: "proof.sealed",
      message: new SealedError("write /x/a").message,
    });
  });

  it("AC5: a blocked request is not told to allow a host in a testWith that is not there", () => {
    const blocked = Object.assign(new Error("fetch to api.pay — allow it with testWith"), {
      code: "test.live-call-blocked",
    });

    expect(failuresOf(pay, "chaos", [], { error: blocked })[0]?.message).toBe(
      "fetch to api.pay — allow it with testWith — a proof with no test has no testWith to allow it in: write a test of the workflow",
    );
  });

  it("AC5: what the code tried to reach is a failure of the run that did, each once, though the run held", async () => {
    const attempts = ["connect to db:5432", "connect to db:5432", "look up db"].map(
      (attempt) => new SealedError(attempt),
    );
    const { chaos, failures } = await prove(
      { ...request, targets: [pay, look], chaos: true },
      { typescript: false, attempts },
    );

    expect(chaos[0]?.violations).toEqual([]);
    expect(failures).toEqual(
      ["connect to db:5432", "look up db"].map((attempt) => ({
        file,
        test: "pay-workflow --chaos",
        code: "proof.sealed",
        message: `${attempt}: refused, a proof with no test reaches nothing outside its own process`,
      })),
    );
  });

  it("AC5: an application that reaches out while it loads is refused by the attempt's name, before the error it led to", () => {
    const failed = new CliError("language", "application.load", "no pool", { hint: "x" });
    const attempts = [new SealedError("connect to db:5432"), new SealedError("connect to db:5432")];
    const sealed =
      "connect to db:5432: refused, a proof with no test reaches nothing outside its own process";

    expect(refusalOf(failed, attempts)).toMatchObject({
      kind: "gate",
      code: "proof.sealed",
      message: `${sealed}; no pool`,
    });
    expect(
      refusalOf(new CliError("internal", "internal", sealed), [
        new SealedError("connect to db:5432"),
      ]).message,
    ).toBe(sealed);
    expect(refusalOf(failed, [])).toEqual({
      kind: "language",
      code: "application.load",
      message: "no pool",
      advice: { hint: "x" },
    });
  });

  it("AC5: a person reads a line per run and per failure", () => {
    const run = { workflow: "pay-workflow", workflows: ["pay-workflow"], seed: 4, violations: [] };
    const violations = [
      { code: "chaos.primary-hung", detail: "x" },
      { code: "chaos.ghost-write", detail: "y" },
    ];

    expect(linesOf(NOTHING_PROVED)).toEqual([]);
    expect(
      linesOf({
        fuzz: [{ ...run, pathsRun: 3, edges: 7, coveredEdges: 6 }],
        chaos: [{ ...run, start: "pay-workflow-start", violations }],
        failures: [{ file, test: "pay-workflow --fuzz", message: "broken" }],
      }),
    ).toEqual([
      "pay-workflow --fuzz: broken",
      "fuzz pay-workflow: held (seed 4, 3 paths, 6 of 7 edges)",
      "chaos pay-workflow from pay-workflow-start: chaos.primary-hung, chaos.ghost-write (seed 4)",
    ]);
  });
});

describe("AC5: the process the proofs run in", () => {
  // Guard against rethrowStop mutating its guard and sending SIGTERM (pid, undefined) to this worker.
  beforeEach(() => {
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === process.pid) throw new Error(`unexpected self-kill (${String(signal)})`);
      return realKill(pid, signal);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Runs a child of the given source in place of the real entry. */
  async function runEntry(source: string, timeoutMs?: number) {
    const root = freshRoot("prove-entry");
    writeFiles(root, { "entry.mjs": source });
    let printed = "";
    const env = { PATH: process.env.PATH, TZ: "Etc/UTC", PROVE_SECRET: "no" };
    const forward = (text: string): void => {
      printed += text;
    };
    const proved = await runProofs(
      { ...request, seed: 7 },
      { cwd: root, env, timeoutMs, forward },
      [join(root, "entry.mjs")],
    );
    return { proved, printed, root };
  }
  const answers = (answer: string): string =>
    `import { writeFileSync } from "node:fs";\nconst [request, file] = process.argv.slice(2);\nwriteFileSync(file, JSON.stringify(${answer}));\n`;

  it("AC5: it gets the request, the folder and the environment; its answer comes back and what it prints is forwarded", async () => {
    const { proved, printed, root } = await runEntry(
      `console.log("out"); console.error("err");\n${answers(
        "{ proved: { fuzz: [], chaos: [], failures: [{ file: process.cwd(), test: request, message: `${process.env.TZ} ${process.env.PROVE_SECRET}` }] } }",
      )}`,
    );

    expect(proved?.failures).toEqual([
      { file: root, test: JSON.stringify({ ...request, seed: 7 }), message: "Etc/UTC undefined" },
    ]);
    expect(printed).toContain("out");
    expect(printed).toContain("err");
  });

  it("AC5: a refusal is the same CliError here", async () => {
    await expect(
      runEntry(
        answers(
          '{ refused: { kind: "language", code: "application.load", message: "no class", advice: { hint: "export one" } } }',
        ),
      ),
    ).rejects.toMatchObject({
      name: "CliError",
      kind: "language",
      code: "application.load",
      message: "no class",
      advice: { hint: "export one" },
    });
  });

  it("AC5: a process that ends with no answer is tests.failed, never a pass", async () => {
    await expect(runEntry("process.exit(3);")).rejects.toMatchObject({
      kind: "gate",
      code: "tests.failed",
      message: "the proofs' process exited 3 and gave no answer",
      advice: { hint: "its output is on stderr" },
    });
  });

  it("AC5: one ended by a signal is told with the signal's name", async () => {
    await expect(runEntry('process.kill(process.pid, "SIGKILL");')).rejects.toMatchObject({
      message: "the proofs' process was ended by SIGKILL and gave no answer",
    });
  });

  it("AC5: one that never yields is killed at the time limit, and its folder is gone", async () => {
    const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("agboss-prove-"));
    const { proved } = await runEntry("for (;;);", 300);

    expect(proved).toBeUndefined();
    expect(left()).toEqual([]);
  });

  it("AC5: the entry is the compiled one, and the source one under tsx when there is none", () => {
    expect(childEntryOf(() => true)).toEqual([expect.stringMatching(/\/test\/prove-child\.js$/u)]);
    const [flag, loader, entry, ...rest] = childEntryOf(() => false);
    expect(flag).toBe("--import");
    expect(loader).toMatch(/^file:.*\/tsx\//u);
    expect(entry).toMatch(/\/src\/test\/prove-child\.ts$/u);
    expect(existsSync(entry ?? "")).toBe(true);
    expect(rest).toEqual([]);
  });
});
