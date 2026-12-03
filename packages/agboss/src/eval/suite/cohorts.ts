import { turnsOfCase, type EvalCase } from "./cases.js";
import type { EvalSlicePath } from "./policy.js";

/**
 * The cohorts of a case (#864, #1480): `<dimension>:<value>` ids a report slices its pass rate by. Every case
 * is in the suite's `*`; its `tags` are cohorts (`region:eu` as written, a bare `refund` as `tag:refund`); an
 * invariant is in `invariant:true`; and each slice of the suite reads a dimension from the case — a missing,
 * `null` or non-primitive value is `<dimension>:_unset`, never dropped.
 */

/** The cohort every case is in. */
export const ALL_COHORT = "*";

/** The cohort of the cases written as invariants: its tolerance is 0. */
export const INVARIANT_COHORT = "invariant:true";

const COHORT_ID = /^[A-Za-z][\w-]*:[^\s]+$/u;

/** The value at a dotted path of `value`; `undefined` where a step is not an object. */
function readPath(value: unknown, path: string): unknown {
  let at: unknown = value;
  for (const step of path.split(".")) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, step);
  }
  return at;
}

/** The root and the dotted path of a slice path: `input.region` → `input`, `region`. */
export function slicePartsOf(path: string): { readonly root: string; readonly rest: string } {
  const dot = path.indexOf(".");
  return { root: path.slice(0, dot), rest: path.slice(dot + 1) };
}

/** Whether a path is a slice path: a known root, a dotted path of identifiers after it. */
export const isSlicePath = (path: unknown): path is EvalSlicePath =>
  typeof path === "string" &&
  /^(?:input|tenant|execution)\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/u.test(path);

/** The value a slice path reads from a case: its last turn's input, its tenant or its execution values. */
function sliceValueOf(
  written: EvalCase,
  suite: { readonly tenant?: unknown; readonly execution?: unknown },
  path: string,
): unknown {
  const { root, rest } = slicePartsOf(path);
  const turns = turnsOfCase(written);
  const sources: Readonly<Record<string, unknown>> = {
    input: turns.at(-1)?.input,
    tenant: written.tenant ?? suite.tenant,
    execution: written.execution ?? suite.execution,
  };
  return readPath(sources[root], rest);
}

const isPrimitive = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** The cohort a slice puts a case in: the value of its dimension, or `_unset`. */
export function sliceCohortOf(
  dimension: string,
  path: string,
  written: EvalCase,
  suite: { readonly tenant?: unknown; readonly execution?: unknown },
): string {
  const value = sliceValueOf(written, suite, path);
  return `${dimension}:${isPrimitive(value) ? String(value) : "_unset"}`;
}

/** The cohorts of a case, sorted, each once. */
export function cohortsOf(
  suite: {
    readonly slices?: Readonly<Record<string, string>> | undefined;
    readonly tenant?: unknown;
    readonly execution?: unknown;
  },
  written: EvalCase,
): readonly string[] {
  const own = (written.tags ?? []).map((tag) => (COHORT_ID.test(tag) ? tag : `tag:${tag}`));
  const sliced = Object.entries(suite.slices ?? {}).map(([dimension, path]) =>
    sliceCohortOf(dimension, path, written, suite),
  );
  const found = [
    ALL_COHORT,
    ...(written.isInvariant === true ? [INVARIANT_COHORT] : []),
    ...own,
    ...sliced,
  ];
  return [...new Set(found)].sort();
}
