import { describe, expect, it } from "vitest";
import { ModelFileLimit } from "../../../src/files/model-files.js";
import { StepError } from "../../../src/index.js";
import {
  filesFor,
  type FileChoice,
  type FileLimitsOf,
} from "../../../src/testing/fuzz/file-values.js";
import { refuserOf, readRefusalOf } from "../../../src/testing/fuzz/refused-files.js";
import { defined } from "../../../src/testing/defined.js";
import { BundleDto } from "../../files/reader.factory.js";

/** #1625: which files several agents of one DTO are given, and what tells a refusal from a file that got through. */

const limits = (allowedMediaTypes: string[], maxFileSize = 100, maxFiles = 5): FileLimitsOf => ({
  agent: allowedMediaTypes.join(),
  dtos: [BundleDto],
  settings: { allowedMediaTypes, maxFileSize, maxFiles },
});
const ANY = { agents: [], turn: 0 };
const typesFor = (choice: Partial<FileChoice>, ...readers: readonly FileLimitsOf[]) =>
  defined(filesFor(readers, { ...ANY, ...choice }).get(BundleDto)).values.map(
    (file) => file.mediaType,
  );

describe("filesFor", () => {
  it("two agents that read one DTO share the types both take, and the smaller count", () => {
    const both = [limits(["image/png", "text/csv"], 100, 3), limits(["text/csv"], 200, 2)];

    expect(typesFor({}, ...both)).toEqual(["text/csv"]);
    expect(defined(filesFor(both, ANY).get(BundleDto)).maxFiles).toBe(2);
  });

  it("agents that share no type take turns until the path has named one: then the file is one it takes", () => {
    const three = [limits(["image/png"]), limits(["text/csv"]), limits(["text/csv", "a/pdf"])];

    expect([0, 1, 2, 3].map((turn) => typesFor({ turn }, ...three)[0])).toEqual([
      "image/png",
      "text/csv",
      "text/csv",
      "image/png",
    ]);
    expect(typesFor({ agents: ["text/csv"] }, ...three)).toEqual(["text/csv"]);
  });

  it("an oversized file has the type of the agent on the path: it is the size that agent refuses", () => {
    const both = [limits(["image/png"]), limits(["text/csv"])];
    const refused = ModelFileLimit.MaxFileSize;

    expect(typesFor({ refused, agents: ["text/csv"] }, ...both)).toEqual(["text/csv"]);
  });

  it("a refused file is over the limit of every agent that reads it", () => {
    const both = [limits(["text/csv"], 100), limits(["text/csv"], 200)];
    const [bySize] = defined(
      filesFor(both, { ...ANY, refused: ModelFileLimit.MaxFileSize }).get(BundleDto),
    ).values;
    const [byType] = defined(
      filesFor(both, { ...ANY, refused: ModelFileLimit.MediaType }).get(BundleDto),
    ).values;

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
    expect(refuserOf(refusal)).toBe("reader-agent");
    expect(refuserOf(new Error("a branch failed", { cause: refusal }))).toBe("reader-agent");
    expect(refuserOf(new Error("another"))).toBeUndefined();
    expect(refuserOf(undefined)).toBeUndefined();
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
