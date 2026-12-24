import { isTimeZone } from "../calendar/time-zones.js";
import { definedOf } from "../infrastructure/clock.js";
import { cronCanMatch, isCronProblem, parseCron } from "./cron-parser.js";
import { cronSlots } from "./cron-slots.js";
import { everySlots } from "./interval-slots.js";
import type { RawSlots } from "./raw-slots.js";
import type { ScheduleMeta } from "./schedule.decorator.js";

/** The cadence of a declared schedule (#1615): what is wrong with it, and the slots of one that is right. */

/** The part of a schedule that says when it fires. */
export type Cadence = Pick<ScheduleMeta, "cron" | "every" | "timeZone">;

/** The zone a cadence that names none is told in: an interval has no wall clock of its own. */
export const zoneOf = (cadence: Cadence): string => cadence.timeZone ?? "UTC";

interface CadenceProblem {
  readonly code:
    | "schedule.cron-invalid"
    | "schedule.cron-unreachable"
    | "schedule.timezone-required"
    | "schedule.timezone-invalid";
  readonly problem: string;
}

function cronProblem(cron: string): CadenceProblem | undefined {
  const spec = parseCron(cron);
  if (isCronProblem(spec)) return { code: "schedule.cron-invalid", problem: spec.problem };
  return cronCanMatch(spec)
    ? undefined
    : {
        code: "schedule.cron-unreachable",
        problem: `no calendar date matches the cron "${cron}" in any year`,
      };
}

/** Why the cadence has no slots; `undefined` when it has. The bounds of an interval are the rule's own. */
export function cadenceProblem({ cron, every, timeZone }: Cadence): CadenceProblem | undefined {
  if ((cron === undefined) === (every === undefined))
    return {
      code: "schedule.cron-invalid",
      problem: `it has ${cron === undefined ? "neither cron nor every" : "both cron and every"} — a schedule has one cadence`,
    };
  if (cron !== undefined && timeZone === undefined)
    return {
      code: "schedule.timezone-required",
      problem: `a cron is read on a wall clock — name its time zone: timeZone: "Europe/Berlin"`,
    };
  if (timeZone !== undefined && !isTimeZone(timeZone))
    return {
      code: "schedule.timezone-invalid",
      problem: `timeZone ${JSON.stringify(timeZone)} is no IANA time zone`,
    };
  return cron === undefined ? undefined : cronProblem(cron);
}

/** The slots of a cadence the assembly's rules let through. */
export function slotsOf(cadence: Cadence): RawSlots {
  const { cron, every } = cadence;
  if (cron === undefined)
    return everySlots(definedOf(every, "a schedule without a cron has an interval"));
  const spec = parseCron(cron);
  if (isCronProblem(spec)) throw new TypeError(spec.problem);
  return cronSlots(spec, zoneOf(cadence));
}

const SPEC = /^(?:every (?<every>\d+) ms|cron "(?<cron>[^"]*)" in (?<timeZone>\S+))$/;

/** The slots of a cadence written as one text (`cadenceSpecOf`); `undefined` for one this build cannot read. */
export function slotsOfSpec(spec: string): RawSlots | undefined {
  const { every, cron, timeZone } = SPEC.exec(spec)?.groups ?? {};
  if (Number(every) > 0) return everySlots(Number(every));
  if (cron === undefined || cadenceProblem({ cron, timeZone }) !== undefined) return undefined;
  return slotsOf({ cron, timeZone });
}

/** `cron "0 9 * * 1-5" in Europe/Berlin`, `every 300000 ms`: a cadence as one text, equal for equal cadences. */
export const cadenceSpecOf = (cadence: Cadence): string =>
  cadence.cron === undefined
    ? `every ${String(cadence.every)} ms`
    : `cron "${cadence.cron}" in ${zoneOf(cadence)}`;
