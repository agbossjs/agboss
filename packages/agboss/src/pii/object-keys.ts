import { fieldsOf } from "../dto/metadata.js";
import { isDtoOrPlainObject } from "../dto/plain.js";
import type { DtoClass } from "../dto/types.js";
import type { UsageRecord } from "../finops/usage.js";
import { PiiActionKind } from "./actions.js";
import { isFrameworkField } from "./framework-fields.js";
import type { PiiFinding } from "./masking.js";
import type { PiiPolicySet } from "./policy-set.js";

/**
 * The keys of the objects a model reads (#1707, spec answer r2). A key is never masked: a masked one could merge with another and lose
 * a value, or no longer name the field it stands for — so one a policy finds a value in refuses the call. The names a schema
 * declares are the project's code, sent to the model in that schema already: nobody searches them.
 */

/** Every key of `value` that is not a name the framework or `declared` has, at any depth, each once. */
export function freeKeysOf(value: unknown, declared: ReadonlySet<string>): ReadonlySet<string> {
  const found = new Set<string>();
  const walk = (part: unknown): void => {
    if (Array.isArray(part)) part.forEach(walk);
    else if (isDtoOrPlainObject(part))
      for (const [key, item] of Object.entries(part)) {
        if (!declared.has(key) && !isFrameworkField(key)) found.add(key);
        walk(item);
      }
  };
  walk(value);
  return found;
}

/** What a search of an object's keys found, and what it cost. */
export interface KeySearch {
  readonly findings: readonly PiiFinding[];
  readonly usage: readonly UsageRecord[];
}

/** Whether a finding is a block rule's: the one kind that refuses what no model reads. */
export const isBlocking = ({ action }: PiiFinding): boolean => action.kind === PiiActionKind.Block;

/** The keys of `value` through every policy, one after the other, until one holds a value (`refuses` a finding: every one by default). */
export async function searchedKeys(
  set: PiiPolicySet,
  value: unknown,
  declared: ReadonlySet<string>,
  refuses: (finding: PiiFinding) => boolean = () => true,
): Promise<KeySearch> {
  const usage: UsageRecord[] = [];
  if (set.isEmpty) return { findings: [], usage };
  for (const key of freeKeysOf(value, declared)) {
    const search = await set.findInKey(key);
    usage.push(...search.usage);
    const findings = search.findings.filter(refuses);
    if (findings.length > 0) return { findings, usage };
  }
  return { findings: [], usage };
}

/** The names the DTOs declare, theirs and those of every DTO below them. */
export function namesOfDtos(dtos: Iterable<DtoClass>): ReadonlySet<string> {
  const names = new Set<string>();
  const seen = new Set<DtoClass>();
  const walk = (dto: DtoClass): void => {
    if (seen.has(dto)) return;
    seen.add(dto);
    for (const { name, element } of fieldsOf(dto)) {
      names.add(name);
      if (element?.kind === "dto") walk(element.dto);
    }
  };
  for (const dto of dtos) walk(dto);
  return names;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** The names a JSON schema declares: the keys of every `properties` in it. */
export function namesOfSchema(schema: unknown): ReadonlySet<string> {
  const names = new Set<string>();
  const walk = (part: unknown): void => {
    if (!isRecord(part)) return;
    const { properties } = part;
    if (isRecord(properties)) for (const name of Object.keys(properties)) names.add(name);
    Object.values(part).forEach(walk);
  };
  walk(schema);
  return names;
}
