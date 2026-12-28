import { StepLocal } from "../core/step-local.js";
import { createHmac } from "node:crypto";
import { fieldsOf } from "../dto/metadata.js";
import { isDtoOrPlainObject } from "../dto/plain.js";
import type { DtoClass, FieldSpec } from "../dto/types.js";
import { sortedJson } from "../flow/runtime/json.js";
import { PiiActionKind } from "../pii/actions.js";
import { PiiKeyPurpose, purposeKeyOf } from "../pii/key-hierarchy.js";
import { RagScope, type KnowledgeRetrieval, type RagScopeKey } from "./types.js";

/**
 * What a search asked besides its query (#1477): the same query with another `topK`, scope or filter is another search, with
 * other passages. A kept search says it (`RagCallRecord.search`), so a replay answers the very same search only. A filter and
 * a custom scope id may hold personal data nothing marks: they are kept as a keyed digest, compared and never read.
 */
export interface RagSearchIdentity {
  /** The results it asked for: the call's `topK`, else its `@Rag`'s. */
  readonly topK: number;
  /** Whose passages it read. `Tenant` and `Owner` name no id: the execution's own. */
  readonly scope: RagScope;
  /** The digest of the id a `RagScope.Custom` source's `resolveScope` gave, or `NOT_COMPARABLE`. */
  readonly scopeId?: string;
  /** The digest of the filter it narrowed by, whatever the order of its keys, or `NOT_COMPARABLE`. */
  readonly filter?: string;
}

/**
 * Stands for a filter or a scope id that no digest can: the application has no PII key, the filter holds what JSON cannot say
 * (a function, a `Map`) or a field masked without a digest. A search that has one equals none, itself included.
 */
export const NOT_COMPARABLE = "not-comparable";

/** Whether a kept search can answer another one: each part of it is told from every other value. */
export const isComparable = (search: RagSearchIdentity): boolean =>
  search.scopeId !== NOT_COMPARABLE && search.filter !== NOT_COMPARABLE;

const DATE = "agboss:date";
const BIGINT = "agboss:bigint";

/** The deepest filter that is compared. */
const MAX_DEPTH = 32;

/** What a filter holds that nothing can tell from another value. */
class NotComparable extends Error {}

/** A leaf of a filter; `undefined` for a list, an object and what is no leaf. */
function leafOf(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return { [BIGINT]: String(value) };
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (value instanceof Date && !Number.isNaN(value.getTime()))
    return { [DATE]: value.toISOString() };
  return undefined;
}

/** The fields of a filter's DTO: its own class's, else those of the class its parent's field names. */
function declaredOf(value: object, given: DtoClass | undefined): ReadonlyMap<string, FieldSpec> {
  const type: unknown = Reflect.get(value, "constructor");
  const own = typeof type === "function" ? fieldsOf(type as DtoClass) : [];
  const isPlain = own.length === 0 && given !== undefined && isDtoOrPlainObject(value);
  return new Map((isPlain ? fieldsOf(given) : own).map((field) => [field.name, field]));
}

/** Whether a field's declared mask leaves no digest: its values are hidden from each other on purpose. */
const isHidden = (field: FieldSpec | undefined): boolean => {
  const action = field?.settings.sensitive;
  return action !== undefined && action.kind !== PiiActionKind.Tokenize;
};

/** A filter as plain JSON: one text per meaning. It is digested, never kept. */
function comparable(value: unknown, dto?: DtoClass, depth = 0): unknown {
  const leaf = leafOf(value);
  if (leaf !== undefined) return leaf;
  if (depth >= MAX_DEPTH) throw new NotComparable();
  if (Array.isArray(value))
    return Array.from(value as readonly unknown[], (item) => comparable(item, dto, depth + 1));
  if (
    typeof value !== "object" ||
    // Stryker disable next-line ConditionalExpression: leafOf(null) returns null before this check is reached
    value === null
  )
    throw new NotComparable();
  const declared = declaredOf(value, dto);
  // a DTO the caller made itself has its fields and no mark of the framework's
  if (declared.size === 0 && !isDtoOrPlainObject(value)) throw new NotComparable();
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return Object.fromEntries(
    entries.map(([name, item]) => {
      const field = declared.get(name);
      if (item !== null && isHidden(field)) throw new NotComparable();
      const element = field?.element?.kind === "dto" ? field.element.dto : undefined;
      return [name, comparable(item, element, depth + 1)];
    }),
  );
}

/** A filter's canonical text; `undefined` for one that cannot be compared. */
function filterTextOf(filter: unknown): string | undefined {
  try {
    return sortedJson(comparable(filter));
  } catch (error) {
    if (error instanceof NotComparable) return undefined;
    throw error;
  }
}

const keys = new WeakMap<object, Buffer>();

/** Gives the searches of `services` the application's PII key; one of the instance's own is no key: no other instance has it. */
export function knowSearchKey(
  services: object,
  { key, isInstanceKey }: { readonly key: string; readonly isInstanceKey: boolean },
): void {
  if (!isInstanceKey) keys.set(services, purposeKeyOf(key, PiiKeyPurpose.RagSearch));
}

/** What a digest is made under: the services that know the key, the tenant and the `@Rag` it is bound to. */
export interface SearchDigestScope {
  readonly services: object;
  readonly tenantId: string;
  readonly rag: string;
}

/** The digest of one part of a search, in letters only: no detector of numbers or addresses finds one in it. */
function digestOf(scope: SearchDigestScope, part: "scope" | "filter", text: string | undefined) {
  const key = keys.get(scope.services);
  if (key === undefined || text === undefined) return NOT_COMPARABLE;
  return createHmac("sha256", key)
    .update(JSON.stringify([scope.tenantId, scope.rag, part, text]))
    .digest("hex")
    .replace(/[0-9a-f]/gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

/** The identity of one search. */
export function searchIdentityOf(
  key: RagScopeKey,
  { topK, filter }: { readonly topK: number; readonly filter?: unknown },
  digests: SearchDigestScope,
): RagSearchIdentity {
  const scope = key.scope ?? RagScope.Shared;
  return {
    topK,
    scope,
    ...(scope === RagScope.Custom ? { scopeId: digestOf(digests, "scope", key.scopeId) } : {}),
    ...(filter === undefined ? {} : { filter: digestOf(digests, "filter", filterTextOf(filter)) }),
  };
}

const searches = new StepLocal<RagSearchIdentity>();
const identities = new WeakMap<object, RagSearchIdentity>();

/** Runs a search's retrieval: what answers it in the source's place reads which search it is, its record too. */
export async function inSearch(
  identity: RagSearchIdentity,
  retrieve: () => Promise<KnowledgeRetrieval>,
): Promise<KnowledgeRetrieval> {
  // a copy: a source may give one object to two searches
  const retrieval = { ...(await searches.run(identity, retrieve)) };
  identities.set(retrieval, identity);
  return retrieval;
}

/** The search whose source is being read; `undefined` outside one. */
export const currentSearch = (): RagSearchIdentity | undefined => searches.getStore();

/** The identity of the search `retrieval` came from, as a field of its record. */
export function searchFieldOf(retrieval: object): { readonly search?: RagSearchIdentity } {
  const search = identities.get(retrieval);
  return search === undefined ? {} : { search };
}
