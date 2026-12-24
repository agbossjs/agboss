import { fieldsOf } from "../dto/metadata.js";
import { Reading } from "../dto/observer-reading.js";
import { isDtoOrPlainObject, likeOriginal } from "../dto/plain.js";
import {
  displayMask,
  fieldLabelOf,
  hasSensitiveFields,
  maskedDtoValue,
  type FieldMask,
} from "../dto/redact.js";
import { FileDto } from "../dto/standard/file.js";
import type { DtoClass } from "../dto/types.js";
import { parsedJson } from "./parsed-json.js";
import { textHiderOf, type SensitiveNames } from "./sensitive-text.js";

/**
 * The `sensitive` fields of a workflow's DTOs, hidden in what an observer sees (spec answer r2, 2026-12-24): a number has no format a
 * detector could find it by, so its mark is all that says it is personal — and the mark is on the class, which a value loses as
 * soon as it is JSON: a call's arguments, a checkpoint, a trace. So a plain object is told by its fields: a tool's arguments by the
 * tool's name, everything else by having all the required fields of a DTO and none it does not declare.
 */

/** What a workflow's values may be: its DTOs, and each tool's input by the tool's name. */
export interface ShapeSources {
  readonly dtos: readonly DtoClass[];
  readonly toolInputs?: readonly (readonly [tool: string, input: DtoClass])[];
}

/** A DTO with a `sensitive` field at any depth, as a plain object of it is recognised. */
interface Shape {
  readonly dto: DtoClass;
  readonly fields: ReadonlySet<string>;
  readonly required: readonly string[];
}

type PlainObject = Readonly<Record<string, unknown>>;

/** `value` as people see it — unless it is already a placeholder or a token of its label. */
const hidden: FieldMask = (action, label, value) =>
  value.startsWith(`<${label}`) && value.endsWith(">") ? value : displayMask(action, label, value);

const shapeOf = (dto: DtoClass): Shape => ({
  dto,
  fields: new Set(fieldsOf(dto).map(({ name }) => name)),
  required: fieldsOf(dto).flatMap(({ name, optional }) => (optional ? [] : [name])),
});

/** `dto` and every DTO below it that holds a `sensitive` field; a file is shown by a rule of its own (#899). */
function collect(dto: DtoClass, found: Set<DtoClass>): void {
  if (dto === FileDto || found.has(dto) || !hasSensitiveFields(dto)) return;
  found.add(dto);
  for (const { element } of fieldsOf(dto)) if (element?.kind === "dto") collect(element.dto, found);
}

/** The names of the `sensitive` fields of `dtos`, with what each is shown as. */
const namesOf = (dtos: ReadonlySet<DtoClass>): SensitiveNames =>
  new Map(
    [...dtos].flatMap(fieldsOf).flatMap(({ name, settings }) => {
      const { sensitive } = settings;
      if (sensitive === undefined) return [];
      return [[name, (value: string) => hidden(sensitive, fieldLabelOf(name), value)] as const];
    }),
  );

/** The class of an instance of a DTO that marks a field `sensitive`, hydrated or made by the project's code; none for any other value. */
function markedClassOf(value: object): DtoClass | undefined {
  const proto = Object.getPrototypeOf(value) as { readonly constructor?: DtoClass } | null;
  const dto = proto?.constructor;
  if (dto === undefined || proto === Object.prototype || dto === FileDto) return undefined;
  return hasSensitiveFields(dto) ? dto : undefined;
}

/** Whether a value has the class of a DTO: what is marked in it is that class's to say, no other DTO's of the same fields. */
const hasClass = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto !== null && proto !== Object.prototype;
};

/** The name of the tool an object is a call of: a model's (`name`, `args`), a step's and an event's (`tool`). */
function calledTool(value: PlainObject): string | undefined {
  const name = value.tool ?? value.name;
  return typeof name === "string" ? name : undefined;
}

export class SensitiveShapes {
  readonly #shapes: readonly Shape[];
  /** Two workflows of an application may each have a tool of one name. */
  readonly #tools: ReadonlyMap<string, readonly DtoClass[]>;
  readonly #names: readonly string[];
  readonly #hiddenInText: (text: string) => string;

  constructor(private readonly sources: ShapeSources) {
    const found = new Set<DtoClass>();
    const tools = (sources.toolInputs ?? []).filter(([, input]) => hasSensitiveFields(input));
    for (const dto of [...sources.dtos, ...tools.map(([, input]) => input)]) collect(dto, found);
    this.#shapes = [...found].map(shapeOf);
    this.#tools = new Map(
      tools.map(([tool]) => [tool, tools.flatMap(([name, dto]) => (name === tool ? [dto] : []))]),
    );
    const names = namesOf(found);
    this.#names = [...names.keys()];
    this.#hiddenInText = textHiderOf(names);
  }

  /** What either knows. */
  with({ sources }: SensitiveShapes): SensitiveShapes {
    return new SensitiveShapes({
      dtos: [...this.sources.dtos, ...sources.dtos],
      toolInputs: [...(this.sources.toolInputs ?? []), ...(sources.toolInputs ?? [])],
    });
  }

  /** `data` with every `sensitive` field one-way masked: a copy where something was hidden, else `data` itself. */
  hiddenIn(data: unknown, reading = new Reading()): unknown {
    return this.#walk(data, reading);
  }

  /** The arguments of a call of `tool`. */
  argumentsOf(tool: string, args: unknown, reading = new Reading()): unknown {
    return this.#walk(this.#called(tool, args), reading);
  }

  #walk(value: unknown, reading: Reading): unknown {
    if (typeof value === "string") return this.#text(value);
    if (typeof value !== "object" || value === null) return value;
    return reading.of(value, () => this.#read(value, reading));
  }

  #read(value: object, reading: Reading): unknown {
    if (Array.isArray(value)) {
      const items = value.map((item: unknown) => this.#walk(item, reading));
      return items.some((item, at) => item !== value[at]) ? items : value;
    }
    const isData = isDtoOrPlainObject(value) || markedClassOf(value) !== undefined;
    return isData ? this.#object(value as PlainObject, reading) : value;
  }

  #object(value: PlainObject, reading: Reading): unknown {
    const own = this.#own(value);
    const tool = calledTool(own);
    let isChanged = own !== value;
    const entries = Object.entries(own).map(([key, item]) => {
      const isCall = tool !== undefined && (key === "args" || key === "input");
      const shown = this.#walk(isCall ? this.#called(tool, item) : item, reading);
      isChanged ||= shown !== item;
      return [key, shown] as const;
    });
    return isChanged ? likeOriginal(value, Object.fromEntries(entries)) : value;
  }

  /** `value` with its own marked fields hidden: by its class, a plain object by every DTO it has the fields of. */
  #own(value: PlainObject): PlainObject {
    const marked = markedClassOf(value);
    if (marked !== undefined) return this.#masked(marked, value);
    if (hasClass(value)) return value;
    return this.#matched(value, ({ fields, required }, keys) => {
      const isComplete = required.every((name) => Object.hasOwn(value, name));
      return isComplete && keys.every((key) => fields.has(key));
    });
  }

  /** A call's arguments by its tool's input; of a tool not known here (an answer's, a server's), by any DTO that declares them all. */
  #called(tool: string, args: unknown): unknown {
    if (!isDtoOrPlainObject(args)) return args;
    const inputs = this.#tools.get(tool);
    if (inputs !== undefined)
      return inputs.reduce((shown: PlainObject, input) => this.#masked(input, shown), args);
    return this.#matched(args, ({ fields }, keys) => keys.every((key) => fields.has(key)));
  }

  #matched(
    value: PlainObject,
    isOf: (shape: Shape, keys: readonly string[]) => boolean,
  ): PlainObject {
    const keys = Object.keys(value);
    if (keys.length === 0) return value;
    return this.#shapes
      .filter((shape) => isOf(shape, keys))
      .reduce((shown, { dto }) => this.#masked(dto, shown), value);
  }

  #masked(dto: DtoClass, value: PlainObject): PlainObject {
    return maskedDtoValue(dto, value, hidden, FileDto) as PlainObject;
  }

  /** A text that holds JSON (a tool's answer in a message, a span's attribute): the value in it, written again only when it hid something. */
  #text(text: string): string {
    if (!this.#names.some((name) => text.includes(name))) return text;
    const json = /^\s*[[{]/.test(text) ? parsedJson(text) : undefined;
    if (json === undefined) return this.#hiddenInText(text);
    const shown = this.#walk(json.value, new Reading());
    return shown === json.value ? text : JSON.stringify(shown);
  }
}

/** What knows of no workflow: only a value that still has its class is masked. */
export const NO_SHAPES = new SensitiveShapes({ dtos: [] });
