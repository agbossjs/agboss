import { describe, expect, it } from "vitest";
import { ModelFileLimit } from "../../../src/files/model-files.js";
import { StepError } from "../../../src/index.js";
import {
  fileCountOf,
  fileReadersOf,
  filesFor,
  REFUSED_FILENAME,
  type FileChoice,
  type FileLimitsOf,
} from "../../../src/testing/fuzz/file-values.js";
import {
  readersOn,
  refuserOf,
  readRefusalOf,
  untilTaken,
} from "../../../src/testing/fuzz/refused-files.js";
import { FileDto, List, Nested, Text } from "../../../src/dto/index.js";
import { pickedAnswerOf, pickingAgentsOf } from "../../../src/testing/fuzz/answer-files.js";
import { AnswerFiles, FileSource } from "../../../src/files/model-files.js";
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
    expect(REFUSED_FILENAME).toBe("refused-by-the-path-fuzzer");
  });

  it("drops types with no model form, falls back to the refused type, labels generated files, and scopes limits per DTO", () => {
    class OtherDto {
      @Nested(FileDto, { optional: true }) file?: FileDto;
    }
    const audio = defined(filesFor([limits(["audio/mpeg"])], ANY).get(BundleDto)).values[0];
    expect(audio?.filename).toBe("fuzzed");
    expect(audio?.inline).toBe(Buffer.from("ID3", "latin1").toString("base64"));

    const noModelForm = limits(["application/x-unknown-type"]);
    expect(typesFor({}, noModelForm)).toEqual(["application/x-refused-by-the-path-fuzzer"]);

    const mixed = limits(["application/x-unknown-type", "text/csv"], 100, 1);
    expect(typesFor({}, mixed)).toEqual(["text/csv"]);

    const otherReader: FileLimitsOf = {
      agent: "other-agent",
      dtos: [OtherDto],
      settings: { allowedMediaTypes: ["image/png"], maxFileSize: 500, maxFiles: 10 },
    };
    const both = filesFor([mixed, otherReader], ANY);
    expect(defined(both.get(BundleDto)).maxFiles).toBe(1);
    expect(defined(both.get(OtherDto)).maxFiles).toBe(10);
    expect(defined(both.get(OtherDto)).values.map((f) => f.mediaType)).toEqual(["image/png"]);
  });

  it("fileReadersOf collects only file-holding DTOs referenced by each input-reading agent", () => {
    class PlainDto {
      @Text() note!: string;
    }
    class FileHolderDto {
      @Nested(FileDto) doc!: FileDto;
    }
    class UnreferencedFileDto {
      @Nested(FileDto) doc!: FileDto;
    }
    const settings = {
      sources: [FileSource.Input],
      allowedMediaTypes: ["text/csv"],
      maxFileSize: 100,
      maxFiles: 2,
    };
    const found = fileReadersOf([
      {
        config: { agents: { "reader-agent": { files: settings }, "non-reader": {} } },
        graph: {
          dtos: new Map<string, unknown>([
            ["PlainDto", PlainDto],
            ["FileDto", FileDto],
            ["FileHolderDto", FileHolderDto],
            ["UnreferencedFileDto", UnreferencedFileDto],
          ]),
          nodes: new Map([
            [
              "reader-agent",
              {
                id: "reader-agent",
                fields: [
                  { name: "holder", shape: FileHolderDto },
                  { name: "plain", shape: PlainDto },
                ],
              },
            ],
            ["non-reader", { id: "non-reader", fields: [] }],
          ]),
        },
      } as never,
    ]);
    expect(found.map((r) => [r.agent, r.dtos])).toEqual([["reader-agent", [FileHolderDto]]]);
  });

  it("fileCountOf counts present single and list files, ignoring undefined optional fields", () => {
    class CountDto {
      @Nested(FileDto) primary!: FileDto;
      @Nested(FileDto, { optional: true }) secondary?: FileDto;
      @List(FileDto) extra!: FileDto[];
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    expect(
      fileCountOf(CountDto, { primary: file, secondary: undefined, extra: [file, file] }),
    ).toBe(3);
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
    let deep: Error = refusal;
    for (let i = 0; i < 4100; i += 1) deep = new Error(`wrap-${String(i)}`, { cause: deep });
    expect(refuserOf(deep)).toBe("reader-agent");
  });

  it("readersOn keeps only visited readers that hold DTOs", () => {
    const mk = (agent: string, dtos: readonly unknown[]) =>
      ({ agent, dtos, node: { id: agent }, settings: {} }) as never;
    const readers = [mk("a", [BundleDto]), mk("b", [BundleDto]), mk("c", [])];
    expect(readersOn(readers, ["a", "c", "Stryker was here!"])).toEqual(["a"]);
  });

  it("untilTaken starts with no agents and stops when a refuser repeats", async () => {
    const calls: (readonly string[])[] = [];
    const ended = await untilTaken(
      (agents) => {
        calls.push(agents);
        return Promise.resolve(agents.length === 0 ? refusal : undefined);
      },
      (out) => out,
    );
    expect(ended).toBeUndefined();
    expect(calls).toEqual([[], ["reader-agent"]]);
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

describe("answer-files", () => {
  it("pickingAgentsOf keeps only agents configured with SeenInVisit", () => {
    const found = pickingAgentsOf([
      {
        config: {
          agents: {
            "picker-agent": { files: { answerFiles: AnswerFiles.SeenInVisit } },
            "plain-agent": { files: { answerFiles: AnswerFiles.Any } },
            "none-agent": {},
          },
        },
      } as never,
    ]);
    expect([...found]).toEqual(["picker-agent"]);
  });

  it("pickedAnswerOf detects the first shown file heading precisely", () => {
    class AnswerDto {
      @Nested(FileDto, { optional: true }) file?: FileDto;
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    expect(pickedAnswerOf(AnswerDto, { file }, "doc, file 1: hi")).toEqual({ file: { file: 1 } });
    expect(pickedAnswerOf(AnswerDto, { file }, "doc, file 1 of 12: hi")).toEqual({
      file: { file: 1 },
    });
    expect(pickedAnswerOf(AnswerDto, { file }, "doc, file 1 of xy: hi")).toEqual({
      file: undefined,
    });
  });

  it("pickedAnswerOf strips files it can lack and clears lists holding required files", () => {
    class RequiredFileDto {
      @Nested(FileDto) file!: FileDto;
    }
    class OptionalInnerDto {
      @Text() label!: string;
      @Nested(FileDto, { optional: true }) file?: FileDto;
    }
    class MixedDto {
      @List(RequiredFileDto) requiredList!: RequiredFileDto[];
      @List(OptionalInnerDto) optionalList!: OptionalInnerDto[];
      @Nested(OptionalInnerDto) requiredNested!: OptionalInnerDto;
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    const value = {
      requiredList: [{ file }],
      optionalList: [{ label: "kept", file }],
      requiredNested: { label: "nested", file },
    };
    expect(pickedAnswerOf(MixedDto, value, "no files shown")).toEqual({
      requiredList: [],
      optionalList: [{ label: "kept", file: undefined }],
      requiredNested: { label: "nested", file: undefined },
    });
  });

  it("pickedAnswerOf clears a list whose nested DTO holds a required file alongside an optional field", () => {
    class MixedInnerDto {
      @Text({ optional: true }) note?: string;
      @Nested(FileDto) file!: FileDto;
    }
    class HolderDto {
      @List(MixedInnerDto) items!: MixedInnerDto[];
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    expect(pickedAnswerOf(HolderDto, { items: [{ note: "hi", file }] }, "none")).toEqual({
      items: [],
    });
  });

  it("pickedAnswerOf clears a list of direct FileDto items when no file was shown", () => {
    class FilesListDto {
      @List(FileDto) files!: FileDto[];
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    expect(pickedAnswerOf(FilesListDto, { files: [file] }, "none")).toEqual({ files: [] });
  });

  it("pickedAnswerOf keeps an outer list item whose nested DTO holds only a list of files", () => {
    class NestedListDto {
      @Text() label!: string;
      @List(FileDto) innerFiles!: FileDto[];
    }
    class OuterListDto {
      @List(NestedListDto) rows!: NestedListDto[];
    }
    const file = FileDto.fromBytes(Buffer.from("x"), { mediaType: "text/csv", filename: "a.csv" });
    expect(
      pickedAnswerOf(OuterListDto, { rows: [{ label: "kept", innerFiles: [file] }] }, "none"),
    ).toEqual({ rows: [{ label: "kept", innerFiles: [] }] });
  });
});
