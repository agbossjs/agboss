import { definedFields } from "../core/defined-fields.js";
import { KEY_TEXT_RULE_TEXT, keyTextRuleOf } from "../core/key-text-rule.js";
import type { PauseAssignee, PauseAssignment } from "./pause-contexts.js";

/**
 * Whom a pause is for, as it is given (`PauseAssignee`: a person's text, or a declared group) and as its record keeps it
 * (`PauseAssignment`: persons, groups and the one organisation they are of, apart). A plain text is always a person: a group
 * is never guessed from how an id looks.
 */

/** The most assignees one pause is for, persons and groups together. */
export const MAX_ASSIGNEES = 100;

/** What is wrong with a list of assignees: the entry's index, when it is one entry, and why. */
export interface AssigneesProblem {
  readonly index?: number;
  readonly reason: string;
}

/** The assignment part of a record, an entry of its trail or a request: no key it has no value for. */
export const assignmentOf = (from: {
  readonly [K in keyof PauseAssignment]?: PauseAssignment[K] | undefined;
}): PauseAssignment =>
  definedFields({
    assignees: from.assignees,
    assigneeGroups: from.assigneeGroups,
    assigneeOrgId: from.assigneeOrgId,
  });

/** Whether the pause is for somebody in particular: a person or a group. */
export const isForSomebody = ({ assignees = [], assigneeGroups = [] }: PauseAssignment): boolean =>
  assignees.length + assigneeGroups.length > 0;

const LIST_RULE = `assignees are a list of one to ${String(MAX_ASSIGNEES)} key's texts or groups ({ group })`;
const NO_TEXT = "an assignee is a key's text: a non-empty text, { id, orgId } or { group }";

/** The keys an entry may have beside its `id` or `group`. */
const ENTRY_KEYS: ReadonlySet<string> = new Set(["id", "group", "orgId"]);

function keyTextProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return NO_TEXT;
  const rule = keyTextRuleOf(value);
  return rule === undefined
    ? undefined
    : `an assignee is a key's text (${rule}): ${KEY_TEXT_RULE_TEXT[rule]}`;
}

const isEntryObject = (entry: unknown): entry is Readonly<Record<string, unknown>> =>
  typeof entry === "object" && entry !== null && !Array.isArray(entry);

/** Why an entry is neither a person nor a group; `undefined` when it is one. */
function entryProblem(entry: unknown): string | undefined {
  if (!isEntryObject(entry)) return keyTextProblem(entry);
  // exactly one of the two: an entry that names both, or a misspelt key, is not guessed at
  if ((entry.id === undefined) === (entry.group === undefined)) return NO_TEXT;
  if (Object.keys(entry).some((key) => !ENTRY_KEYS.has(key))) return NO_TEXT;
  return (
    keyTextProblem(entry.id ?? entry.group) ??
    (entry.orgId === undefined ? undefined : keyTextProblem(entry.orgId))
  );
}

/** The problem of a list of assignees; `undefined`: one to 100 persons and groups, none twice, all of one organisation. */
export function assigneesProblemOf(given: unknown): AssigneesProblem | undefined {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_ASSIGNEES)
    return { reason: LIST_RULE };
  const list = given as readonly unknown[];
  for (const [index, entry] of list.entries()) {
    const reason = entryProblem(entry);
    if (reason !== undefined) return { index, reason };
  }
  const read = splitOf(list as readonly PauseAssignee[]);
  if (new Set(read.persons).size + new Set(read.groups).size !== list.length)
    return { reason: "an assignee is named once" };
  return read.orgIds.size > 1
    ? { reason: "the assignees of one pause are of one organisation: one orgId" }
    : undefined;
}

function splitOf(list: readonly PauseAssignee[]) {
  const persons: string[] = [];
  const groups: string[] = [];
  const orgIds = new Set<string>();
  for (const entry of list) {
    if (typeof entry === "string") persons.push(entry);
    else {
      // a JavaScript caller may write the other key as undefined: the value decides, not the key
      const { id, group } = entry as { readonly id?: string; readonly group?: string };
      if (group !== undefined) groups.push(group);
      if (id !== undefined) persons.push(id);
      if (entry.orgId !== undefined) orgIds.add(entry.orgId);
    }
  }
  return { persons, groups, orgIds };
}

/** A checked list (`assigneesProblemOf`) as a record keeps it; an `orgId` one entry names holds for every one of them. */
export function assignmentFrom(list: readonly PauseAssignee[]): PauseAssignment {
  const { persons, groups, orgIds } = splitOf(list);
  return definedFields({
    assignees: persons.length === 0 ? undefined : persons,
    assigneeGroups: groups.length === 0 ? undefined : groups,
    assigneeOrgId: [...orgIds][0],
  });
}

const sameList = (one: readonly string[] | undefined, other: readonly string[] | undefined) =>
  one === undefined || other === undefined
    ? one === other
    : one.length === other.length && one.every((key, index) => key === other[index]);

/** Whether two assignments name the same persons, groups and organisation, in the same order. */
export const isSameAssignment = (one: PauseAssignment, other: PauseAssignment): boolean =>
  sameList(one.assignees, other.assignees) &&
  sameList(one.assigneeGroups, other.assigneeGroups) &&
  one.assigneeOrgId === other.assigneeOrgId;

/** The assignment as a person reads it: the persons, then each group as `group <id>`. */
export const assignmentLabels = (assignment: PauseAssignment): readonly string[] => [
  ...(assignment.assignees ?? []),
  ...(assignment.assigneeGroups ?? []).map((group) => `group ${group}`),
];
