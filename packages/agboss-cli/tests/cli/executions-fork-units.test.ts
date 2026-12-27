/**
 * #1621 AC3 — what `agboss executions fork` says of a refusal, by exit code, and of the source before a step runs: every
 * line names steps, components and counts, never a value.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BudgetScope,
  BudgetUnit,
  ConfigError,
  ExecutionHistoryStatus,
  ExecutionStatus,
  ForkError,
  LimitError,
  SimulationError,
  ValidationError,
  type ForkProvenance,
  type ForkSourceEffect,
} from "@agboss/core";
import { usd } from "@agboss/core/units";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { ownerCallerOf, threadCallerOf } from "../../src/cli/thread-caller.js";
import { recordsReaderOf } from "../../src/executions/fork-records.js";
import { forkErrorOf } from "../../src/executions/fork-refusals.js";
import {
  effectLines,
  reachableLines,
  reported,
  sayReady,
} from "../../src/executions/fork-report.js";
import { recordOf } from "../../../agboss/src/testing/contracts/execution-history-data.js";
import { FORK, forkPlanOf } from "../../src/executions/fork-request.js";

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
    [new ForkError.SurrogateLiveRefused({ fields: ["input.note"] }), { fields: ["input.note"] }],
    [
      new ForkError.UnacknowledgedEffects({ effects: ["pay"], unknown: [] }),
      { effects: ["pay"], unknown: [] },
    ],
  ] as const)(
    "a live fork the source does not prove safe says why, where and the way round: %s",
    (error, details) => {
      const told = refused(error);

      expect(told).toMatchObject({ kind: "usage", code: error.code, advice: { details } });
      const expectedParts = Object.entries<readonly string[]>(details).flatMap(([name, ids]) =>
        ids.length === 0 ? [] : [`${name}: ${ids.join(", ")}`],
      );
      expect(told.message).toBe(
        `${[error.message, ...expectedParts].join("; ")} — see agboss help executions fork`,
      );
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
      advice: {
        details: { targets: ["a-agent:1", "b-agent:1"] },
        hint: "pass one of the steps the message lists",
      },
    });
    expect(target).toMatchObject({
      code: "fork.unknown-override-target",
      message: expect.stringContaining("the workflow has no nobody to override (prompt)") as string,
      advice: {
        details: { overrideKind: "prompt", target: "nobody" },
        hint: "agboss describe lists its components",
      },
    });
  });

  it("the fork's own cap is exit 8; another budget's end is not said to be the flags'", () => {
    const facts = {
      ...{ path: [], spentUsd: usd(1), spent: usd(1), usedTokens: 0 },
      ...{ scope: BudgetScope.Execution, key: "e1", unit: BudgetUnit.Usd, maxSpend: usd(1) },
    };
    const own = new LimitError.Budget({ ...facts, budget: { name: "fork-budget" } });
    const other = new LimitError.Budget({ ...facts, budget: { name: "tenant-budget" } });

    expect(refused(own)).toMatchObject({
      kind: "eval-blocked",
      code: "eval.budget-exceeded",
      message: "--max-spend or --max-tokens stopped the fork; the source is as it was",
    });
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
    expect(
      refused(
        new ValidationError.DtoInvalid({ dto: "Ctx", issues: [{ path: "x", reason: "bad" }] }),
      ),
    ).toMatchObject({ kind: "usage", code: "usage.option-value" });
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

const tmpDir = mkdtempSync(join(tmpdir(), "agboss-fork-units-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function ctxOf(
  values: Record<string, unknown>,
  positionals: string[] = ["fork", ID],
  json = false,
): { ctx: CommandContext; said: string[]; warned: string[] } {
  const said: string[] = [];
  const warned: string[] = [];
  const ctx: CommandContext = {
    values,
    positionals,
    json,
    io: { cwd: tmpDir, env: {}, stdout: () => undefined, stderr: () => undefined },
    say: (line: string) => {
      said.push(line);
    },
    warn: (line: string) => {
      warned.push(line);
    },
  } as never;
  return { ctx, said, warned };
}

describe("reported output", () => {
  const spend = {
    totalUsd: usd(0.5),
    calls: 1,
    unknownCalls: 0,
    byCategory: { agents: 0.5, routing: 0, guardrails: 0, tools: 0, evaluation: 0 },
    trace: [],
  };
  const base = {
    executionId: "e-fork",
    threadId: "t-fork",
    tenantId: "acme",
    status: ExecutionStatus.Finished,
    output: { text: "hello" },
    spend,
    fork: PROVENANCE,
  };

  it("prints status and formatted output when finished and not json, and replay counts when present", () => {
    const { ctx, said, warned } = ctxOf({}, [ID], false);
    const result = reported(ctx, {
      ...base,
      fork: { ...PROVENANCE, replay: { hits: 2, misses: 1 } },
    } as never);

    expect(result).toHaveProperty("output", { text: "hello" });
    expect(said).toEqual([
      "finished: execution e-fork on thread t-fork",
      JSON.stringify({ text: "hello" }, null, 2),
    ]);
    expect(warned[0]).toBe("kept answers: 2 given, 1 call(s) had none");
    expect(warned[1]).toContain("cost: ");
  });

  it("omits formatted output in json mode and omits output when paused", () => {
    const jsonMode = ctxOf({}, [ID], true);
    reported(jsonMode.ctx, base as never);
    expect(jsonMode.said).toEqual(["finished: execution e-fork on thread t-fork"]);
    expect(jsonMode.warned).toHaveLength(1);

    const paused = ctxOf({}, [ID], false);
    const result = reported(paused.ctx, {
      ...base,
      status: ExecutionStatus.Paused,
      output: undefined,
    } as never);
    expect(result).not.toHaveProperty("output");
    expect(paused.said).toEqual(["paused: execution e-fork on thread t-fork"]);
  });
});

describe("threadCallerOf and ownerCallerOf", () => {
  it("refuses --any-owner without --actor unless isActorKnown is true, and refuses with --owner", () => {
    expect(() => ownerCallerOf(ctxOf({ "any-owner": true }).ctx, FORK)).toThrow(
      "option --any-owner needs --actor <id>: name the operator",
    );
    expect(
      ownerCallerOf(ctxOf({ "any-owner": true }).ctx, FORK, { isActorKnown: true }),
    ).toStrictEqual({ anyOwner: true });
    expect(() =>
      ownerCallerOf(ctxOf({ "any-owner": true, actor: "op", owner: "ann" }).ctx, FORK),
    ).toThrow("pass --owner <ownerId> or --any-owner, not both");
  });

  it("checks owner option name and omits absent optional fields", () => {
    expect(() => ownerCallerOf(ctxOf({ owner: "bad\nkey" }).ctx, FORK)).toThrow("option --owner");
    expect(ownerCallerOf(ctxOf({}).ctx, FORK)).toStrictEqual({});
    expect(threadCallerOf(ctxOf({}).ctx, FORK)).toStrictEqual({});
    expect(threadCallerOf(ctxOf({ tenant: "acme" }).ctx, FORK)).toStrictEqual({ tenantId: "acme" });
  });
});

describe("recordsReaderOf", () => {
  it("rejects missing file with exact message", () => {
    expect(() => recordsReaderOf(ctxOf({ records: "missing.jsonl" }).ctx)).toThrow(
      "option --records: missing.jsonl does not exist",
    );
  });

  it("refuses --remote combined with --records directly in recordsReaderOf", () => {
    expect(() =>
      recordsReaderOf(ctxOf({ remote: "https://cp.example/control/v1", records: "x.jsonl" }).ctx),
    ).toThrow(
      expect.objectContaining({
        code: "usage.option-conflict",
        message: expect.stringContaining("pass --remote or --records, not both") as string,
      }),
    );
  });

  it("returns only the source when threadId is empty or non-string, filters foreign tenants, and sends tenantId", async () => {
    const src = recordOf("e-src", { tenantId: "acme", threadId: "t-acme" });
    const foreign = recordOf("e-foreign", { tenantId: "other", threadId: "t-acme" });
    const seen: string[] = [];
    const makeCtx = (fetchFn: typeof fetch, tenant?: string): CommandContext =>
      asFixture<CommandContext>({
        values: {
          remote: "https://cp.example/control/v1",
          ...(tenant === undefined ? {} : { tenant }),
        },
        positionals: ["fork", "e-src"],
        json: true,
        io: {
          cwd: tmpDir,
          env: { AGBOSS_REMOTE_TOKEN: "tok" },
          stdout: { write: () => true },
          stderr: { write: () => true },
          fetch: fetchFn,
        },
        say: () => undefined,
        warn: () => undefined,
      });

    // 1. empty threadId skips listing; tenantId forwarded in GET /executions/:id
    const readerEmpty = recordsReaderOf(
      makeCtx((url) => {
        seen.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, data: { ...src, threadId: "" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }, "acme"),
    );
    expect(await readerEmpty?.({ executionId: "e-src", tenantId: "acme" })).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0] ?? "").searchParams.get("tenantId")).toBe("acme");

    // 2. non-string threadId is rejected as unreadable by executionHistoryRecordOfJson
    seen.length = 0;
    const readerNum = recordsReaderOf(
      makeCtx((url) => {
        seen.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, data: { ...src, threadId: 123 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    await expect(readerNum?.({ executionId: "e-src", tenantId: undefined })).rejects.toThrow(
      "the control plane returned an unreadable execution record for e-src",
    );
    expect(seen).toHaveLength(1);

    // 3. listing with empty items returns strictly [source]; foreign tenant row dropped; tenantId falls back to source.tenantId
    seen.length = 0;
    const readerList = recordsReaderOf(
      makeCtx((url) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        seen.push(href);
        const isList = href.includes("/executions?");
        const data = isList ? { items: [foreign] } : src;
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, data }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const got = await readerList?.({ executionId: "e-src", tenantId: undefined });
    expect(got).toHaveLength(1);
    expect(got?.[0]?.executionId).toBe("e-src");
    expect(new URL(seen[1] ?? "").searchParams.get("tenantId")).toBe("acme");
  });

  it("filters by tenantId, reports not found, and reports ambiguous duplicates", async () => {
    const file = join(tmpDir, "multi.jsonl");
    const row = (executionId: string, tenantId: string) =>
      JSON.stringify(recordOf(executionId, { tenantId, threadId: `t-${tenantId}` }));
    writeFileSync(file, `${row("e1", "acme")}\n${row("e1", "globex")}\n`);
    const reader = recordsReaderOf(ctxOf({ records: "multi.jsonl" }).ctx);
    if (reader === undefined) throw new Error("expected reader");

    const scoped = await reader({ executionId: "e1", tenantId: "acme" });
    expect(scoped.map((r) => r.tenantId)).toEqual(["acme"]);
    await expect(async () => reader({ executionId: "e1", tenantId: undefined })).rejects.toThrow(
      "multi.jsonl holds this execution 2 times: name its tenant with --tenant <id>, or export it once",
    );
    expect(() => reader({ executionId: "missing", tenantId: "acme" })).toThrow("missing");
  });
});

describe("forkPlanOf", () => {
  it("exports FORK and requires executionId and --from-step with exact messages", () => {
    expect(FORK).toBe("executions fork");
    expect(() => forkPlanOf(ctxOf({ "from-step": "a" }, ["fork"]).ctx)).toThrow("executionId");
    expect(() => forkPlanOf(ctxOf({}).ctx)).toThrow(
      "option --from-step <nodeId[:visit]> is required: the step the fork starts at",
    );
  });

  it("parses pairs strictly, keeps = in values, reads prompt-file as utf8, and checks duplicates", () => {
    writeFileSync(join(tmpDir, "p.md"), "Prompt text café");
    const plan = forkPlanOf(
      ctxOf({
        "from-step": "a",
        prompt: ["p-agent=x=y"],
        "prompt-file": ["f-agent=p.md"],
        model: ["m-agent=openrouter:m"],
      }).ctx,
    );
    expect(plan.request.overrides).toEqual({
      prompts: { "p-agent": "x=y", "f-agent": "Prompt text café" },
      models: { "m-agent": "openrouter:m" },
    });

    expect(() => forkPlanOf(ctxOf({ "from-step": "a", prompt: ["=x"] }).ctx)).toThrow(
      "option --prompt takes <name>=<text>",
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", prompt: ["a="] }).ctx)).toThrow(
      "option --prompt takes <name>=<text>",
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", "prompt-file": ["bad"] }).ctx)).toThrow(
      "option --prompt-file takes <name>=<file>",
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", "prompt-file": ["a=no.md"] }).ctx)).toThrow(
      "option --prompt-file: no.md does not exist",
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", model: ["bad"] }).ctx)).toThrow(
      "option --model takes <name>=[<provider>:]<model>",
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", prompt: ["a=1", "a=2"] }).ctx)).toThrow(
      "a is given twice by --prompt: give it once",
    );
    expect(() =>
      forkPlanOf(
        ctxOf({ "from-step": "a", prompt: ["f-agent=1"], "prompt-file": ["f-agent=p.md"] }).ctx,
      ),
    ).toThrow("f-agent is given twice by --prompt and --prompt-file: give it once");
  });

  it("handles boundaryMode, caps, dryRun flags, contexts, and omits unset keys", () => {
    const bare = forkPlanOf(ctxOf({ "from-step": "a" }).ctx).request;
    expect(bare).not.toHaveProperty("overrides");
    expect(bare).not.toHaveProperty("maxSpendUsd");
    expect(bare).not.toHaveProperty("maxTokens");
    expect(bare).not.toHaveProperty("tenantId");
    expect(bare).not.toHaveProperty("tenant");
    expect(bare).not.toHaveProperty("execution");
    expect(bare).not.toHaveProperty("acknowledgeNonIdempotentEffects");

    const full = forkPlanOf(
      ctxOf({
        "from-step": "a",
        "replay-reads": true,
        "max-spend": "1.5",
        "max-tokens": "42",
        "auto-approve": true,
        tenant: '{"tenantId":"acme","plan":"pro"}',
        execution: '{"userId":"u1"}',
      }).ctx,
    ).request;
    expect(full).toMatchObject({
      boundaryMode: "replay-then-live",
      maxSpendUsd: usd(1.5),
      maxTokens: 42,
      dryRun: { pausePolicy: "auto-approve" },
      tenantId: "acme",
      tenant: { tenantId: "acme", plan: "pro" },
      execution: { userId: "u1" },
    });

    const plainTenant = forkPlanOf(ctxOf({ "from-step": "a", tenant: "acme" }).ctx).request;
    expect(plainTenant).toMatchObject({ tenantId: "acme", tenant: { tenantId: "acme" } });
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "replay-reads": true, "freeze-boundaries": true }).ctx),
    ).toThrow("pass --replay-reads or --freeze-boundaries, not both");
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", "max-spend": "0" }).ctx)).toThrow(
      'option --max-spend needs a number above 0, got "0"',
    );
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", "max-tokens": "1.5" }).ctx)).toThrow(
      'option --max-tokens needs a whole number above 0, got "1.5"',
    );
  });

  it("validates --ack-effects and live-only conflicts with exact messages", () => {
    const acked = forkPlanOf(
      ctxOf({ "from-step": "a", "live-effects": true, "ack-effects": [" e1 , e2 "] }).ctx,
    );
    expect(acked.request.acknowledgeNonIdempotentEffects).toEqual(["e1", "e2"]);

    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, "ack-effects": ["a,,b"] }).ctx),
    ).toThrow("option --ack-effects takes the ids of the effects, comma-separated, or none");
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, "ack-effects": ["a,none"] }).ctx),
    ).toThrow("--ack-effects none says there is no effect: pass it alone");
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, "ack-effects": ["none,a"] }).ctx),
    ).toThrow("--ack-effects none says there is no effect: pass it alone");
    expect(() =>
      forkPlanOf(
        ctxOf({
          "from-step": "a",
          remote: "https://cp.example/control/v1",
          records: "x.jsonl",
        }).ctx,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "usage.option-conflict",
        message: expect.stringContaining("pass --remote or --records, not both") as string,
      }),
    );
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "confirm-surrogate-live": true }).ctx),
    ).toThrow("option --confirm-surrogate-live is for a fork with --live-effects");
    expect(
      forkPlanOf(ctxOf({ "from-step": "a", "surrogate-pii": true }).ctx).request,
    ).toMatchObject({ surrogatePii: true });
    expect(forkPlanOf(ctxOf({ "from-step": "a" }).ctx).request).not.toHaveProperty("surrogatePii");
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, "ack-effects": ["a,a"] }).ctx),
    ).toThrow("a is given twice by --ack-effects: give it once");
    expect(() => forkPlanOf(ctxOf({ "from-step": "a", "ack-effects": ["none"] }).ctx)).toThrow(
      "option --ack-effects is for a fork with --live-effects",
    );
    for (const flag of ["mock-action", "mock-a2a", "mock-mcp"])
      expect(() =>
        forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, [flag]: ["x={}"] }).ctx),
      ).toThrow(`option --${flag} is a dry run's: a fork with --live-effects makes its calls`);
    expect(() =>
      forkPlanOf(ctxOf({ "from-step": "a", "live-effects": true, prompt: ["p=hi"] }).ctx),
    ).toThrow(
      "option --prompt is a dry run's: it is not kept with the execution, so a live fork would go on without it after a pause or on another instance; deploy the change and fork then",
    );
  });
});
