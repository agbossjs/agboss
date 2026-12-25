import { isHeldOtherwiseSorted } from "../core/order.js";
import { reach, walkFrom } from "./resume-flow.js";
import { ResumeProblemCode } from "./resume-problems.js";
import { SeenStatus, type ResumeNode, type ResumeRead } from "./resume-snapshot.js";
import {
  dtoReasons,
  dtosOfSlot,
  problem,
  problemsOf,
  type Check,
  type Site,
} from "./resume-site.js";

/**
 * Channel 1 of ADR-0043: what the path scope holds, the answer a pause target is validated as, and the open undo
 * entries with the snapshots their undo reads.
 */

/** What a node of the contract reads; none for a name it has no node of. */
const readsAt = (contract: Site["next"], name: string): readonly ResumeRead[] =>
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no reads has no slot, so it reads none and no scope lacks it
  contract.nodes[name]?.reads ?? [];

const heldSlots = (site: Site): ReadonlySet<string> =>
  new Set(site.oldNode.scopes.flatMap((scope) => scope.map(({ slot }) => slot)));

/** A value the checkpoint holds that a node reached from the resting point reads as a DTO that does not accept it. */
export const scopeValues: Check = (site) => {
  const reached = reach(site.next.edges, [site.point.node]);
  const read = new Set(
    [...reached].flatMap((name) => readsAt(site.next, name).map((one) => one.slot)),
  );
  return [...heldSlots(site)]
    .filter((slot) => read.has(slot))
    .flatMap((slot) =>
      problemsOf(
        site,
        ResumeProblemCode.IncompatibleScope,
        dtosOfSlot(slot).flatMap((dto) =>
          dtoReasons(site, dto).map((reason) => `${slot}: ${reason}`),
        ),
      ),
    );
};

/** Whether the scope leaves a read without its value. */
function lacks(status: SeenStatus | undefined, isRequired: boolean): boolean {
  if (status === undefined || status === SeenStatus.Maybe) return isRequired;
  return status === SeenStatus.Outdated;
}

/** Whether a node cannot read a slot in a scope: it lacks it, or holds it under a name another locale sorted. */
const isUnread = (scope: ReadonlyMap<string, SeenStatus>, read: ResumeRead): boolean =>
  lacks(scope.get(read.slot), read.isRequired) ||
  (!scope.has(read.slot) && isHeldOtherwiseSorted(scope.keys(), read.slot));

/** A value a node after the resting point reads that neither the checkpoint nor a step on the way provides. */
export const reads: Check = (site) => {
  const walk = walkFrom(site.next, site.point.node, site.oldNode.scopes);
  if (walk.isTooLarge)
    return [
      problem(
        site,
        ResumeProblemCode.AnalysisTooLarge,
        "the new build's graph reaches too many scopes from here to be walked",
      ),
    ];
  return [...walk.scopes].flatMap(([name, scopes]) =>
    readsAt(site.next, name)
      .filter((read) => scopes.some((scope) => isUnread(scope, read)))
      .map((read) =>
        problem(
          site,
          ResumeProblemCode.MissingValue,
          `${name} reads ${read.slot}, which the execution does not hold on every way there`,
        ),
      ),
  );
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The required fields of the old answer that the new one no longer has: a channel built for the old shape still sends them. */
function removedFields(site: Site, dto: string): readonly string[] {
  const sent = site.old.schemas[dto];
  const received = site.next.schemas[dto];
  if (!isRecord(sent) || !isRecord(received)) return [];
  const required = Array.isArray(sent.required) ? (sent.required as readonly unknown[]) : [];
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no keys is the name of no required field
  const kept = isRecord(received.properties) ? Object.keys(received.properties) : [];
  return required.filter(
    (name): name is string => typeof name === "string" && !kept.includes(name),
  );
}

/** The reasons the new build cannot read one DTO of the old answer. */
function answerReasons(site: Site, dto: string, now: readonly string[]): readonly string[] {
  if (!now.includes(dto))
    return [
      `${dto} is no longer an answer of ${site.point.node} (it answers with ${now.join(", ") || "nothing"})`,
    ];
  const gone = removedFields(site, dto).map(
    (field) => `${dto}: ${field} is a required field of the answer that the new DTO no longer has`,
  );
  return [...dtoReasons(site, dto), ...gone].map(
    (reason) => `the answer of ${site.point.node}: ${reason}`,
  );
}

/** The answer DTO of an external task, as the old one's value is read by the new. */
export const answers: Check = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.IncompatibleAnswer,
    (site.oldNode.answer ?? []).flatMap((dto) =>
      answerReasons(site, dto, site.newNode.answer ?? []),
    ),
  );

type Undo = NonNullable<ResumeNode["undo"]>;

/** The actions that may have run before the resting node and left an open undo entry, with their undo. */
const undoable = (site: Site): readonly (readonly [string, Undo])[] =>
  Object.entries(site.old.nodes).flatMap(([name, node]) =>
    node.undo !== undefined &&
    name !== site.point.node &&
    reach(site.old.edges, [name]).has(site.point.node)
      ? [[name, node.undo] as const]
      : [],
  );

/** Why the new undo of an action cannot undo the entries the old build left open. */
function undoReasons(site: Site, was: Undo, now: Undo | undefined): readonly string[] {
  if (now === undefined) return ["no longer declares an undo, and an open entry of it may wait"];
  if (now.compensator !== was.compensator)
    return [`its undo is ${now.compensator} now, the open entries name ${was.compensator}`];
  if (now.committer !== was.committer)
    return [
      `its committer is ${now.committer ?? "none"} now, the open entries name ${was.committer ?? "none"}`,
    ];
  return now.reads.flatMap((slot) =>
    was.reads.includes(slot)
      ? dtosOfSlot(slot).flatMap((dto) =>
          dtoReasons(site, dto).map((reason) => `${slot}: ${reason}`),
        )
      : [
          `${now.compensator} reads ${slot}, which the open entries do not hold (they hold ${was.reads.join(", ") || "nothing"})`,
        ],
  );
}

/** What an open undo entry holds and what the new build's undo reads. */
export const compensations: Check = (site) =>
  undoable(site).flatMap(([name, was]) =>
    problemsOf(
      site,
      ResumeProblemCode.IncompatibleCompensation,
      undoReasons(site, was, site.next.nodes[name]?.undo).map((reason) => `${name}: ${reason}`),
    ),
  );

/**
 * A node that may rest at an ask for a missing required input (#1571): the answer was validated as the field's DTO
 * of the old build, so the new build must still read each required field and a DTO that accepts what the old one did.
 */
export const askedInputs: Check = (site) => {
  if (site.oldNode.askMissingInput !== true) return [];
  return site.oldNode.reads
    .filter((read) => read.isRequired)
    .flatMap((read) => {
      const now = site.newNode.reads.find((one) => one.slot === read.slot);
      if (now === undefined)
        return problemsOf(site, ResumeProblemCode.IncompatibleAnswer, [
          `the ask for ${read.slot} may be open, and ${site.point.node} no longer reads it`,
        ]);
      return problemsOf(
        site,
        ResumeProblemCode.IncompatibleAnswer,
        dtosOfSlot(read.slot).flatMap((dto) =>
          dtoReasons(site, dto).map((reason) => `the ask for ${read.slot}: ${reason}`),
        ),
      );
    });
};
