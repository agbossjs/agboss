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
  /** Its name, as its refusal gives it. */
  readonly agent: string;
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
      return [{ node, agent: node.id, dtos, settings }];
    }),
  );
}

/** What the files of a run are made for. */
export interface FileChoice {
  /** The agents known to read files on the path, by name: a DTO one of them reads gets the types they take. */
  readonly agents: readonly string[];
  /** Which reader's types a DTO gets while no agent of the path is known and its readers share none: counted round. */
  readonly turn: number;
  /** The files are ones the agents refuse, by this limit. */
  readonly refused?: RefusedFile | undefined;
}

/** The media types each of `readers` takes, in the order of the first. */
function sharedBy(readers: readonly FileLimitsOf[]): readonly string[] {
  const lists = readers.map((reader) => reader.settings.allowedMediaTypes.filter(hasModelForm));
  const [first = []] = lists;
  return first.filter((one) => lists.every((list) => list.includes(one)));
}

/** The media types of the files of a DTO that `readers` read, never none: those the agents of the path take, else those of all. */
function typesFor(
  readers: readonly FileLimitsOf[],
  { agents, turn }: FileChoice,
): readonly string[] {
  const onPath = readers.filter((reader) => agents.includes(reader.agent));
  const candidates = [readers, onPath, [defined(readers[turn % readers.length])]];
  // an agent that takes no type at all refuses every file: the path tells so
  return candidates.map(sharedBy).find((types) => types.length > 0) ?? [REFUSED_TYPE];
}

/** The files of a DTO that `readers` read. */
function valuesFor(readers: readonly FileLimitsOf[], choice: FileChoice): readonly FileDto[] {
  if (choice.refused === undefined)
    return typesFor(readers, choice).map((mediaType) => fileOf(mediaType, "fuzzed"));
  if (choice.refused === ModelFileLimit.MediaType) return [fileOf(REFUSED_TYPE, REFUSED_FILENAME)];
  const file = fileOf(defined(typesFor(readers, choice)[0]), REFUSED_FILENAME);
  // the size a file declares is checked before a byte of it is read
  file.sizeBytes = Math.max(...readers.map((one) => one.settings.maxFileSize)) + 1;
  return [file];
}

/** The files the DTOs that `readers` read are given. */
export function filesFor(readers: readonly FileLimitsOf[], choice: FileChoice): FilesByDto {
  const dtos = new Set(readers.flatMap((reader) => reader.dtos));
  return new Map(
    [...dtos].map((dto): [DtoClass, FuzzedFiles] => {
      const own = readers.filter((reader) => reader.dtos.includes(dto));
      return [
        dto,
        {
          values: valuesFor(own, choice),
          maxFiles: Math.min(...own.map((one) => one.settings.maxFiles)),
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
