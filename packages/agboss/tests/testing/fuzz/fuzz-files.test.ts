import { describe, expect, it } from "vitest";

import { FileView, ModelFiles, type ModelFilesOptions } from "../../../src/files/model-files.js";
import { fuzzWorkflowPaths } from "../../../src/testing/fuzz/fuzz-workflow-paths.js";

import { defined } from "../../../src/testing/defined.js";
import { kilobytes } from "../../../src/units/index.js";
import { readerApplication } from "../../files/reader.factory.js";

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
});
