import { METADATA_KEY } from "../polyfills/symbol-metadata.js";
import { dtoClassError } from "./errors.js";
import type { DtoCheck, DtoClass, FieldSpec } from "./types.js";

type FieldTable = Map<string, FieldSpec>;

/** Each class's own fields (in declaration order), keyed by its decorator metadata object. */
const tables = new WeakMap<object, FieldTable>();

function ownTable(metadata: DecoratorMetadataObject): FieldTable {
  const existing = tables.get(metadata);
  if (existing !== undefined) return existing;
  const table: FieldTable = new Map();
  tables.set(metadata, table);
  return table;
}

/** Called by every field decorator at class definition. */
export function recordField(metadata: DecoratorMetadataObject | undefined, spec: FieldSpec): void {
  if (metadata === undefined) {
    throw dtoClassError({
      code: "dto.no-metadata",
      message: `field "${spec.name}": decorator metadata is missing — import "@agboss/core/dto" before declaring DTOs`,
    });
  }
  ownTable(metadata).set(spec.name, spec);
}

/** Each class's own `@Validate` checks, keyed by its decorator metadata object. */
const checkTables = new WeakMap<object, DtoCheck<never>[]>();

/** Called by `@Validate` at class definition. */
export function recordCheck(
  metadata: DecoratorMetadataObject | undefined,
  check: DtoCheck<never>,
): void {
  if (metadata === undefined) {
    throw dtoClassError({
      code: "dto.no-metadata",
      message: `@Validate: decorator metadata is missing — import "@agboss/core/dto" before declaring DTOs`,
    });
  }
  const own = checkTables.get(metadata) ?? [];
  checkTables.set(metadata, [...own, check]);
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** A DTO's fields — its parents' first, then its own — in declaration order. */
export function fieldsOf(dto: DtoClass): readonly FieldSpec[] {
  const chain: FieldTable[] = [];
  // the step up is in the loop's header: an emptied body still ends at the chain's top (#1658)
  for (
    let metadata: unknown = Reflect.get(dto, METADATA_KEY);
    isObject(metadata);
    metadata = Object.getPrototypeOf(metadata)
  ) {
    const own = tables.get(metadata);
    if (own !== undefined) chain.unshift(own);
  }
  // a subclass that redeclares an inherited field replaces it, keeping its place: one entry per name
  const byName = new Map<string, FieldSpec>();
  for (const table of chain) for (const field of table.values()) byName.set(field.name, field);
  return [...byName.values()];
}

/** A DTO's `@Validate` checks — its parents' first, then its own — in declaration order. */
export function checksOf(dto: DtoClass): readonly DtoCheck<never>[] {
  const chain: DtoCheck<never>[][] = [];
  // the step up is in the loop's header: an emptied body still ends at the chain's top (#1658)
  for (
    let metadata: unknown = Reflect.get(dto, METADATA_KEY);
    isObject(metadata);
    metadata = Object.getPrototypeOf(metadata)
  ) {
    const own = checkTables.get(metadata);
    if (own !== undefined) chain.unshift(own);
  }
  return chain.flat();
}

/** DTOs that hold any JSON object (internal: tool arguments). */
const openDtos = new WeakSet<DtoClass>();
export const markOpen = (dto: DtoClass): void => {
  openDtos.add(dto);
};
export const isOpen = (dto: DtoClass): boolean => openDtos.has(dto);

/** Methods and accessors anywhere up the prototype chain (a DTO has none). */
function behaviourOf(dto: DtoClass): string[] {
  const names: string[] = [];
  for (
    let proto: unknown = dto.prototype;
    isObject(proto) && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    names.push(...Object.getOwnPropertyNames(proto).filter((name) => name !== "constructor"));
  }
  return names;
}

const registered = new WeakSet<DtoClass>();

/**
 * The mark a registered DTO's prototype carries (a hydrated value's prototype is that object).
 * A registered symbol, so code that cannot import this module — `stableJson`, loadable by Node's
 * type stripping — reads the same mark.
 */
export const DTO_PROTOTYPE: unique symbol = Symbol.for("agboss.dto-prototype");

/** Whether a value is a registered DTO class (a hydrated value's prototype names it). */
// a WeakSet holds only the classes registered: it never has a value that is no object
export const isDtoClass = (value: unknown): value is DtoClass => registered.has(value as DtoClass);

/**
 * The startup check of a DTO class (once per class): every own field is decorated, and the class is
 * plain data — no methods, accessors or `#private` fields. Needs `useDefineForClassFields` (ES2022+).
 */
export function registerDto(dto: DtoClass): readonly FieldSpec[] {
  const fields = fieldsOf(dto);
  if (registered.has(dto)) return fields;
  const decorated = new Set(fields.map((field) => field.name));
  const instance: unknown = Reflect.construct(dto, []);
  const undecorated = Object.keys(isObject(instance) ? instance : {}).filter(
    (key) => !decorated.has(key),
  );
  if (undecorated.length > 0) {
    throw dtoClassError({
      code: "dto.undecorated-field",
      message: `${dto.name}: every field needs a field decorator — ${undecorated.join(", ")}`,
    });
  }
  const notPlain = [
    ...behaviourOf(dto),
    ...fields.filter((field) => field.isPrivate).map((field) => field.name),
  ];
  if (notPlain.length > 0) {
    throw dtoClassError({
      code: "dto.not-plain-data",
      message: `${dto.name}: a DTO is plain data, without methods or private fields — ${notPlain.join(", ")}`,
    });
  }
  registered.add(dto);
  Object.defineProperty(dto.prototype, DTO_PROTOTYPE, { value: true });
  return fields;
}
