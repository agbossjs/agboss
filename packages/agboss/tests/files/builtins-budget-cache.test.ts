/**
 * #899 AC5 (the 0.1.4 delta): the built-in redactor's second look (`verifyRedaction`) is counted in the
 * budgets and kept apart in the cache — the budget is checked before the second call, both calls are billed
 * under `files:redactor`, and an unverified copy is never reused for an agent that asks for verification.
 */
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { sha256Of, type FileContent } from "../../src/files/file-bytes.js";
import { FileRedactor, ModelImageRedactor } from "../../src/files/file-redactor.js";
import { fileRuntimeOf } from "../../src/files/file-runtime.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { FileView, ModelFiles } from "../../src/files/model-files.js";
import { redactedKeyOf, redactedViewOf } from "../../src/files/redacted-view.js";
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
  const model = new FakeListChatModel({ responses: answers });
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

/** Runs `work` in a frame that collects what is reported to the execution's spend. */
async function reporting<T>(work: () => Promise<T>): Promise<{ result: T; reported: UsageRecord[] }> {
  const reported: UsageRecord[] = [];
  const frame = testFrame();
  const result = await runInFrame(
    { ...frame, services: { ...frame.services, reportUsage: (record) => reported.push(record) } },
    work,
  );
  return { result, reported };
}

describe("AC5: verifyRedaction and the budgets", () => {
  it("verifyRedaction checks budget before pass 2, bills both calls under files:redactor, and separates verified vs single-pass cache keys", async () => {
    const { runtime, invoked } = builtIn(true, REGION, NONE);
    const checks: number[] = [];

    const { result } = await reporting(async () =>
      runtime.redact(await imageOf(), PLAN, () => checks.push(invoked.mock.calls.length)),
    );

    // the check ran once, after the first call and before the second
    expect(checks).toEqual([1]);
    expect(invoked).toHaveBeenCalledTimes(2);
    expect(result.usages?.map((record) => record.caller)).toEqual([
      "files:redactor",
      "files:redactor",
    ]);
    const single = builtIn(false, REGION);
    const verified = builtIn(true, REGION, NONE);
    expect(single.runtime.redactorKey()).toBe(
      `ModelImageRedactor:${filesOf(false).redactionModel}:verify=false`,
    );
    expect(verified.runtime.redactorKey()).toBe(
      `ModelImageRedactor:${filesOf(true).redactionModel}:verify=true`,
    );
  });

  it("a budget that is gone after pass 1 aborts before pass 2, and the first call is still billed", async () => {
    const { runtime, invoked } = builtIn(true, REGION, NONE);
    const gone = new Error("budget exhausted");

    const { result, reported } = await reporting(async () =>
      runtime
        .redact(await imageOf(), PLAN, () => {
          throw gone;
        })
        .catch((thrown: unknown) => thrown),
    );

    expect(result).toBe(gone);
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(reported.map((record) => record.caller)).toEqual(["files:redactor"]);
  });

  it("without verification the budget is not asked again: one call, no `usages`", async () => {
    const { runtime, invoked } = builtIn(false, REGION);
    const checks = vi.fn();

    const { result } = await reporting(async () => runtime.redact(await imageOf(), PLAN, checks));

    expect(checks).not.toHaveBeenCalled();
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(result.usages).toBeUndefined();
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

describe("AC5: the redacted view carries every call's spend and keys the copy by the redactor", () => {
  it("both usages of a verified redaction are the view's spend; one usage is one", async () => {
    const first = { caller: "files:redactor", model: "a" } as unknown as UsageRecord;
    const second = { caller: "files:redactor", model: "b" } as unknown as UsageRecord;
    const file = png();
    const verified = viewRuntimeOf({
      redact: () =>
        Promise.resolve({ file, found: [], usage: first, usages: [first, second] }),
    });
    const plain = viewRuntimeOf({
      redact: () => Promise.resolve({ file, found: [], usage: first }),
    });

    const two = await redactedViewOf(batchOf(verified, maskOf()), file, "h");
    const one = await redactedViewOf(batchOf(plain, maskOf()), file, "h");

    expect(two.usage).toEqual([first, second]);
    expect(one.usage).toEqual([first]);
  });

  it("the budget check handed to the redactor is the batch's", async () => {
    const file = png();
    const seen: (() => void)[] = [];
    const runtime = viewRuntimeOf({
      redact: (_file, _plan, before) => {
        seen.push(before);
        return Promise.resolve({ file, found: [] });
      },
    });
    const check = vi.fn();

    await redactedViewOf(batchOf(runtime, maskOf(), {}, check), file, "h");

    expect(seen).toEqual([check]);
  });

  it("the copy's cache key follows the redactor's: a verified key and a single-pass key are two entries", () => {
    const content = png();
    const mask = maskOf();
    const keyOf = (verify: boolean) =>
      redactedKeyOf(
        batchOf({ ...viewRuntimeOf(), redactorKey: builtIn(verify, NONE).runtime.redactorKey }, mask),
        content,
        mask,
      );

    expect(keyOf(true)).not.toBe(keyOf(false));
    expect(keyOf(true)).toContain(":verify=true:");
    expect(keyOf(false)).toContain(":verify=false:");
  });
});
