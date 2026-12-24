import { describe, expect, it } from "vitest";
import { ModelFileLimit } from "../../../src/files/model-files.js";
import { StepError } from "../../../src/index.js";
import { filesFor, type FileLimitsOf } from "../../../src/testing/fuzz/file-values.js";
import { isFileRefusal, readRefusalOf } from "../../../src/testing/fuzz/refused-files.js";
import { defined } from "../../../src/testing/defined.js";
import { BundleDto } from "../../files/reader.factory.js";

/** #1625: which files several agents of one DTO are given, and what tells a refusal from a file that got through. */

const limits = (allowedMediaTypes: string[], maxFileSize = 100, maxFiles = 5): FileLimitsOf => ({
  dtos: [BundleDto],
  settings: { allowedMediaTypes, maxFileSize, maxFiles },
});
const typesFor = (...readers: readonly FileLimitsOf[]) =>
  defined(filesFor(readers).get(BundleDto)).values.map((file) => file.mediaType);

describe("filesFor", () => {
  it("two agents that read one DTO share the types both take, and the smaller count", () => {
    const both = [limits(["image/png", "text/csv"], 100, 3), limits(["text/csv"], 200, 2)];

    expect(typesFor(...both)).toEqual(["text/csv"]);
    expect(defined(filesFor(both).get(BundleDto)).maxFiles).toBe(2);
  });

  it("two agents that share no type leave the first one's: a path takes one or the other", () => {
    expect(typesFor(limits(["image/png"]), limits(["text/csv"]))).toEqual(["image/png"]);
  });

  it("a refused file is over the limit of every agent that reads it", () => {
    const both = [limits(["text/csv"], 100), limits(["text/csv"], 200)];
    const [bySize] = defined(filesFor(both, ModelFileLimit.MaxFileSize).get(BundleDto)).values;
    const [byType] = defined(filesFor(both, ModelFileLimit.MediaType).get(BundleDto)).values;

    expect(bySize).toMatchObject({ mediaType: "text/csv", sizeBytes: 201 });
    expect(byType?.mediaType).toBe("application/x-refused-by-the-path-fuzzer");
  });
});

describe("the refusal", () => {
  const refusal = new StepError.ModelFileLimit({
    agent: "reader-agent",
    limit: ModelFileLimit.MediaType,
    actual: "a/b",
    allowed: "text/csv",
  });

  it("is told in the error itself and in what caused it", () => {
    expect(isFileRefusal(refusal)).toBe(true);
    expect(isFileRefusal(new Error("a branch failed", { cause: refusal }))).toBe(true);
    expect(isFileRefusal(new Error("another"))).toBe(false);
    expect(isFileRefusal(undefined)).toBe(false);
  });

  it("an agent whose model saw the refused file is named; on an ordinary path nothing is", () => {
    const seen = { readRefused: ["reader-agent"] };

    expect(readRefusalOf(seen, ModelFileLimit.MediaType)).toBe(
      "the model of reader-agent was called with a file over the agent's media-type",
    );
    expect(readRefusalOf({ readRefused: [] }, ModelFileLimit.MediaType)).toBeUndefined();
    expect(readRefusalOf(seen, undefined)).toBeUndefined();
  });
});
