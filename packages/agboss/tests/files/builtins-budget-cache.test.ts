/**
 * #899 AC5 (the 0.1.4 delta): the built-in redactor's second look (`verifyRedaction`) is counted in the
 * budgets and kept apart in the cache — the budget is checked before the second call, both calls are billed
 * under `files:redactor`, and an unverified copy is never reused for an agent that asks for verification.
 */
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { BudgetScope } from "../../src/budgets/budget.js";
import { LimitError, PiiError } from "../../src/core/error-families/limit-errors.js";
import { BudgetMeter } from "../../src/budgets/execution-budgets.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { VirtualClock } from "../../src/testing/index.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { sha256Of, type FileContent } from "../../src/files/file-bytes.js";
import {
  FileRedactor,
  ModelImageRedactor,
  type RedactionSite,
} from "../../src/files/file-redactor.js";
import { fileRuntimeOf } from "../../src/files/file-runtime.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { FileView, ModelFiles } from "../../src/files/model-files.js";
import { redactedKeyOf, redactedViewOf } from "../../src/files/redacted-view.js";
import { REDACTOR_VERIFY_SYSTEM } from "../../src/files/redactor-prompts.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import {
  batchOf,
  maskOf,
  png,
  runtimeOf as viewRuntimeOf,
} from "./mutation-b-redacted-view.fixture.js";

const REGION = '{"regions":[{"target":"card-number","x":0.1,"y":0.1,"w":0.2,"h":0.2}]}';
const NONE = '{"regions":[]}';

const modelSettings = {
  model: "test/redactor",
  temperature: 0,
  maxTokens: 100,
  thinking: "default" as const,
  cache: true,
  timeout: seconds(1),
  maxRetries: 0,
  price: { inputPerMillion: usd(1), outputPerMillion: usd(1) },
};

const filesOf = (verifyRedaction: boolean) =>
  resolvedFilesOf({
    agent: ModelFiles.of({ views: [FileView.Redacted], verifyRedaction }).options,
    defaults: undefined,
    limits: DEFAULT_FILE_LIMITS,
    hasPiiPolicy: true,
  });

async function imageOf(): Promise<FileContent> {
  const bytes = await sharp({
    create: { width: 200, height: 100, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  return { mediaType: "image/png", bytes, sha256: sha256Of(bytes) };
}

/** A runtime over the built-in redactor whose model answers as told; the model is spied for its calls. */
function builtIn(verifyRedaction: boolean, ...answers: string[]) {
  return builtInSpending(verifyRedaction, 0, ...answers);
}

/** The same, each call spending `inputTokens` tokens (a dollar per million). */
function builtInSpending(verifyRedaction: boolean, inputTokens: number, ...answers: string[]) {
  const model = new FakeListChatModel({ responses: answers });
  if (inputTokens > 0) {
    const answered = model.invoke.bind(model);
    model.invoke = (async (...args: Parameters<typeof answered>) =>
      new AIMessage({
        content: (await answered(...args)).content,
        usage_metadata: { input_tokens: inputTokens, output_tokens: 0, total_tokens: inputTokens },
      })) as typeof model.invoke;
  }
  const invoked = vi.spyOn(model, "invoke");
  const redactor = new ModelImageRedactor();
  const deps = {
    container: {
      get: (token: unknown) => (token === FileRepository ? {} : redactor),
    },
    registry: { fileRedactors: new Map([["reader", { model, settings: modelSettings }]]) },
  } as never;
  const runtime = fileRuntimeOf(deps, {
    name: "reader",
    files: filesOf(verifyRedaction),
    maxResultSize: 1024,
  } as never);
  if (runtime === undefined) throw new Error("no runtime");
  return { runtime, invoked };
}

const PLAN = { targets: [PiiKind.CardNumber], values: [] };

/** Runs `work` in a step's frame. */
const inStep = <T>(work: () => Promise<T>): Promise<T> => runInFrame(testFrame(), work);

/** A site that counts in `spent` and checks with `check`. */
const siteOf = (check: () => void = () => undefined, spent: UsageRecord[] = []) => ({
  tallySpend: (records: readonly UsageRecord[]) => void spent.push(...records),
  beforeModelCall: check,
  refuseFound: () => Promise.resolve(),
});

describe("AC5: verifyRedaction and the budgets", () => {
  it("verifyRedaction checks the budget once, before pass 2, and bills both calls under files:redactor", async () => {
    const { runtime, invoked } = builtIn(true, REGION, NONE);
    const checks: number[] = [];
    const spent: UsageRecord[] = [];

    await inStep(async () =>
      runtime.redact(
        await imageOf(),
        PLAN,
        siteOf(() => void checks.push(invoked.mock.calls.length), spent),
      ),
    );

    expect(checks).toEqual([1]);
    expect(invoked).toHaveBeenCalledTimes(2);
    expect(spent.map((record) => record.caller)).toEqual(["files:redactor", "files:redactor"]);
  });

  it("the key tells a verified copy from a single-pass one, and names the verification prompt by its text", () => {
    const model = filesOf(true).redactionModel;

    expect(builtIn(false, NONE).runtime.redactorKey()).toBe(
      `ModelImageRedactor:${model}:verify=false`,
    );
    expect(builtIn(true, NONE).runtime.redactorKey()).toBe(
      `ModelImageRedactor:${model}:verify=true:prompt=${sha256Of(Buffer.from(REDACTOR_VERIFY_SYSTEM)).slice(0, 12)}`,
    );
  });

  it("a budget the first call already crossed stops the second call: its spend is counted before the check", async () => {
    const { runtime, invoked } = builtInSpending(true, 2_000_000, REGION, NONE);
    const spent: UsageRecord[] = [];
    const meter = new BudgetMeter(
      [
        {
          budget: { name: "execution-budget" },
          scope: BudgetScope.Execution,
          key: "e-1",
          maxSpend: 1,
        },
      ],
      new InMemoryCostLedgerRepository(),
      new VirtualClock(new Date("2026-12-23T12:00:00.000Z")),
      0,
    );

    const error = await inStep(async () =>
      runtime
        .redact(await imageOf(), PLAN, {
          ...siteOf(() => {
            meter.check(0, ["reader"]);
          }),
          tallySpend: (records) => void spent.push(...meter.tally(records)),
        })
        .catch((thrown: unknown) => thrown),
    );

    expect(error).toBeInstanceOf(LimitError.Budget);
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(spent.map((record) => record.caller)).toEqual(["files:redactor"]);
  });

  it("without verification the budget is not asked again: one call", async () => {
    const { runtime, invoked } = builtIn(false, REGION);
    const checks = vi.fn();

    await inStep(async () => runtime.redact(await imageOf(), PLAN, siteOf(checks)));

    expect(checks).not.toHaveBeenCalled();
    expect(invoked).toHaveBeenCalledTimes(1);
  });

  it("a project's own redactor keeps its key: it does not verify, so its copies are not split", () => {
    class Own extends FileRedactor {
      supports = () => true;
      redact = () => Promise.reject(new Error("unused"));
    }
    const deps = { container: { get: () => new Own() }, registry: {} } as never;
    const runtime = fileRuntimeOf(deps, {
      name: "reader",
      files: filesOf(true),
      maxResultSize: 1024,
    } as never);

    expect(runtime?.redactorKey()).toBe(`Own:${filesOf(true).redactionModel}`);
  });
});

describe("AC5: the redacted view hands the redactor its batch, and keys the copy by the redactor", () => {
  it("the budget check and the count are the batch's; the block rules are asked of each kind found", async () => {
    const file = png();
    const seen: RedactionSite[] = [];
    const runtime = viewRuntimeOf({
      redact: (_file, _plan, site) => {
        seen.push(site);
        return Promise.resolve({ file, found: [] });
      },
    });
    const refusal = new PiiError.Refused({ piiKind: "card-number", refusal: "No." });
    const batch = batchOf(runtime, maskOf({ refusal }));

    await redactedViewOf(batch, file, "h");

    expect(seen).toHaveLength(1);
    expect(seen[0]?.beforeModelCall).toBe(batch.beforeModelCall);
    expect(seen[0]?.tallySpend).toBe(batch.tallySpend);
    await expect(seen[0]?.refuseFound([PiiKind.CardNumber])).rejects.toBe(refusal);
    await expect(seen[0]?.refuseFound([])).resolves.toBeUndefined();
  });

  it("the copy's cache key follows the redactor's: a verified key and a single-pass key are two entries", () => {
    const content = png();
    const mask = maskOf();
    const keyOf = (verify: boolean) =>
      redactedKeyOf(
        batchOf(
          { ...viewRuntimeOf(), redactorKey: builtIn(verify, NONE).runtime.redactorKey },
          mask,
        ),
        content,
        mask,
      );

    expect(keyOf(true)).not.toBe(keyOf(false));
    expect(keyOf(true)).toContain(":verify=true:");
    expect(keyOf(false)).toContain(":verify=false:");
  });
});
