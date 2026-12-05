/**
 * #1466, #1467: the two ways the gate reads a project's approvals — `gate check` with the application loaded and `gate check --pr` with
 * the tree read as data: what each refuses before it reads anything, what it hands on and in which order. The analysis, the trust files and
 * the project's policy are given; the base branch is a real repository.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, LedgerCode } from "@agboss/core/internal";
import type { CliIo, CommandContext, OptionValues } from "../../src/cli/context.js";
import type { GateCheckTarget, GateDataTarget } from "../../src/cli/gate-check.js";
import { NEEDS_SIGNING } from "../../src/eval/approve-analysis.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { repoOf } from "./gate-pr-repo.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    rootOf: vi.fn(),
    contextOf: vi.fn(),
    policySurfaceOf: vi.fn(),
    readIntentFiles: vi.fn(),
    readTrust: vi.fn(),
    applicationPathOf: vi.fn(),
    digestsOfApplication: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/eval/approve-analysis.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/approve-analysis.js")>()),
  analyse: lazy("analyse"),
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: lazy("rootOf") }));
vi.mock("../../src/eval/source-context.js", () => ({ contextOf: lazy("contextOf") }));
vi.mock("../../src/eval/project-policy.js", () => ({
  policySurfaceOf: lazy("policySurfaceOf"),
}));
vi.mock("../../src/eval/intent-files.js", () => ({ readIntentFiles: lazy("readIntentFiles") }));
vi.mock("../../src/eval/trust-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/trust-store.js")>()),
  readTrust: lazy("readTrust"),
}));
vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: lazy("applicationPathOf"),
}));
vi.mock("../../src/cli/check-approvals-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/check-approvals-source.js")>()),
  digestsOfApplication: lazy("digestsOfApplication"),
}));

const { approvalDataProblems, approvalProblems } = await import("../../src/cli/check-approvals.js");

const PACKAGE = JSON.stringify({ agboss: { application: "src/app.ts" } });
const projectOf = (extra: Record<string, string> = {}) =>
  repoOf({ "package.json": PACKAGE, "src/app.ts": "", ...extra });
const contextOf = (cwd: string, values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "gate check",
    values,
    positionals: [],
    json: true,
    io: asFixture<CliIo>({ cwd, env: {} }),
    say: () => undefined,
    warn: () => undefined,
  });
const refusal = async (run: () => unknown): Promise<Error> => {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
};

const registryOk = { findings: [] as unknown[] };
const trustOf = (parts: object = {}) => ({
  mode: "ssh-key",
  registry: registryOk,
  registryText: "r1\n",
  ledger: { batches: [], records: new Map(), findings: [] },
  ledgerText: "",
  paths: {},
  ...parts,
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("the approvals of a project, with the application loaded", () => {
  let top: string;
  const target = (values: OptionValues = {}) =>
    asFixture<GateCheckTarget>({ context: contextOf(top, values) });

  beforeEach(() => {
    top = projectOf();
    mocks.rootOf.mockReturnValue(top);
    mocks.applicationPathOf.mockReturnValue({ file: join(top, "src/app.ts") });
  });

  it("is refused for a base that is no commit, by the command's own name, before anything is analysed", async () => {
    const error = await refusal(() => approvalProblems(target({ base: "no-such-ref" })));

    expect(error.message).toBe(
      'option --base: no commit "no-such-ref" here — see agboss help gate check',
    );
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("is only the problem of a project that moved, where the base branch's application or root is not this one's: nothing is read", async () => {
    mocks.applicationPathOf.mockReturnValue({ file: join(top, "src/other.ts") });

    const problems = await approvalProblems(target({ base: "HEAD" }));

    expect(problems).toEqual([
      expect.objectContaining({ file: "src/app.ts", code: "eval.application-moved" }),
    ]);
    expect(problems).toHaveLength(1);
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("reads the project where it did not move, with the command named for the analysis, and says what the trust files and the analysis found, in that order", async () => {
    mocks.analyse.mockResolvedValue({
      trust: trustOf({
        registry: undefined,
        paths: { signers: join(top, "signers.jsonl"), ledger: join(top, "l.jsonl") },
      }),
      findings: [],
      intentFiles: { problems: [], intents: new Map() },
      sourceProblems: [{ file: "a.ts", message: "a.ts reads a variable" }],
    });
    const context = target({ base: "HEAD" }).context;

    const problems = await approvalProblems(asFixture<GateCheckTarget>({ context }));

    expect(mocks.analyse).toHaveBeenCalledWith(context, "gate check");
    expect(problems.map((one) => [one.code, one.file])).toEqual([
      ["eval.signing-not-initialized", "signers.jsonl"],
      ["eval.source-digest-incomplete", "a.ts"],
    ]);
    expect(problems[0]?.message).toBe(NEEDS_SIGNING);
  });

  it("holds what the analysis found of the items, and what the intent files say, to the ledger's own problems", async () => {
    mocks.analyse.mockResolvedValue({
      trust: trustOf({
        paths: {
          signers: join(top, "signers.jsonl"),
          ledger: join(top, "eval", "approvals.jsonl"),
        },
      }),
      findings: [
        {
          code: LedgerCode.Unsigned,
          message: "[eval.approval-unsigned] case:s/a has no approval",
          severity: "error",
        },
      ],
      intentFiles: {
        problems: [{ file: "eval-suites/intent-changes/w/i.intent.yaml", reason: "is not YAML" }],
        intents: new Map(),
      },
      sourceProblems: [],
    });

    const problems = await approvalProblems(target());

    expect(problems.map((one) => [one.code, one.message])).toEqual([
      [LedgerCode.Unsigned, "case:s/a has no approval"],
      [LedgerCode.IntentInvalid, "eval-suites/intent-changes/w/i.intent.yaml is not YAML"],
    ]);
  });
});

describe("the approvals of a project, read as data under --pr", () => {
  let top: string;
  const policy = { itemId: "project-policy", hash: "policy-hash" };
  const target = (values: OptionValues = {}) =>
    asFixture<GateDataTarget>({
      context: contextOf(top, values),
      applicationFile: join(top, "src/app.ts"),
      deferrals: [],
    });
  const digests = (parts: object = {}) => ({
    items: new Map(),
    deferred: new Map(),
    dynamicSuites: new Map(),
    problems: [],
    ...parts,
  });
  const record = (itemId: string, recordId: string, parts: object = {}) => ({
    entry: {
      recordId,
      itemId,
      itemKind: "project-policy",
      surfaceHash: "policy-hash",
      previousRecordIds: [],
      changeKind: ChangeKind.Structural,
      ...parts,
    },
    batch: { batchId: `b-${recordId}` },
    signer: { status: "active" },
  });
  const ledgerOf = (...records: ReturnType<typeof record>[]) => ({
    batches: [],
    findings: [],
    records: new Map(records.map((one) => [one.entry.recordId, one])),
  });
  const withBaseline = () => {
    mkdirSync(join(top, "eval-suites", "baselines"), { recursive: true });
    writeFileSync(join(top, "eval-suites", "baselines", "desk.baseline.json"), "{}");
  };

  beforeEach(() => {
    top = projectOf();
    mocks.rootOf.mockReturnValue(top);
    mocks.policySurfaceOf.mockReturnValue(policy);
    mocks.contextOf.mockReturnValue({ source: true });
    mocks.readIntentFiles.mockReturnValue({ intents: new Map(), problems: [] });
    mocks.digestsOfApplication.mockReturnValue(digests());
    mocks.readTrust.mockReturnValue(trustOf({ ledger: undefined }));
  });

  it("is refused for a base that is no commit, by the command's own name, before anything is read", async () => {
    const error = await refusal(() => approvalDataProblems(target({ base: "no-such-ref" })));

    expect(error.message).toBe(
      'option --base: no commit "no-such-ref" here — see agboss help gate check',
    );
    expect(mocks.readTrust).not.toHaveBeenCalled();
  });

  it("is only the problem of a project that moved, with nothing read of the trust files", async () => {
    const moved = asFixture<GateDataTarget>({
      context: contextOf(top, { base: "HEAD" }),
      applicationFile: join(top, "src/other.ts"),
      deferrals: [],
    });

    const problems = await approvalDataProblems(moved);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ code: "eval.application-moved" });
    expect(mocks.readTrust).not.toHaveBeenCalled();
  });

  it("holds the policy to a ledger that is not there: every item is unsigned, an error once a baseline exists, a notice before", async () => {
    withBaseline();

    const problems = await approvalDataProblems(target());

    expect(problems).toEqual([
      {
        file: "eval/approvals.jsonl",
        code: LedgerCode.Unsigned,
        message: "project-policy has no approval",
      },
    ]);
    mocks.readTrust.mockReturnValue(trustOf({ ledger: undefined, paths: {} }));
  });

  it("says nothing of an unsigned policy where the project has no baseline yet: it counts with a notice, no problem", async () => {
    const problems = await approvalDataProblems(target());

    expect(problems).toEqual([]);
  });

  it("holds the policy and each intent change the project has to the ledger: an intent change signed over other content is stale, and so is the policy", async () => {
    withBaseline();
    mocks.readIntentFiles.mockReturnValue({
      intents: new Map([
        [
          "intent-change:w/i",
          {
            intent: { id: "i", workflow: "w", statement: "s", scope: { cohorts: ["region:eu"] } },
            hash: "now",
          },
        ],
      ]),
      problems: [],
    });
    mocks.readTrust.mockReturnValue(
      trustOf({
        ledger: ledgerOf(
          record("project-policy", "r-policy", { surfaceHash: "old-policy-hash" }),
          record("intent-change:w/i", "r-intent", {
            itemKind: "intent-change",
            surfaceHash: "then",
          }),
        ),
      }),
    );

    const problems = await approvalDataProblems(target());

    expect(problems.map((one) => [one.code, one.message.split(" changed since")[0]])).toEqual([
      [LedgerCode.Stale, "intent-change:w/i"],
      [LedgerCode.Stale, "project-policy"],
    ]);
  });

  it("holds the policy of the source it reads with the policy surface of the application's own project", async () => {
    const context = target({ base: "HEAD" });

    await approvalDataProblems(context);

    expect(mocks.contextOf).toHaveBeenCalledWith(top, join(top, "src/app.ts"));
    expect(mocks.policySurfaceOf).toHaveBeenCalledWith(top, { source: true });
    expect(mocks.digestsOfApplication).toHaveBeenCalledWith(join(top, "src/app.ts"), top);
  });

  it("leaves out an item that is forked: a fork is told once, by the finding of the fork itself", async () => {
    withBaseline();
    mocks.readTrust.mockReturnValue(
      trustOf({
        ledger: ledgerOf(
          record("project-policy", "r1", { previousRecordIds: [] }),
          record("project-policy", "r2", { previousRecordIds: [] }),
        ),
      }),
    );

    const problems = await approvalDataProblems(target());

    expect(problems.map((one) => one.code)).toEqual([LedgerCode.Forked]);
  });

  it("carries, after the trust files' problems, the problems the analysis could not vouch for", async () => {
    mocks.digestsOfApplication.mockReturnValue(
      digests({ problems: [{ file: "a.ts", message: "a.ts reads a variable" }] }),
    );

    const problems = await approvalDataProblems(target());

    expect(problems).toEqual([
      expect.objectContaining({ code: "eval.source-digest-incomplete", file: "a.ts" }),
    ]);
  });

  it("is, where there is no registry, the problem that signing is not initialized, and nothing about the items", async () => {
    mocks.readTrust.mockReturnValue(
      trustOf({
        registry: undefined,
        ledger: undefined,
        paths: { signers: join(top, "signers.jsonl"), ledger: join(top, "l.jsonl") },
      }),
    );

    const problems = await approvalDataProblems(target());

    expect(problems.map((one) => one.code)).toEqual(["eval.signing-not-initialized"]);
  });
});
