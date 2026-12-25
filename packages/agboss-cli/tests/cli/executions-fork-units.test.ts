/**
 * #1621 AC3 — what `agboss executions fork` says of a refusal, by exit code, and of the source before a step runs: every
 * line names steps, components and counts, never a value.
 */
import { describe, expect, it } from "vitest";
import {
  BudgetScope,
  BudgetUnit,
  ConfigError,
  ExecutionHistoryStatus,
  ForkError,
  LimitError,
  SimulationError,
  type ForkProvenance,
  type ForkSourceEffect,
} from "@agboss/core";
import { usd } from "@agboss/core/units";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { forkErrorOf } from "../../src/executions/fork-refusals.js";
import { effectLines, reachableLines, sayReady } from "../../src/executions/fork-report.js";

const ID = "7f3a9c";

/** The refusal as the CLI ends with it. */
function refused(error: Error): CliError {
  const told = forkErrorOf(error, ID);
  if (told instanceof CliError) return told;
  throw new Error("not told as a CLI error", { cause: told });
}

describe("AC3: the refusals of a fork", () => {
  it.each([
    [new ForkError.SourceNotFound({ executionId: ID }), "language", "records.not-found"],
    [new ForkError.PayloadCompacted({ executionId: ID }), "language", "fork.payload-compacted"],
    [
      new ForkError.CheckpointUnreadable({ executionId: ID }),
      "language",
      "fork.checkpoint-unreadable",
    ],
    [new ForkError.RunningHeader({ executionId: ID }), "conflict", "fork.running-header"],
    [new ForkError.OutdatedExport({ executionId: ID }), "language", "fork.outdated-export"],
    [
      new ForkError.InvalidRecord({ executionId: ID, problem: "children" }),
      "language",
      "fork.invalid-record",
    ],
    [new ForkError.UntrustedSource({ executionId: ID }), "usage", "fork.untrusted-source"],
  ] as const)("%s is %s %s", (error, kind, code) => {
    expect(refused(error)).toMatchObject({ kind, code });
  });

  it.each([
    [new ForkError.LiveAfterApproval({ approvals: ["ask:1"] }), { approvals: ["ask:1"] }],
    [new ForkError.LiveAfterGuard({ guards: ["check:1"] }), { guards: ["check:1"] }],
    [
      new ForkError.CompensatedSource({ steps: ["pay:1", "book:2"] }),
      { steps: ["pay:1", "book:2"] },
    ],
    [
      new ForkError.UnendedSource({ executionId: "e1", steps: ["hold:1"] }),
      { executions: ["e1"], steps: ["hold:1"] },
    ],
    [
      new ForkError.UnsettledCall({ executionId: "e1", calls: ["pay:1"] }),
      { executions: ["e1"], calls: ["pay:1"] },
    ],
    [new ForkError.CallerChanged({ fields: ["execution.plan"] }), { fields: ["execution.plan"] }],
    [new ForkError.GraphChanged({ nodes: ["pay"] }), { nodes: ["pay"] }],
    [new ForkError.MaskedSource({ fields: ["input.note"] }), { fields: ["input.note"] }],
    [
      new ForkError.UnacknowledgedEffects({ effects: ["pay"], unknown: [] }),
      { effects: ["pay"], unknown: [] },
    ],
  ] as const)(
    "a live fork the source does not prove safe says why, where and the way round: %s",
    (error, details) => {
      const told = refused(error);

      expect(told).toMatchObject({ kind: "usage", code: error.code, advice: { details } });
      expect(told.message).toContain(error.message);
      for (const [name, ids] of Object.entries<readonly string[]>(details))
        if (ids.length > 0) expect(told.message).toContain(`${name}: ${ids.join(", ")}`);
        else expect(told.message).not.toContain(`${name}:`);
    },
  );

  it("an ambiguous visit lists every visit as the flag that chooses it", () => {
    const error = refused(
      new ForkError.AmbiguousVisit({
        nodeId: "writer-agent",
        visits: ["writer-agent:1", "writer-agent:2"],
      }),
    );

    expect(error).toMatchObject({
      kind: "usage",
      code: "fork.ambiguous-visit",
      message: expect.stringContaining(
        "writer-agent ran 2 times (writer-agent:1, writer-agent:2): name the visit",
      ) as string,
      advice: {
        hint: "pass one of them: --from-step writer-agent:1 | --from-step writer-agent:2",
        details: { visits: ["writer-agent:1", "writer-agent:2"] },
      },
    });
  });

  it("a step inside a launch names the step to fork from, when it is known", () => {
    const known = refused(
      new ForkError.ParallelBranchStep({ nodeId: "a-agent", launchedBy: "plan-agent" }),
    );
    const unknown = refused(
      new ForkError.ParallelBranchStep({ nodeId: "a-agent", launchedBy: undefined }),
    );

    expect(known).toMatchObject({
      kind: "usage",
      code: "fork.parallel-branch-step",
      message: expect.stringContaining(
        "a-agent runs only inside a parallel launch: fork from plan-agent",
      ) as string,
      advice: { hint: "--from-step plan-agent", details: { launchedBy: "plan-agent" } },
    });
    expect(unknown.advice.details).toEqual({ launchedBy: null });
    expect(unknown.message).toContain("fork from the step that launches it");
  });

  it("an unknown step and an unknown override name what there is", () => {
    const step = refused(
      new ForkError.UnknownStep({ nodeId: "nobody", targets: ["a-agent:1", "b-agent:1"] }),
    );
    const target = refused(
      new ForkError.UnknownOverrideTarget({ overrideKind: "prompt", target: "nobody" }),
    );

    expect(step).toMatchObject({
      message: expect.stringContaining(
        "nobody is no step this execution can be forked from (a-agent:1, b-agent:1)",
      ) as string,
      advice: { details: { targets: ["a-agent:1", "b-agent:1"] } },
    });
    expect(target).toMatchObject({
      code: "fork.unknown-override-target",
      message: expect.stringContaining("the workflow has no nobody to override (prompt)") as string,
      advice: { details: { overrideKind: "prompt", target: "nobody" } },
    });
  });

  it("the fork's own cap is exit 8; another budget's end is not said to be the flags'", () => {
    const facts = {
      ...{ path: [], spentUsd: usd(1), spent: usd(1), usedTokens: 0 },
      ...{ scope: BudgetScope.Execution, key: "e1", unit: BudgetUnit.Usd, maxSpend: usd(1) },
    };
    const own = new LimitError.Budget({ ...facts, budget: { name: "fork-budget" } });
    const other = new LimitError.Budget({ ...facts, budget: { name: "tenant-budget" } });

    expect(refused(own)).toMatchObject({ kind: "eval-blocked", code: "eval.budget-exceeded" });
    expect(forkErrorOf(other, ID)).toBe(other);
  });

  it("a prompt that breaks a rule and a dry run that ended are the command line's; any other error stays itself", () => {
    const unknown = new Error("the network is down");

    expect(
      refused(
        new ConfigError.Prompt({
          problems: [{ code: "prompt.input-in-instructions", message: "input in instructions" }],
        }),
      ),
    ).toMatchObject({
      kind: "usage",
      code: "fork.prompt-invalid",
    });
    expect(
      refused(new SimulationError.InvalidMock({ target: "tools.a-tool", issue: "no DTO" })),
    ).toMatchObject({
      kind: "usage",
      code: "fork.simulation-refused",
    });
    expect(forkErrorOf(unknown, ID)).toBe(unknown);
  });
});

const effect = (extra: Partial<ForkSourceEffect> = {}): ForkSourceEffect => ({
  step: "pay-action:1",
  component: "payments.charge",
  kind: "outbound-call",
  isBeforeFork: false,
  onLiveFork: "may-repeat",
  ...extra,
});

const PROVENANCE: ForkProvenance = {
  sourceExecutionId: ID,
  sourceThreadId: "thread-1",
  sourceStatus: ExecutionHistoryStatus.Finished,
  sourceKind: "execution-history",
  forkedFromStep: { nodeId: "pay-action", visitNumber: 2 },
  skippedUpstreamSteps: 3,
  rehydratedSlots: [],
  isVouched: true,
  isSurrogated: true,
  maskedFields: ["input.note"],
  workflow: {
    source: { version: "1.0.0", configHash: "a" },
    current: { version: "1.0.0", configHash: "a" },
    isChanged: false,
    changedNodes: [],
  },
  hasThreadMemory: false,
  effects: [],
  hasRedactedFields: false,
  boundaryMode: "live",
  appliedOverrides: { prompts: [], models: [], mocks: [] },
  sourceEffects: [effect()],
};

/** What is said on stderr of a fork about to run. */
function said(fork: Partial<ForkProvenance>, isLive: boolean): readonly string[] {
  const lines: string[] = [];
  const context: Pick<CommandContext, "warn"> = { warn: (line) => lines.push(line) };
  sayReady(context, { ...PROVENANCE, ...fork }, isLive);
  return lines;
}

describe("what a fork says before its first step", () => {
  it("each effect of the source by what a live fork does with it", () => {
    expect(
      effectLines([
        effect(),
        effect({ isBeforeFork: true, onLiveFork: "replayed-under-same-key" }),
      ]),
    ).toEqual([
      "the source did this at the steps the fork can reach:",
      "  pay-action:1  outbound-call payments.charge  MAY BE DONE AGAIN",
      "  pay-action:1  outbound-call payments.charge  (before the fork)  answered by the source's own under the same business key while it is kept, else DONE AGAIN",
      "what is answered by the source's own is not undone if the fork fails: a payment is not refunded. A step that also did something of its own is not undone either: the fork is then held for a person (agboss holds list)",
    ]);
    expect(effectLines([effect()])).toHaveLength(2);
    expect(effectLines([])).toEqual(["the source wrote nothing at the steps this fork can reach"]);
  });

  it("each effect a live fork can reach by the id that acknowledges it", () => {
    expect(
      reachableLines([
        { id: "pay-action", kind: "action", effect: "idempotent" },
        { id: "a-agent.b-tool", kind: "tool", effect: undefined },
      ]),
    ).toEqual([
      "a live fork writes to real systems, under idempotency keys of its own. From this step it can reach:",
      "  pay-action  action, idempotent",
      "  a-agent.b-tool  tool, says nothing of its effect",
    ]);
    expect(reachableLines([])).toEqual([
      "a live fork from this step reaches no action or tool that writes",
    ]);
  });

  it("a dry run names its source; a live one the effects too; placeholders are told", () => {
    const head = `fork of ${ID} (finished, execution-history) from pay-action:2: 3 step(s) not run again`;

    expect(said({}, false)).toEqual([`${head}; surrogates stand for its masked values; dry run`]);
    expect(said({ isSurrogated: false }, true)).toEqual([
      `${head}; its real values; LIVE`,
      ...effectLines([effect()]),
      "the fork holds data of its source: an erasure of the source takes the fork's whole thread too, its later turns and its own forks",
    ]);
    expect(said({ hasRedactedFields: true }, false)[1]).toContain("placeholders");
  });
});
