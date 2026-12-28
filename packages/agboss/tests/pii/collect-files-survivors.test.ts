/**
 * Focused behavioral tests for `pii-withheld` shard `collect-files.ts` survivors.
 */
import { describe, expect, it, vi } from "vitest";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { AnswerUnreadError } from "../../src/graph/agent-loop/withheld-answer.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { testFrame } from "../helpers/frame.js";

const { filePiecesOf } = vi.hoisted(() => ({ filePiecesOf: vi.fn() }));
vi.mock("../../src/files/visit-files.js", async (original) => ({
  ...(await original<typeof import("../../src/files/visit-files.js")>()),
  filePiecesOf,
}));

const { fileMessagesOf } = await import("../../src/graph/agent-loop/collect-files.js");

const USAGE: UsageRecord = {
  ...ZERO_USAGE,
  provider: "test-provider",
  caller: "files:read",
  model: "m",
  costUsd: usd(0.3),
  costSource: CostSource.Api,
};

const stateOf = (files: {
  readonly sources?: readonly string[];
  readonly digests?: readonly string[];
  readonly count?: number;
  readonly bytes?: number;
}) =>
  asFixture<Parameters<typeof fileMessagesOf>[0]>({
    results: {
      c1: {
        callId: "c1",
        tool: "fetch",
        content: "ok",
        files: {
          sources: files.sources ?? ["s1"],
          digests: files.digests ?? ["d1"],
          count: files.count ?? 1,
          bytes: files.bytes ?? 10,
        },
      },
    },
    usage: [],
    from: { usage: 0 },
    flowPath: ["wf", "agent"],
    fileTally: { count: 0, bytes: 0 },
    fileTranscripts: {},
    piiTokens: {},
    piiValues: [],
    piiKey: "k",
  });

describe("collect-files callbacks, spend, logging, and error handling", () => {
  it("passes working beforeModelCall, tallySpend, and onFailedSpend callbacks and collects returned usage", async () => {
    const check = vi.fn();
    const tally = vi.fn((records: readonly UsageRecord[]) => records);
    filePiecesOf.mockImplementationOnce(
      (batch: {
        beforeModelCall: () => void;
        tallySpend: (r: readonly UsageRecord[]) => readonly UsageRecord[];
        onFailedSpend: (r: readonly UsageRecord[]) => void;
      }) => {
        batch.beforeModelCall();
        expect(batch.tallySpend([USAGE])).toEqual([USAGE]);
        batch.onFailedSpend([USAGE]);
        return Promise.resolve({
          pieces: [],
          tokens: {},
          maskedTexts: [],
          usage: [USAGE],
        });
      },
    );

    const deps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: { maxFiles: 10, maxTotalFileSize: 1000 } },
      budgets: { check, tally },
    });
    const out = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      deps,
    );

    expect(check).toHaveBeenCalledTimes(1);
    expect(tally).toHaveBeenCalledWith([USAGE], ["wf", "agent"]);
    expect(out.usage).toEqual([USAGE, USAGE]);
  });

  it("logs ModelFileLimit details with frame context, and tolerates missing frame and missing log", async () => {
    const log = { error: vi.fn() };
    const deps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: { maxFiles: 1, maxTotalFileSize: 5 } },
      budgets: { check: vi.fn(), tally: vi.fn((r: readonly UsageRecord[]) => r) },
      log,
    });
    const frame = testFrame();
    const overCount = await runInFrame(frame, () =>
      fileMessagesOf(
        stateOf({ count: 2, bytes: 1 }),
        [{ callId: "c1", tool: "fetch", args: {} }],
        deps,
      ),
    );
    expect(overCount.messages).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith(
      "tool.files-not-shown",
      'the files of the result of the tool "fetch" are not shown to its model: StepError.ModelFileLimit',
      {
        executionId: frame.execution.executionId,
        tenantId: frame.execution.tenant.tenantId,
        attributes: { tool: "fetch", error: "StepError.ModelFileLimit" },
      },
    );

    // Over bytes with no frame and no log does not throw
    const noLogDeps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: { maxFiles: 5, maxTotalFileSize: 5 } },
      budgets: { check: vi.fn(), tally: vi.fn((r: readonly UsageRecord[]) => r) },
    });
    const overBytes = await fileMessagesOf(
      stateOf({ count: 1, bytes: 10 }),
      [{ callId: "c1", tool: "fetch", args: {} }],
      noLogDeps,
    );
    expect(overBytes.messages).toHaveLength(1);
  });

  it("tallies failed usage only when non-empty, handles PiiError.Refused, and keeps not-shown message uncached without policies", async () => {
    const tally = vi.fn((r: readonly UsageRecord[]) => r);
    const deps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: { maxFiles: 10, maxTotalFileSize: 1000 } },
      budgets: { check: vi.fn(), tally },
      log: { error: vi.fn() },
    });

    filePiecesOf.mockRejectedValueOnce(new AnswerUnreadError([], new Error("empty-spend")));
    const emptyOut = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      deps,
    );
    expect(tally).not.toHaveBeenCalled();
    expect(emptyOut.piiMasked).toEqual({});

    filePiecesOf.mockRejectedValueOnce(new AnswerUnreadError([USAGE], new Error("paid")));
    const paidOut = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      deps,
    );
    expect(tally).toHaveBeenCalledWith([USAGE], ["wf", "agent"]);
    expect(paidOut.usage).toEqual([USAGE]);

    filePiecesOf.mockRejectedValueOnce(
      new PiiError.Refused({ piiKind: "card", refusal: "blocked", usage: [] }),
    );
    const refusedOut = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      deps,
    );
    expect(refusedOut.messages).toHaveLength(1);
  });

  it("does not cache masked texts when there are no policies, and caches not-shown messages when policies are present", async () => {
    const baseDeps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: { maxFiles: 10, maxTotalFileSize: 1000 } },
      budgets: { check: vi.fn(), tally: vi.fn((r: readonly UsageRecord[]) => r) },
      log: { error: vi.fn() },
    });

    filePiecesOf.mockResolvedValueOnce({
      pieces: [],
      tokens: {},
      maskedTexts: ["masked-text"],
      usage: [],
    });
    const noPolicy = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      baseDeps,
    );
    expect(noPolicy.piiMasked).toEqual({});
    expect(noPolicy.tally).toEqual({ count: 1, bytes: 10 });
    expect(noPolicy.seen).toHaveLength(1);
    expect(JSON.stringify(noPolicy.messages[0]?.content ?? "")).not.toContain("not shown");

    filePiecesOf.mockResolvedValueOnce({
      pieces: [],
      tokens: {},
      maskedTexts: [],
      usage: [],
    });
    const noSettingsDeps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      agent: { name: "alpha" },
      fileRuntime: { settings: undefined },
      budgets: { check: vi.fn(), tally: vi.fn((r: readonly UsageRecord[]) => r) },
      log: { error: vi.fn() },
    });
    const noSettings = await fileMessagesOf(
      stateOf({ count: 5, bytes: 500 }),
      [{ callId: "c1", tool: "fetch", args: {} }],
      noSettingsDeps,
    );
    expect(noSettings.seen).toHaveLength(1);

    const { PiiPolicySet } = await import("../../src/pii/policy-set.js");
    const { runtimePolicyOf } = await import("../../src/pii/runtime-policy.js");
    const { PiiKind } = await import("../../src/index.js");
    const policy = runtimePolicyOf({
      meta: { name: "mask-emails", rules: [PiiKind.Email.mask()], deps: [] },
      instance: {},
      key: "k",
    });
    const policyDeps = asFixture<Parameters<typeof fileMessagesOf>[2]>({
      ...baseDeps,
      pii: new PiiPolicySet([policy], "k"),
    });
    filePiecesOf.mockRejectedValueOnce(new AnswerUnreadError([], new Error("boom")));
    const withPolicy = await fileMessagesOf(
      stateOf({}),
      [{ callId: "c1", tool: "fetch", args: {} }],
      policyDeps,
    );
    const keys = Object.keys(withPolicy.piiMasked);
    expect(keys).toHaveLength(1);
    const key = keys[0];
    expect(key === undefined ? undefined : withPolicy.piiMasked[key]).toContain("fetch");
  });
});
