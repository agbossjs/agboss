/**
 * Review 0.1.4: what masking the headings and names of files for a guardrail cost is told to the step once when a
 * later masking, or the guardrail itself, fails.
 */
import { describe, expect, it } from "vitest";
import { Nested, Text } from "../../src/dto/index.js";
import { schemaOf } from "../../src/dto/schema.js";
import { FileDto } from "../../src/dto/standard/file.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { guardedFilesOf } from "../../src/files/guarded-files.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { taskFilesOf } from "../../src/files/tool-files.js";
import type { FileRuntime } from "../../src/files/visit-files.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { argsDigestOf } from "../../src/graph/agent-loop/move-entries.js";
import { PreparedFrom } from "../../src/graph/agent-loop/state.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { kilobytes, megabytes, seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { PDF_BYTES, inline } from "./reader.factory.js";
import { NO_REDACTION } from "./runtime-parts.js";

class ScanQueryDto {
  @Text({ prompt: "which scan" })
  name!: string;
}

class ScanResultDto {
  @Nested(FileDto, { prompt: "the scan" })
  file!: FileDto;
}

const usageOf = (caller: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(0.125),
  costSource: CostSource.Tool,
});

const down = new Error("down");

/** What a step is told while `work` runs, and what `work` threw. */
async function failed(work: () => Promise<unknown>) {
  const told: string[] = [];
  const services = { reportUsage: (record: UsageRecord) => void told.push(record.caller) };
  const error: unknown = await runInFrame({ ...testFrame(), services }, work).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return { told, error };
}

/** An agent that reads the files of its tools' results, guarded by one guardrail that decides with `decide`. */
function guardedAgent(decide: () => Promise<unknown>) {
  const settings = resolvedFilesOf({
    agent: ModelFiles.of({}).options,
    defaults: undefined,
    limits: DEFAULT_FILE_LIMITS,
    hasPiiPolicy: false,
  });
  const fileRuntime: FileRuntime = {
    agent: "the-agent",
    settings: {
      ...settings,
      sources: [FileSource.ToolResults],
      views: [FileView.Original],
      guardToolResultFiles: true,
    },
    maxResultSize: kilobytes(8),
    ...NO_REDACTION,
    transcriberKey: () => "t",
    transcribe: () => Promise.reject(new Error("no transcription")),
    context: () => ({
      store: new InMemoryFileRepository(new InMemoryDatabase()),
      tenantId: "t",
      ownerId: "o",
      signal: new AbortController().signal,
      clock: new VirtualClock(),
      transport: () => Promise.reject(new Error("no network")),
      allowedOrigins: [],
      fetchTimeout: seconds(1),
      maxFileSize: megabytes(1),
    }),
  };
  let asked = 0;
  const policy = {
    name: "paid-pii-policy",
    key: "k",
    meta: { name: "paid-pii-policy", rules: [] },
    actions: new Map(),
    find: () => {
      asked += 1;
      return Promise.resolve({ findings: [], usage: [usageOf(`pii:${String(asked)}`)] });
    },
    findNow: () => [],
    refusalOf: () => Promise.resolve(undefined),
  };
  const guardrail = { guardrail: { name: "g" }, decide, refusal: () => Promise.resolve("no") };
  return {
    agent: { name: "the-agent", maxResultSize: kilobytes(8) },
    budgets: {
      check: () => undefined,
      tally: (records: readonly UsageRecord[]) => records,
      exhausted: new AbortController().signal,
    },
    fileRuntime,
    pii: new PiiPolicySet([policy] as never, "field-key"),
    guardrails: [guardrail],
  } as never;
}

/** The files of one tool call's result, read and guarded. */
const toolFiles = (decide: () => Promise<unknown>) => () => {
  const tool = {
    name: "scan-tool",
    description: "scans",
    timeout: seconds(1),
    input: schemaOf(ScanQueryDto),
    output: schemaOf(ScanResultDto),
    invoke: () => Promise.reject(new Error("not run")),
  };
  const prepared = {
    kind: "ready" as const,
    args: {},
    shown: {},
    from: PreparedFrom.Model,
    tool: "scan-tool",
    argsDigest: argsDigestOf({}),
  };
  const task = { callId: "c1", tool: "scan-tool", args: {}, runId: "r1", prepared };
  const file = inline(PDF_BYTES, "application/pdf", "a.pdf");
  return taskFilesOf(guardedAgent(decide), tool, task, { kind: "ok", value: { file } });
};

describe("the masking of a guarded file's heading and name", () => {
  it("what the maskings before the one that fails cost is told once", async () => {
    let asked = 0;
    const mask = {
      known: {},
      mask: (text: string) => {
        asked += 1;
        return asked === 2
          ? Promise.reject(down)
          : Promise.resolve({ text, tokens: {}, usage: [usageOf(`pii:${String(asked)}`)] });
      },
    };
    const content = {
      mediaType: "application/pdf",
      filename: "a.pdf",
      sha256: "s",
      bytes: PDF_BYTES,
    };

    const { told, error } = await failed(() =>
      guardedFilesOf([{ content, heading: "H" }], kilobytes(8), mask as never),
    );

    expect(error).toBe(down);
    expect(told).toEqual(["pii:1"]);
  });

  it("all of it is told once when the guardrail of a tool's file cannot decide", async () => {
    const passed = await toolFiles(() => Promise.resolve({ isBlocked: false, probability: 0 }))();
    const callers = passed.usage.map((record) => record.caller);

    const { told, error } = await failed(toolFiles(() => Promise.reject(down)));

    expect(error).toBe(down);
    expect(callers.length).toBeGreaterThan(0);
    expect(told).toEqual(callers);
  });
});
