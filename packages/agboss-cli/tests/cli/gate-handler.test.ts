/**
 * #1464, #1467: `agboss gate check|run <trigger>` — which project and tree it reads, which trigger it takes, what it
 * says of the checks and what it returns; the gate's own stages are given, so the handler is read on its own.
 */
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { gateFailure } from "../../src/cli/gate-check.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const stages = {
  gateCheck: vi.fn(),
  gateCheckAsData: vi.fn(),
  gateRun: vi.fn(),
  gateRunAsData: vi.fn(),
  readGatesPolicy: vi.fn(),
  prCheckoutOf: vi.fn(),
  packageDirOf: vi.fn(),
};
vi.mock("../../src/cli/gate-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/gate-check.js")>()),
  gateCheck: (...args: unknown[]) => stages.gateCheck(...args) as unknown,
}));
vi.mock("../../src/cli/gate-check-data.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/gate-check-data.js")>()),
  gateCheckAsData: (...args: unknown[]) => stages.gateCheckAsData(...args) as unknown,
}));
vi.mock("../../src/cli/gate-run.js", () => ({
  gateRun: (...args: unknown[]) => stages.gateRun(...args) as unknown,
}));
vi.mock("../../src/cli/gate-run-data.js", () => ({
  gateRunAsData: (...args: unknown[]) => stages.gateRunAsData(...args) as unknown,
}));
vi.mock("../../src/cli/gates-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/gates-policy.js")>()),
  readGatesPolicy: (...args: unknown[]) => stages.readGatesPolicy(...args) as unknown,
}));
vi.mock("../../src/cli/pr-checkout.js", () => ({
  prCheckoutOf: (...args: unknown[]) => stages.prCheckoutOf(...args) as unknown,
}));
vi.mock("../../src/cli/project-env.js", () => ({
  packageDirOf: (...args: unknown[]) => stages.packageDirOf(...args) as unknown,
}));

const { handle } = await import("../../src/gate.js");

const said: string[] = [];
const contextOf = (positionals: string[], values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "gate",
    values,
    positionals,
    io: { cwd: "/work/project/sub", env: {} },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });

const refusal = async (run: () => unknown): Promise<CliError> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

const POLICY = { gates: { "pull-request": {}, protected: {} } };

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(stages)) mock.mockReset();
  stages.packageDirOf.mockReturnValue("/work/project");
  stages.readGatesPolicy.mockReturnValue(POLICY);
});

describe("agboss gate: the trigger", () => {
  it("is asked for, naming the verb", async () => {
    const check = await refusal(() => handle(contextOf(["check"])));
    const bare = await refusal(() => handle(contextOf([])));

    expect([check.kind, check.code]).toEqual(["usage", "usage.missing-argument"]);
    expect(check.message).toBe("expected agboss gate check <trigger> — see agboss help gate check");
    expect(bare.message).toBe("expected agboss gate  <trigger> — see agboss help gate ");
  });

  it("is one of the five, and a near miss is told what was meant", async () => {
    const error = await refusal(() => handle(contextOf(["check", "pull-requst"])));
    const far = await refusal(() => handle(contextOf(["run", "nightly"])));

    expect([error.kind, error.code]).toEqual(["usage", "gate.unknown-trigger"]);
    expect(error.message).toBe(
      'unknown trigger "pull-requst" — expected pull-request | protected | release | schedule | model-switch. Did you mean "pull-request"? — see agboss help gate check',
    );
    expect(far.message).toBe(
      'unknown trigger "nightly" — expected pull-request | protected | release | schedule | model-switch. — see agboss help gate run',
    );
  });

  it("is declared in gates.yaml where the project has a policy that declares gates", async () => {
    const error = await refusal(() => handle(contextOf(["check", "release"])));

    expect([error.kind, error.code]).toEqual(["usage", "gate.trigger-not-declared"]);
    expect(error.message).toBe(
      "gates.yaml declares no gate for release — see agboss help gate check",
    );
  });

  it("is any of the four where the policy declares no gates, or the project has no policy", async () => {
    stages.gateCheck.mockResolvedValue({
      kind: "checked",
      checks: [],
      deferred: [],
      deferredItems: [],
      problems: [],
    });
    stages.readGatesPolicy.mockReturnValue({});
    await handle(contextOf(["check", "release"]));
    stages.readGatesPolicy.mockReturnValue(undefined);
    await handle(contextOf(["check", "schedule"]));

    expect(stages.gateCheck.mock.calls.map((call) => call[1] as unknown)).toEqual([
      "release",
      "schedule",
    ]);
  });
});

describe("agboss gate: the project it reads", () => {
  beforeEach(() => {
    stages.gateCheck.mockResolvedValue({
      kind: "checked",
      checks: [],
      deferred: [],
      deferredItems: [],
      problems: [],
    });
  });

  it("is the folder of the nearest package.json, else the working directory", async () => {
    await handle(contextOf(["check", "pull-request"]));
    stages.packageDirOf.mockReturnValue(undefined);
    await handle(contextOf(["check", "pull-request"]));

    expect(stages.packageDirOf.mock.calls).toEqual([["/work/project/sub"], ["/work/project/sub"]]);
    expect(stages.readGatesPolicy.mock.calls).toEqual([
      ["/work/project"],
      [resolve("/work/project/sub")],
    ]);
  });

  it("is the pull request's tree under --pr: the command's working directory moves there, as data", async () => {
    stages.prCheckoutOf.mockReturnValue({ dir: "/work/pr" });
    stages.packageDirOf.mockReturnValue("/work/pr");
    stages.gateCheckAsData.mockResolvedValue({
      kind: "checked",
      checks: ["a"],
      deferred: ["models"],
      deferredItems: [],
      problems: [],
    });
    const invoked = contextOf(["check", "pull-request"], { pr: "pr" });

    const outcome = await handle(invoked);

    expect(stages.prCheckoutOf).toHaveBeenCalledWith(invoked);
    expect(stages.packageDirOf).toHaveBeenCalledWith("/work/pr");
    const used = stages.gateCheckAsData.mock.calls[0]?.[0] as CommandContext;
    expect(used.io.cwd).toBe("/work/pr");
    expect(used.positionals).toEqual(["check", "pull-request"]);
    expect(stages.gateCheck).not.toHaveBeenCalled();
    expect((outcome.result as { deferred: string[] }).deferred).toEqual(["models"]);
  });
});

describe("agboss gate check", () => {
  const checked = (parts: Record<string, unknown> = {}) => ({
    kind: "checked",
    checks: ["env", "registry"],
    deferred: [],
    deferredItems: [],
    problems: [],
    ...parts,
  });

  it("says what it checked and passes, with the trigger and the policy file in the result", async () => {
    stages.gateCheck.mockResolvedValue(checked());

    const outcome = await handle(contextOf(["check", "pull-request"]));

    expect(said).toEqual(["ok: gate check pull-request — env, registry"]);
    expect(outcome).toEqual({
      result: {
        trigger: "pull-request",
        policy: "gates.yaml",
        checks: ["env", "registry"],
        problems: [],
      },
      warnings: [],
    });
    expect(stages.gateCheck).toHaveBeenCalledWith(expect.anything(), "pull-request", POLICY);
  });

  it("has a null policy in the result for a project with none", async () => {
    stages.readGatesPolicy.mockReturnValue(undefined);
    stages.gateCheck.mockResolvedValue(checked());

    const outcome = await handle(contextOf(["check", "protected"]));

    expect((outcome.result as { policy: unknown }).policy).toBeNull();
  });

  it("fails with the gate's exit on problems: each is printed, the stage that failed is named, and the warnings stay", async () => {
    const problems = [
      { file: "a.ts", code: "gate.x", message: "first" },
      { file: "b.ts", code: "gate.y", message: "second" },
    ];
    stages.gateCheck.mockResolvedValue(
      checked({ problems, deferred: ["models"], failedStage: "models" }),
    );

    const outcome = await handle(contextOf(["check", "pull-request"]));

    expect(said).toEqual(["a.ts gate.x first", "b.ts gate.y second"]);
    expect(outcome.result).toEqual({
      trigger: "pull-request",
      policy: "gates.yaml",
      checks: ["env", "registry"],
      problems,
      failedStage: "models",
    });
    expect(outcome.warnings).toEqual([
      "[gate.stage-deferred] models needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
    ]);
    expect(outcome.failure).toBeInstanceOf(CliError);
    expect([outcome.failure?.code, outcome.failure?.message]).toEqual([
      gateFailure(2, "models").code,
      gateFailure(2, "models").message,
    ]);
  });

  it("names the gate as the stage that failed when the check names none", async () => {
    stages.gateCheck.mockResolvedValue(
      checked({ problems: [{ file: "a.ts", code: "gate.x", message: "m" }] }),
    );

    const outcome = await handle(contextOf(["check", "pull-request"]));

    expect((outcome.result as { failedStage: string }).failedStage).toBe("gate");
    expect(outcome.failure?.message).toBe(gateFailure(1, "gate").message);
  });

  it("fails with the language's exit when the application did not assemble, printing each problem as one line", async () => {
    const problems = [{ file: "a.ts", code: "assembly.x", message: "cannot load" }];
    stages.gateCheck.mockResolvedValue({ kind: "unassembled", file: "src/app.ts", problems });

    const outcome = await handle(contextOf(["check", "pull-request"]));

    expect(said).toEqual(["a.ts assembly.x cannot load"]);
    expect(outcome.result).toEqual({ trigger: "pull-request", policy: "gates.yaml", problems });
    expect(outcome.failure).toBeInstanceOf(CliError);
    expect([outcome.failure?.kind, outcome.failure?.code, outcome.failure?.message]).toEqual([
      "language",
      "check.failed",
      "1 problem(s) in src/app.ts",
    ]);
  });

  it("carries what --pr deferred in the result, and as warnings: the stages and the items", async () => {
    stages.prCheckoutOf.mockReturnValue({ dir: "/work/pr" });
    const item = { itemId: "judge:j", code: "eval.item-deferred", reason: "calls a function" };
    stages.gateCheckAsData.mockResolvedValue(
      checked({ deferred: ["models", "cassettes"], deferredItems: [item] }),
    );

    const outcome = await handle(contextOf(["check", "pull-request"], { pr: "pr" }));

    expect(outcome.result).toEqual({
      trigger: "pull-request",
      policy: "gates.yaml",
      checks: ["env", "registry"],
      deferred: ["models", "cassettes"],
      deferredItems: [item],
      problems: [],
    });
    expect(outcome.warnings).toEqual([
      "[gate.stage-deferred] models needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
      "[gate.stage-deferred] cassettes needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
      "[eval.item-deferred] judge:j: calls a function: not vouched for under --pr (outside the declarative subset); the protected gate verifies it after human review",
    ]);
  });

  it("#865 AC1: forwards warnings reported by gateCheck on both clean and failing outcomes", async () => {
    const compactionWarning =
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (3600000 ms) is shorter than gates.schedule.eval.every (24h): unflagged execution payloads will be compacted before the scheduled eval can score or mine them";
    stages.gateCheck.mockResolvedValue(checked({ warnings: [compactionWarning] }));

    const ok = await handle(contextOf(["check", "pull-request"]));
    expect(ok.warnings).toEqual([compactionWarning]);

    stages.gateCheck.mockResolvedValue(
      checked({
        warnings: [compactionWarning],
        deferred: ["models"],
        problems: [{ file: "a.ts", code: "gate.x", message: "m" }],
      }),
    );
    const failed = await handle(contextOf(["check", "pull-request"]));
    expect(failed.warnings).toEqual([
      compactionWarning,
      "[gate.stage-deferred] models needs the pull request's code or the network and is not run under --pr: it runs in the pull request's own checkout, after the trust checks",
    ]);
  });
});

describe("agboss gate run", () => {
  it("refuses conflicting --summary and --no-summary before any stage runs (#1629)", () => {
    expect(() =>
      handle(contextOf(["run", "protected"], { summary: "v.md", "no-summary": true })),
    ).toThrow(
      expect.objectContaining({
        code: "usage.option-value",
        message: expect.stringContaining("--summary and --no-summary are exclusive") as string,
      }) as Error,
    );
    expect(stages.gateRun).not.toHaveBeenCalled();
  });

  it("reads the model-switch gate's profiles before any stage runs (#726)", () => {
    stages.readGatesPolicy.mockReturnValue({
      gates: { "model-switch": { eval: { maxTokens: 1 } } },
    });

    expect(() => handle(contextOf(["run", "model-switch"]))).toThrow(
      expect.objectContaining({ code: "usage.missing-option" }) as Error,
    );
    expect(stages.gateRun).not.toHaveBeenCalled();
  });

  it("needs the policy: the gate a project asks for is the one it declared", () => {
    stages.readGatesPolicy.mockReturnValue(undefined);

    let thrown: unknown;
    try {
      void handle(contextOf(["run", "pull-request"]));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(CliError);
    expect([(thrown as CliError).kind, (thrown as CliError).code]).toEqual([
      "usage",
      "gate.no-policy",
    ]);
    expect((thrown as CliError).message).toBe(
      "gates.yaml not found: gate run runs the stages it declares — see agboss help gate run",
    );
  });

  it("runs the stages the policy declares, from the application; from the tree as data under --pr", async () => {
    stages.gateRun.mockResolvedValue({ result: "ran" });
    stages.gateRunAsData.mockResolvedValue({ result: "ran as data" });

    expect(await handle(contextOf(["run", "protected"]))).toEqual({ result: "ran" });
    stages.prCheckoutOf.mockReturnValue({ dir: "/work/pr" });
    expect(await handle(contextOf(["run", "protected"], { pr: "pr" }))).toEqual({
      result: "ran as data",
    });

    expect(stages.gateRun).toHaveBeenCalledTimes(1);
    expect(stages.gateRun).toHaveBeenCalledWith(expect.anything(), "protected", POLICY);
    expect(stages.gateRunAsData).toHaveBeenCalledTimes(1);
    expect(stages.gateRunAsData).toHaveBeenCalledWith(expect.anything(), "protected", POLICY);
  });

  it("a failed gate tells its channel; under --pr the pull request's own policy tells nobody (#726)", async () => {
    const notifying = {
      gates: { protected: { notify: { channel: "slack" as const } } },
    };
    stages.readGatesPolicy.mockReturnValue(notifying);
    const failure = new CliError("gate", "gate.failed", "1 problem");
    stages.gateRun.mockResolvedValue({ result: { failedStage: "gate" }, failure });
    stages.gateRunAsData.mockResolvedValue({ result: { failedStage: "gate" }, failure });
    const sent: string[] = [];
    const io = {
      cwd: "/work/project/sub",
      env: {},
      trustedEnv: { AGBOSS_NOTIFY_SLACK_WEBHOOK: "https://hooks.slack.test/base" },
      fetch: ((input: string | URL) => {
        sent.push(String(input));
        return Promise.resolve(new Response(""));
      }) as typeof fetch,
    };
    const withIo = (values: OptionValues): CommandContext => ({
      ...contextOf(["run", "protected"], values),
      io: asFixture<CommandContext["io"]>(io),
    });

    const trusted = await handle(withIo({}));
    expect(sent).toEqual(["https://hooks.slack.test/base"]);
    expect((trusted.result as { notified: object }).notified).toMatchObject({ channel: "slack" });

    stages.prCheckoutOf.mockReturnValue({ dir: "/work/pr" });
    const reviewed = await handle(withIo({ pr: "pr" }));
    expect(sent).toEqual(["https://hooks.slack.test/base"]);
    expect(reviewed.failure).toBe(failure);
    expect(reviewed.warnings).toEqual([
      "notify (slack): not sent under --pr — the policy read is the pull request's own, which names no channel the gate trusts",
    ]);
  });
});
