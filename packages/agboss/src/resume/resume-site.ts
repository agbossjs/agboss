import type { JsonSchema } from "../dto/schema.js";
import { incompatibilitiesOf } from "../federation/schema-compat.js";
import { ResumeProblemCode, type RestingPoint, type ResumeProblem } from "./resume-problems.js";
import type { ResumeNode, WorkflowResumeContract } from "./resume-snapshot.js";

/** The old and the new contract of one workflow, and the node the execution rests at: what every check reads. */
export interface Site {
  readonly point: RestingPoint;
  readonly old: WorkflowResumeContract;
  readonly next: WorkflowResumeContract;
  readonly oldNode: ResumeNode;
  readonly newNode: ResumeNode;
}

/** One channel's check of a site. */
export type Check = (site: Site) => readonly ResumeProblem[];

/** A check of what the whole workflow says, whatever node the execution rests at: it reads the two workflows only. */
export type TreeCheck = (site: Pick<Site, "point" | "old" | "next">) => readonly ResumeProblem[];

/** A problem at the site's resting point. */
export const problem = (
  site: Pick<Site, "point">,
  code: ResumeProblemCode,
  message: string,
): ResumeProblem => ({ code, workflow: site.point.workflow, node: site.point.node, message });

/** The same code and place for a list of messages. */
export const problemsOf = (
  site: Pick<Site, "point">,
  code: ResumeProblemCode,
  messages: readonly string[],
): readonly ResumeProblem[] => messages.map((message) => problem(site, code, message));

/** The DTO class names a slot holds: `XDto`, `list:XDto`, `list:oneOf(ADto,BDto)`. */
export function dtosOfSlot(slot: string): readonly string[] {
  if (slot.startsWith("list:oneOf(")) return slot.slice("list:oneOf(".length, -1).split(",");
  return [slot.startsWith("list:") ? slot.slice("list:".length) : slot];
}

/** Why the new schema of a DTO does not accept what the old one gave; empty when it does (or the old one is unknown). */
export function dtoReasons(site: Site, dto: string): readonly string[] {
  const sent = site.old.schemas[dto];
  const received = site.next.schemas[dto];
  if (sent === undefined) return [];
  if (received === undefined) return [`${dto} is no longer a DTO of the workflow`];
  return incompatibilitiesOf(received, sent).map((reason) => `${dto}: ${reason}`);
}

/** Why `received` does not accept what `sent` gave, one reason per difference. */
export const schemaReasons = (
  received: JsonSchema | undefined,
  sent: JsonSchema,
): readonly string[] =>
  received === undefined ? ["it is gone"] : incompatibilitiesOf(received, sent);

/**
 * An agent's declared loop policy across a resume (#1525, channel 6 of ADR-0043): a policy added or
 * tightened on an agent the execution may still reach is a ceiling it may already be past.
 */

type LoopPolicy = NonNullable<NonNullable<Site["old"]["nodes"][string]["agent"]>["loopPolicy"]>;

/**
 * An agent's loop policy as ceilings (#1525): each threshold a count the visit may already be past —
 * added or lowered, it is tightened —, and the window as how few calls it spares (a wider window
 * counts more of them). Only a policy that is there now tightens anything.
 */
export function loopPolicyCeilings(
  name: string,
  was: LoopPolicy | undefined,
  now: LoopPolicy | undefined,
): (readonly [string, string, number | undefined, number | undefined])[] {
  // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no rows is read as a row of letters, which no ceiling is tightened by
  if (now === undefined) return [];
  const prefix = `${name}: `;
  return (["identicalCalls", "consecutiveErrors"] as const).flatMap((threshold) => [
    [
      prefix,
      `loopPolicy.${threshold}.failAt`,
      was?.[threshold]?.failAt,
      now[threshold]?.failAt,
    ] as const,
    [
      prefix,
      `loopPolicy.${threshold}.remindAt`,
      was?.[threshold]?.remindAt,
      now[threshold]?.remindAt,
    ] as const,
  ]);
}

/**
 * What else of a kept loop policy tightens it (#1525): a wider window counts more of the visit's
 * calls, and a tool no longer ignored is counted now.
 */
export function loopPolicyWidened(
  name: string,
  was: LoopPolicy | undefined,
  now: LoopPolicy | undefined,
): string[] {
  if (was === undefined || now === undefined) return [];
  const window =
    now.windowSize > was.windowSize
      ? [
          `${name}: loopPolicy.windowSize is ${String(now.windowSize)} now, was ${String(was.windowSize)}`,
        ]
      : [];
  const counted = was.ignoreTools
    .filter((tool) => !now.ignoreTools.includes(tool))
    .map((tool) => `${name}: loopPolicy counts ${tool} now, it ignored it`);
  return [...window, ...counted];
}
