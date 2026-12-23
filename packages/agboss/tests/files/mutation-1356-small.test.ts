/**
 * #1356 (files-pii mutation shard): the small rules left — what a history record says of a finish that has none, a
 * redacted copy kept under a digest it no longer has, the schema's pool, the policy a workflow declares and
 * where its start is.
 */
import { describe, expect, it, vi } from "vitest";
import { finishPartOf } from "../../src/app/history-finish.js";
import { FileUnavailableReason } from "../../src/files/file-errors.js";
import { DEFAULT_FILE_LIMITS, FilePolicy } from "../../src/files/file-policy.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { AgentFilesSchema } from "../../src/files/files-schema.js";
import { redactedKeyOf, redactedViewOf } from "../../src/files/redacted-view.js";
import { declaredFilePolicyOf, workflowOfStart } from "../../src/files/workflow-file-policy.js";
import { sha256Of } from "../../src/files/file-bytes.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { Workflow, WorkflowStart, WorkflowFinish } from "../../src/index.js";
import { Ttl, days } from "../../src/units/index.js";
import { DTO_PROTOTYPE } from "../../src/dto/metadata.js";
import { pickingMapper } from "../../src/files/answer-files.js";
import { PNG_BYTES } from "./reader.factory.js";
import { onStart } from "../helpers/flow.js";
import { WorkflowFinishTextDto } from "../../src/dto/index.js";
import { batchOf, maskOf, png, runtimeOf } from "./mutation-b-redacted-view.fixture.js";
import { seconds } from "../../src/units/index.js";

vi.mock("../../src/flow/runtime/workflow-keys.js", async (original) => ({
  ...(await original<typeof import("../../src/flow/runtime/workflow-keys.js")>()),
  nodeRecordIn: (_deps: unknown, name: string) => ({ recordOf: name }),
}));

describe("#1356: what a history record says of a finish", () => {
  const deps = {
    graph: {
      nodes: new Map([
        [
          "f",
          {
            declaration: {
              kind: ComponentKind.WorkflowFinish,
              options: {
                output: class Out {
                  readonly x = 1;
                },
              },
            },
          },
        ],
      ]),
    },
  } as never;

  it("nothing while there is none, the finish's record and its stored output when there is", () => {
    const base = { start: "s", startInput: {}, contexts: {} };

    expect(
      finishPartOf(deps, { ...base, finish: "", output: { a: 1 } } as never, "default"),
    ).toEqual({});
    expect(
      finishPartOf(deps, { ...base, finish: "f", output: { a: 1 } } as never, "default"),
    ).toEqual({
      finish: { recordOf: "f" },
      output: { a: 1 },
    });
  });
});

describe("#1356: a redacted copy kept under a digest it no longer has", () => {
  it("is unavailable by its digest, never shown", async () => {
    const mask = maskOf();
    const batch = batchOf(runtimeOf(), mask);
    const content = png();
    const planted = Buffer.concat([PNG_BYTES, Buffer.from("-other")]);
    const entry = JSON.stringify({
      mediaType: "image/png",
      sha256: sha256Of(PNG_BYTES),
      inline: planted.toString("base64"),
    });
    const cached = batchOf(runtimeOf(), mask, { [redactedKeyOf(batch, content, mask)]: entry });

    const error = await redactedViewOf(cached, content, "### card").then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toMatchObject({
      code: "files.unavailable",
      reason: FileUnavailableReason.DigestMismatch,
    });
  });
});

describe("#1356: the files of an agent, resolved and parsed", () => {
  const limits = { ...DEFAULT_FILE_LIMITS, fetchPool: { maxConcurrent: 3, maxQueuedPerOwner: 2 } };
  const resolve = (over: typeof limits | typeof DEFAULT_FILE_LIMITS) =>
    resolvedFilesOf({ agent: {}, defaults: undefined, limits: over, hasPiiPolicy: false });

  it("the policy's own pool is carried, and absent when it has none", () => {
    expect(resolve(limits).fetchPool).toEqual({ maxConcurrent: 3, maxQueuedPerOwner: 2 });
    expect("fetchPool" in resolve(DEFAULT_FILE_LIMITS)).toBe(false);
  });

  it("the schema keeps the pool's four fields, and none of what is no field", () => {
    const resolved = resolve({
      ...limits,
      fetchPool: {
        maxConcurrent: 3,
        maxConcurrentPerTenant: 2,
        maxConcurrentPerOwner: 1,
        maxQueuedPerOwner: 2,
      },
    });

    expect(AgentFilesSchema.parse(resolved)).toEqual(resolved);
    expect(
      AgentFilesSchema.safeParse({ ...resolved, fetchPool: { maxConcurrent: "3" } }).success,
    ).toBe(false);
  });
});

describe("#1356: where a workflow's policy and start are read", () => {
  @FilePolicy({ ttl: Ttl.Forever })
  class Declared {}
  @WorkflowStart({ name: "pol-start", description: "s", input: WorkflowFinishTextDto })
  class PolStart {}
  @WorkflowStart({ name: "other-start", description: "s", input: WorkflowFinishTextDto })
  class OtherStart {}
  @WorkflowFinish({ name: "pol-finish", description: "f", output: WorkflowFinishTextDto })
  class PolFinish {}
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name: "pol-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(PolStart).toFinish(PolFinish)],
    filePolicy: Declared,
  })
  class PolWorkflow {}
  class NotAWorkflow {
    readonly none = true;
  }

  it("the policy a workflow declares; none for a class that declares none, and for no class", () => {
    expect(declaredFilePolicyOf(PolWorkflow)).toBe(Declared);
    expect(declaredFilePolicyOf(undefined)).toBeUndefined();
    expect(declaredFilePolicyOf(NotAWorkflow)).toBeUndefined();
    expect(declaredFilePolicyOf(PolStart)).toBeUndefined();
  });

  it("the workflow whose flow holds a start; none when no workflow does", () => {
    expect(workflowOfStart(PolStart, [PolWorkflow])).toBe(PolWorkflow);
    expect(workflowOfStart(OtherStart, [PolWorkflow])).toBeUndefined();
    expect(workflowOfStart(PolStart, [])).toBeUndefined();
    expect(workflowOfStart(PolStart, [NotAWorkflow as never, PolWorkflow])).toBe(PolWorkflow);
  });
});

describe("#1356: an answer's file is exactly { file: n }", () => {
  it("a hydrated record whose own key is another, with a `file` up its prototype, is no pick", () => {
    const withFileUp = Object.assign(Object.create({ file: 1, [DTO_PROTOTYPE]: true }) as object, {
      other: 2,
    });
    const picker = { pick: () => ({ kind: "file", file: {} }) } as never;

    expect(() => pickingMapper(picker)(withFileUp)).toThrow(
      'a file in the answer is given as { "file": <number> } — the number of one of the files you were shown',
    );
  });
});
