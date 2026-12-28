import { describe, expect, it, vi } from "vitest";

import { Application } from "../../../src/application/application.js";
import { ProfileError } from "../../../src/config/profile-error.js";
import { FileDto } from "../../../src/dto/standard/file.js";
import { Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import { FilePolicy } from "../../../src/files/file-policy.js";
import {
  FileSource,
  FileView,
  ModelFiles,
  type ModelFilesOptions,
} from "../../../src/files/model-files.js";
import {
  Agent,
  inline as inlinePrompt,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { REFUSED_FILENAME } from "../../../src/testing/fuzz/file-values.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";
import { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import { runPath } from "../../../src/testing/fuzz/path-run.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

import { defined } from "../../../src/testing/defined.js";
import { days, hours, kilobytes, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { Window5Memory } from "../../helpers/window-memory.js";
import { BundleDto, readerApplication } from "../../files/reader.factory.js";
import { ProfileApplication } from "../fixtures/profile-app/profile.application.js";
import {
  optionalFiles,
  RecordAction,
  returnedFiles,
} from "../chaos/fixtures/chaos-files.application.js";
import {
  ChainedApplication,
  CrossedApplication,
  RoutedApplication,
  TypeRouter,
} from "./fixtures/routed-files.application.js";

/** #1625: a generated file is one its agent takes; one it refuses is a case of its own, and the refusal is what it expects. */

const fuzzed = async (options: ModelFilesOptions, seed = 1) => {
  const { Application } = readerApplication({ files: ModelFiles.of(options) });
  const report = await fuzzWorkflowPaths(Application, { seed, throwOnViolation: false });
  return { report, paths: defined(report.workflows[0]).paths };
};

describe("the files a path is given", () => {
  it.each([
    ["a PDF and a CSV as they are", [FileView.Original], ["application/pdf", "text/csv"]],
    ["an image, its redacted copy", [FileView.Redacted], ["image/png"]],
    ["an image, transcribed", [FileView.Transcription], ["image/jpeg"]],
  ])("are of the types the agent takes: %s", async (_, views, allowedMediaTypes) => {
    for (const seed of [1, 2, 3]) {
      const { report, paths } = await fuzzed({ views, allowedMediaTypes }, seed);

      expect(report.violations).toEqual([]);
      expect(paths.filter((path) => path.refusedFile === undefined)).not.toEqual([]);
      for (const path of paths)
        expect(path.errorCode).toBe(
          path.refusedFile === undefined ? undefined : "step.model-file-limit",
        );
    }
  });

  it.each([
    ...["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain"],
    ...["application/json", "audio/mpeg", "audio/wav", "audio/ogg", "audio/flac", "audio/aac"],
    ...["audio/mp4", "video/mp4", "video/quicktime", "video/webm", "video/x-matroska"],
    "image/x-of-the-project",
  ])("hold what their type says: %s", async (mediaType) => {
    const { report } = await fuzzed({
      views: [FileView.Transcription],
      allowedMediaTypes: [mediaType],
    });

    expect(report.violations).toEqual([]);
  });

  it("are no more than the agent takes at once, though the DTO allows more", async () => {
    const { report } = await fuzzed({
      views: [FileView.Original],
      allowedMediaTypes: ["text/csv"],
      maxFiles: 1,
    });

    expect(report.violations).toEqual([]);
  });

  it("one of a type the agent refuses and one over its size are cases of their own, told as such", async () => {
    const { paths } = await fuzzed({
      views: [FileView.Original],
      allowedMediaTypes: ["text/csv"],
      maxFileSize: kilobytes(1),
    });

    expect(paths.map((path) => [path.refusedFile, path.status])).toEqual([
      [undefined, "finished"],
      ["media-type", "failed"],
      ["max-file-size", "failed"],
    ]);
    expect(paths.map((path) => path.pathIndex)).toEqual([0, 1, 2]);
  });

  it("a workflow whose agents take no file has no such case", async () => {
    const { Application } = readerApplication({});
    const { workflows } = await fuzzWorkflowPaths(Application, {
      seed: 1,
      throwOnViolation: false,
    });

    expect(defined(workflows[0]).paths.every((path) => path.refusedFile === undefined)).toBe(true);
  });

  it("the cases of a refusal stay within maxPathsPerWorkflow", async () => {
    const { Application } = readerApplication({
      files: ModelFiles.of({ views: [FileView.Original], allowedMediaTypes: ["text/csv"] }),
    });
    const run = (maxPathsPerWorkflow: number) =>
      fuzzWorkflowPaths(Application, { seed: 1, maxPathsPerWorkflow });

    expect((await run(1)).totalPathsRun).toBe(1);
    expect((await run(2)).totalPathsRun).toBe(2);
  });

  it("a route takes files of the type its own agent reads, though the DTO is the other route's too", async () => {
    const { violations, workflows } = await fuzzWorkflowPaths(RoutedApplication, {
      seed: 1,
      throwOnViolation: false,
    });
    const paths = defined(workflows[0]).paths.filter((path) => path.refusedFile === undefined);

    expect(violations).toEqual([]);
    expect(paths.map((path) => path.status)).toEqual(["finished", "finished"]);
    expect(paths.map((path) => path.pathIndex)).toEqual([0, 1]);
    expect(paths.map((path) => path.visitedNodes[2]).sort()).toEqual([
      "routed-csv-agent",
      "routed-pdf-agent",
    ]);
  });

  it("an agent of two DTOs gets both of its type, also when each DTO has another reader", async () => {
    const { violations, workflows } = await fuzzWorkflowPaths(CrossedApplication, {
      seed: 1,
      throwOnViolation: false,
    });

    expect(violations).toEqual([]);
    expect(defined(workflows[0]).uncoveredEdges).toEqual([]);
  });

  it.each([
    ["the file it was shown", returnedFiles],
    ["that file or none, when it was shown none", optionalFiles],
  ])("an agent that answers with a file gives %s (#1873)", async (_, { application }) => {
    for (const seed of [1, 2, 3]) {
      const report = await fuzzWorkflowPaths(application, {
        seed,
        // more paths than the values of the start have, whether or not coverage needs them
        maxPathsPerWorkflow: 12,
        realComponents: [RecordAction],
        throwOnViolation: false,
      });

      expect(report.violations).toEqual([]);
      expect(defined(report.workflows[0]).pathsRun).toBe(12);
    }
  });

  it("a path through two agents no file suits both of is a violation", async () => {
    const { violations } = await fuzzWorkflowPaths(ChainedApplication, {
      seed: 1,
      maxPathsPerWorkflow: 1,
      requireFullEdgeCoverage: false,
      throwOnViolation: false,
    });

    expect(violations).toMatchObject([{ code: "fuzz.unexpected-runtime-error", pathIndex: 0 }]);
    expect(violations[0]?.message).toContain("step.model-file-limit");
  });

  it("with real components the last two paths of the limit are the cases of a refusal", async () => {
    const run = async (maxPathsPerWorkflow: number) => {
      const { workflows } = await fuzzWorkflowPaths(RoutedApplication, {
        seed: 1,
        maxPathsPerWorkflow,
        realComponents: [TypeRouter],
      });
      return defined(workflows[0]).paths.map((path) => path.refusedFile);
    };

    expect(await run(5)).toEqual([undefined, undefined, undefined, "media-type", "max-file-size"]);
    expect(await run(1)).toEqual([undefined]);
  });

  it("an edge that has to be covered comes before the cases of a refusal", async () => {
    const { workflows } = await fuzzWorkflowPaths(RoutedApplication, {
      seed: 1,
      maxPathsPerWorkflow: 2,
      realComponents: [InMemoryFileRepository],
      requireFullEdgeCoverage: true,
    });
    const { paths, uncoveredEdges } = defined(workflows[0]);

    expect(uncoveredEdges).toEqual([]);
    expect(paths.map((path) => path.refusedFile)).toEqual([undefined, undefined]);
  });

  it("refusal cases ignore caller dtoExamples so the refused file is used", async () => {
    const { Application } = readerApplication({
      files: ModelFiles.of({
        views: [FileView.Original],
        allowedMediaTypes: ["text/csv"],
        maxFileSize: kilobytes(1),
      }),
    });
    const { assembled } = await TestEnvironment.of(Application);
    const bundleDto = defined(assembled.workflows[0]).graph.dtos.get("BundleDto");
    const valid = FileDto.fromBytes(Buffer.from("a,b"), {
      mediaType: "text/csv",
      filename: "ok.csv",
    });
    const dtoExamples =
      bundleDto === undefined
        ? new Map()
        : new Map([
            [
              bundleDto,
              [
                { document: valid, note: "a" },
                { document: valid, note: "b" },
                { document: valid, note: "c" },
              ],
            ],
          ]);
    const report = await fuzzWorkflowPaths(Application, {
      seed: 1,
      dtoExamples,
      throwOnViolation: false,
    });
    const paths = defined(report.workflows[0]).paths;
    expect(report.violations).toEqual([]);
    expect(paths.map((p) => [p.refusedFile, p.status])).toEqual([
      [undefined, "finished"],
      ["media-type", "failed"],
      ["max-file-size", "failed"],
    ]);
  });

  it("runPath records a reader agent whose model request contains the refused filename, and ignores non-readers", async () => {
    const { Application } = readerApplication({
      files: ModelFiles.of({
        views: [FileView.Original],
        allowedMediaTypes: ["text/csv"],
      }),
    });
    const { assembled } = await TestEnvironment.of(Application);
    const graph = defined(assembled.workflows[0]).graph;
    const start = defined(graph.starts[0]);
    const bundleDto = defined(graph.dtos.get("BundleDto"));
    const namedRefused = FileDto.fromBytes(Buffer.from("a,b"), {
      mediaType: "text/csv",
      filename: REFUSED_FILENAME,
    });
    const outcome = await runPath({
      application: Application,
      graph,
      start,
      rng: new FuzzRng(1),
      dto: {
        seed: 1,
        cursor: 0,
        dtoExamples: new Map([[bundleDto, [{ document: namedRefused }]]]),
      },
      orderFor: () => undefined,
      real: new Set(),
      files: { agents: [], turn: 0 },
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.readRefused).toHaveLength(1);
    expect(outcome.readRefused[0]).toMatch(/agent/u);

    const normal = FileDto.fromBytes(Buffer.from("a,b"), {
      mediaType: "text/csv",
      filename: "clean.csv",
    });
    const clean = await runPath({
      application: Application,
      graph,
      start,
      rng: new FuzzRng(1),
      dto: {
        seed: 1,
        cursor: 0,
        dtoExamples: new Map([[bundleDto, [{ document: normal }]]]),
      },
      orderFor: () => undefined,
      real: new Set(),
      files: { agents: [], turn: 0 },
    });
    expect(clean.readRefused).toEqual([]);
  });

  it("forwards profile to TestEnvironment when assembling workflows to fuzz", async () => {
    const spy = vi.spyOn(TestEnvironment, "of");
    try {
      await expect(
        fuzzWorkflowPaths(ProfileApplication, { profile: "nope" }),
      ).rejects.toBeInstanceOf(ProfileError);
      expect(spy).toHaveBeenCalledWith(ProfileApplication, { profile: "nope" });
    } finally {
      spy.mockRestore();
    }
  });

  it("scopes file readers to the workflow being fuzzed, not sibling workflows", async () => {
    @Agent({
      name: "shared-workflow-file-agent",
      description: "Uses each workflow's file defaults",
      prompt: inlinePrompt("Read."),
      model: "local/reader",
      input: { bundle: BundleDto },
      files: ModelFiles.of({ views: [FileView.Original], allowedMediaTypes: ["text/csv"] }),
    })
    class SharedFileAgent {}
    @WorkflowStart({
      name: "sibling-reader-workflow-start",
      description: "Start",
      input: BundleDto,
    })
    class SiblingReaderStart {}
    @WorkflowFinish({
      name: "sibling-reader-workflow-finish",
      description: "Finish",
      output: WorkflowFinishTextDto,
    })
    class SiblingReaderFinish {}
    @FilePolicy({ ttl: hours(24), name: "sibling-file-policy" })
    class SiblingFilePolicy {}
    @Workflow({
      name: "sibling-reader-workflow",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      memory: Window5Memory,
      filePolicy: SiblingFilePolicy,
      flow: [onStart(SiblingReaderStart).toAgent(SharedFileAgent).toFinish(SiblingReaderFinish)],
      defaults: {
        actions: { timeout: seconds(30) },
        models: { maxTokens: 1000, temperature: 0 },
        files: {
          sources: [FileSource.Input],
          views: [FileView.Original],
          allowedMediaTypes: ["text/csv"],
        },
      },
    })
    class SiblingReaderWorkflow {}
    @WorkflowStart({
      name: "sibling-plain-workflow-start",
      description: "Start",
      input: BundleDto,
    })
    class SiblingPlainStart {}
    @WorkflowFinish({
      name: "sibling-plain-workflow-finish",
      description: "Finish",
      output: WorkflowFinishTextDto,
    })
    class SiblingPlainFinish {}
    @Workflow({
      name: "sibling-plain-workflow",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      memory: Window5Memory,
      filePolicy: SiblingFilePolicy,
      flow: [onStart(SiblingPlainStart).toAgent(SharedFileAgent).toFinish(SiblingPlainFinish)],
      defaults: {
        actions: { timeout: seconds(30) },
        models: { maxTokens: 1000, temperature: 0 },
        files: {
          sources: [FileSource.ToolResults],
          views: [FileView.Original],
          allowedMediaTypes: ["text/csv"],
        },
      },
    })
    class SiblingPlainWorkflow {}
    @Application({
      name: "sibling-readers-application",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      workflows: [SiblingReaderWorkflow, SiblingPlainWorkflow],
      providers: [InMemoryFileRepository],
      budgets: TEST_BUDGETS,
    })
    class SiblingReadersApplication {}

    const readerReport = await fuzzWorkflowPaths(SiblingReadersApplication, {
      seed: 1,
      workflows: [SiblingReaderWorkflow],
      throwOnViolation: false,
    });
    expect(defined(readerReport.workflows[0]).paths.map((path) => path.refusedFile)).toEqual([
      undefined,
      "media-type",
      "max-file-size",
    ]);

    const report = await fuzzWorkflowPaths(SiblingReadersApplication, {
      seed: 1,
      workflows: [SiblingPlainWorkflow],
      throwOnViolation: false,
    });
    expect(report.violations).toEqual([]);
    expect(defined(report.workflows[0]).paths).toHaveLength(1);
    expect(defined(report.workflows[0]).paths.every((path) => path.refusedFile === undefined)).toBe(
      true,
    );
  });

  it("runPath records only matching reader agents when multiple model nodes see the refused filename", async () => {
    class NoteOneDto {
      @Text() note!: string;
    }
    class NoteTwoDto {
      @Text() note!: string;
    }
    @Agent({
      name: "non-reader-seen-agent",
      description: "Ignores files",
      prompt: inlinePrompt("Echo."),
      model: "local/reader",
      input: { bundle: BundleDto },
      output: NoteOneDto,
    })
    class NonReaderAgent {}
    @Agent({
      name: "first-reader-agent",
      description: "Reads first",
      prompt: inlinePrompt("Read 1."),
      model: "local/reader",
      input: { bundle: BundleDto, noteOne: NoteOneDto },
      output: NoteTwoDto,
      files: ModelFiles.of({ views: [FileView.Original], allowedMediaTypes: ["text/csv"] }),
    })
    class FirstReaderAgent {}
    @Agent({
      name: "second-reader-agent",
      description: "Reads second",
      prompt: inlinePrompt("Read 2."),
      model: "local/reader",
      input: { bundle: BundleDto, noteTwo: NoteTwoDto },
      files: ModelFiles.of({ views: [FileView.Original], allowedMediaTypes: ["text/csv"] }),
    })
    class SecondReaderAgent {}
    @WorkflowStart({ name: "multi-reader-workflow-start", description: "Start", input: BundleDto })
    class MultiReaderStart {}
    @WorkflowFinish({
      name: "multi-reader-workflow-finish",
      description: "Finish",
      output: WorkflowFinishTextDto,
    })
    class MultiReaderFinish {}
    @FilePolicy({ ttl: hours(24), name: "multi-reader-file-policy" })
    class MultiReaderFilePolicy {}
    @Workflow({
      name: "multi-reader-workflow",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      memory: Window5Memory,
      filePolicy: MultiReaderFilePolicy,
      flow: [
        onStart(MultiReaderStart)
          .toAgent(NonReaderAgent)
          .toAgent(FirstReaderAgent)
          .toAgent(SecondReaderAgent)
          .toFinish(MultiReaderFinish),
      ],
      defaults: { actions: { timeout: seconds(30) }, models: { maxTokens: 1000, temperature: 0 } },
    })
    class MultiReaderWorkflow {}
    @Application({
      name: "multi-reader-application",
      modelProvider: TestModelProvider,
      version: "1.0.0",
      workflows: [MultiReaderWorkflow],
      providers: [InMemoryFileRepository],
      budgets: TEST_BUDGETS,
    })
    class MultiReaderApplication {}

    const { assembled } = await TestEnvironment.of(MultiReaderApplication);
    const graph = defined(assembled.workflows[0]).graph;
    const start = defined(graph.starts[0]);
    const bundleDto = defined(graph.dtos.get("BundleDto"));
    const namedRefused = FileDto.fromBytes(Buffer.from("a,b"), {
      mediaType: "text/csv",
      filename: REFUSED_FILENAME,
    });
    const outcome = await runPath({
      application: MultiReaderApplication,
      graph,
      start,
      rng: new FuzzRng(1),
      dto: {
        seed: 1,
        cursor: 0,
        dtoExamples: new Map([[bundleDto, [{ document: namedRefused }]]]),
      },
      orderFor: () => undefined,
      real: new Set(),
      files: { agents: [], turn: 0 },
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.readRefused).toEqual(["first-reader-agent", "second-reader-agent"]);
  });
});
