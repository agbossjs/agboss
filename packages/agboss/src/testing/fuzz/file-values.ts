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

/** The lists of media types the files of a path are made by: the one every agent takes, or each agent's own when they share none. */
function choicesOf(settings: readonly Limits[]): readonly (readonly string[])[] {
  const lists = settings.map((one) => one.allowedMediaTypes.filter(hasModelForm));
  const [first = []] = lists;
  const shared = first.filter((one) => lists.every((list) => list.includes(one)));
  return shared.length > 0 ? [shared] : lists;
}

/** A file for each media type of the choice `choice`, counted round. */
function takenBy(settings: readonly Limits[], choice: number): readonly FileDto[] {
  const choices = choicesOf(settings);
  const chosen = defined(choices[choice % choices.length]);
  // an agent that takes no type at all refuses every file: the path tells so
  const types = chosen.length > 0 ? chosen : [REFUSED_TYPE];
  return types.map((mediaType) => fileOf(mediaType, "fuzzed"));
}

/** A file every agent with `settings` refuses by `limit`. */
function refusedBy(settings: readonly Limits[], limit: RefusedFile): FileDto {
  if (limit === ModelFileLimit.MediaType) return fileOf(REFUSED_TYPE, REFUSED_FILENAME);
  const file = fileOf(defined(takenBy(settings, 0)[0]).mediaType, REFUSED_FILENAME);
  // the size a file declares is checked before a byte of it is read
  file.sizeBytes = Math.max(...settings.map((one) => one.maxFileSize)) + 1;
  return file;
}

const settingsFor = (readers: readonly FileLimitsOf[], dto: DtoClass): readonly Limits[] =>
  readers.filter((reader) => reader.dtos.includes(dto)).map((reader) => reader.settings);

/** How many sets of files a path has to be tried with: agents behind a router may read one DTO and share no type. */
export function fileChoicesOf(readers: readonly FileLimitsOf[]): number {
  const dtos = readers.flatMap((reader) => reader.dtos);
  return Math.max(1, ...dtos.map((dto) => choicesOf(settingsFor(readers, dto)).length));
}

/** The files the DTOs that `readers` read are given: ones they take, by the choice `choice`, or one they refuse by `refused`. */
export function filesFor(
  readers: readonly FileLimitsOf[],
  refused?: RefusedFile,
  choice = 0,
): FilesByDto {
  const dtos = new Set(readers.flatMap((reader) => reader.dtos));
  return new Map(
    [...dtos].map((dto): [DtoClass, FuzzedFiles] => {
      const settings = settingsFor(readers, dto);
      return [
        dto,
        {
          values:
            refused === undefined ? takenBy(settings, choice) : [refusedBy(settings, refused)],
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
