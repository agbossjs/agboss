import { isOfMediaType } from "../../a2a/files/a2a-media-check.js";
import { FileDto, fileFieldsOf } from "../../dto/standard/file.js";
import type { DtoClass } from "../../dto/types.js";
import { hasModelForm } from "../../files/file-needs.js";
import type { ResolvedModelFiles } from "../../files/file-settings.js";
import { FileSource, ModelFileLimit } from "../../files/model-files.js";
import type { RuntimeNode } from "../../flow/runtime/graph-model.js";
import { dtoOfShape } from "../../pii/field-masks.js";
import type { AssembledWorkflow } from "../../workflow.js";
import { defined } from "../defined.js";

/**
 * The files a fuzzed path is given (#1625): of the media types and the size the agents that read them take, as those
 * agents' `files` resolve. A file they refuse is no value of an ordinary path, where the refusal would read as a defect of
 * the workflow: it is a case of its own (`refused-files.ts`).
 */

/** A limit of an agent's files the fuzzer makes a file over. */
export type RefusedFile = ModelFileLimit.MediaType | ModelFileLimit.MaxFileSize;

/** The files of one DTO. */
export interface FuzzedFiles {
  readonly values: readonly FileDto[];
  /** The most files the agents take at once. */
  readonly maxFiles: number;
}

/** The files by the DTO that holds them. */
export type FilesByDto = ReadonlyMap<DtoClass, FuzzedFiles>;

/** The limits of an agent's files a generated one is made by. */
type Limits = Pick<ResolvedModelFiles, "allowedMediaTypes" | "maxFileSize" | "maxFiles">;

/** The DTOs an agent reads files of, and its limits. */
export interface FileLimitsOf {
  readonly dtos: readonly DtoClass[];
  readonly settings: Limits;
}

/** An agent that reads the files of its input. */
export interface FileReader extends FileLimitsOf {
  readonly node: RuntimeNode;
}

/** Whether `dto` is a file itself. */
export const isFile = (dto: DtoClass): boolean =>
  dto === FileDto || dto.prototype instanceof FileDto;

/** The name of a refused file: no file of a project is called so. */
export const REFUSED_FILENAME = "refused-by-the-path-fuzzer";

/** A media type with no form in a model's message: no agent takes it, whatever it lists. */
const REFUSED_TYPE = "application/x-refused-by-the-path-fuzzer";

/** What a generated file can hold: a JSON text, then what each checked format begins with. Only a scripted model reads it. */
const CONTENTS: readonly Buffer[] = [
  "1",
  "\x89PNG\r\n\x1a\n",
  "\xff\xd8\xff",
  "RIFF\0\0\0\0WEBP",
  "GIF89a",
  "%PDF-1.7",
  "ID3",
  "RIFF\0\0\0\0WAVE",
  "OggS",
  "fLaC",
  "\xff\xf1",
  "\0\0\0\0ftypM4A ",
  "\0\0\0\0ftypisom",
  "\x1a\x45\xdf\xa3",
].map((text) => Buffer.from(text, "latin1"));

/** A file whose bytes are what `mediaType` says. */
function fileOf(mediaType: string, filename: string): FileDto {
  // the framework checks no format but those above
  const bytes = defined(CONTENTS.find((one) => isOfMediaType(mediaType, one)));
  return FileDto.fromBytes(bytes, { mediaType, filename });
}

/** The agents of `workflows` that read the files of their input. */
export function fileReadersOf(
  workflows: readonly Pick<AssembledWorkflow, "config" | "graph">[],
): readonly FileReader[] {
  return workflows.flatMap(({ config, graph }) =>
    [...graph.nodes.values()].flatMap((node) => {
      const settings = config.agents[node.id]?.files;
      if (settings?.sources.includes(FileSource.Input) !== true) return [];
      const dtos = [...graph.dtos.values()].filter(
        (dto) =>
          (isFile(dto) || fileFieldsOf(dto).length > 0) &&
          node.fields.some((field) => dtoOfShape(field.shape, dto.name) === dto),
      );
      return [{ node, dtos, settings }];
    }),
  );
}

/** What every one of `lists` holds; the first list's own when they share nothing. */
function sharedBy(lists: readonly (readonly string[])[]): readonly string[] {
  const [first = []] = lists;
  const shared = first.filter((one) => lists.every((list) => list.includes(one)));
  return shared.length > 0 ? shared : first;
}

/** A file every agent with `settings` takes, for each media type they share. */
function takenBy(settings: readonly Limits[]): readonly FileDto[] {
  const shared = sharedBy(settings.map((one) => one.allowedMediaTypes.filter(hasModelForm)));
  // an agent that takes no type at all refuses every file: the path tells so
  const types = shared.length > 0 ? shared : [REFUSED_TYPE];
  return types.map((mediaType) => fileOf(mediaType, "fuzzed"));
}

/** A file every agent with `settings` refuses by `limit`. */
function refusedBy(settings: readonly Limits[], limit: RefusedFile): FileDto {
  if (limit === ModelFileLimit.MediaType) return fileOf(REFUSED_TYPE, REFUSED_FILENAME);
  const file = fileOf(defined(takenBy(settings)[0]).mediaType, REFUSED_FILENAME);
  // the size a file declares is checked before a byte of it is read
  file.sizeBytes = Math.max(...settings.map((one) => one.maxFileSize)) + 1;
  return file;
}

/** The files the DTOs that `readers` read are given: ones they take, or one they refuse by `refused`. */
export function filesFor(readers: readonly FileLimitsOf[], refused?: RefusedFile): FilesByDto {
  const dtos = new Set(readers.flatMap((reader) => reader.dtos));
  return new Map(
    [...dtos].map((dto): [DtoClass, FuzzedFiles] => {
      const settings = readers
        .filter((reader) => reader.dtos.includes(dto))
        .map((reader) => reader.settings);
      return [
        dto,
        {
          values: refused === undefined ? takenBy(settings) : [refusedBy(settings, refused)],
          maxFiles: Math.min(...settings.map((one) => one.maxFiles)),
        },
      ];
    }),
  );
}

/** How many files `raw`, a value of `dto`, holds. */
export function fileCountOf(dto: DtoClass, raw: Readonly<Record<string, unknown>>): number {
  return fileFieldsOf(dto)
    .flatMap((field) => raw[field.name])
    .filter((held) => held !== undefined).length;
}
