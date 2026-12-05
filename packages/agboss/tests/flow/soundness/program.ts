/**
 * #1456: a generated program as plain data — the grammar the generator draws from, the builder turns
 * into decorated classes and the reference interpreter runs. A program is a tree: every node is visited
 * at most once in a run, so a script (one decision per node) is a whole run.
 *
 * Slots: `m` is the start's message; `0`…`4` are the pool DTOs. An action reads slots (optional or
 * required) and writes one pool DTO. The finish reads the pool DTO it outputs.
 */

export type Slot = "m" | "0" | "1" | "2" | "3" | "4";
export const POOL_SLOTS: readonly Slot[] = ["0", "1", "2", "3", "4"];

export interface Read {
  readonly slot: Slot;
  readonly optional: boolean;
}

export interface ActionSpec {
  readonly id: string;
  readonly reads: readonly Read[];
  readonly writes: Slot;
}

/** `.toAction(A)` and the side path its failure takes (`.onError(StepError, …)`). */
export interface ActStep {
  readonly t: "act";
  readonly action: ActionSpec;
  readonly onError?: Path;
}

/**
 * `.inParallel([…]).join()`: each branch's answer joins the scope; a failed `skip` branch leaves its
 * place empty, any other failure fails the launch (handled by `onError`, the join's side path).
 */
export interface ParStep {
  readonly t: "par";
  readonly branches: readonly { readonly action: ActionSpec; readonly skip: boolean }[];
  readonly onError?: Path;
}

export type Step = ActStep | ParStep;

export interface FinishSpec {
  readonly id: string;
  readonly reads: Slot;
}

/** The end of a path: a finish, or a router whose routes are paths of their own. */
export type End =
  | { readonly t: "finish"; readonly finish: FinishSpec }
  | {
      readonly t: "route";
      readonly router: { readonly id: string };
      readonly routes: readonly Path[];
    };

export interface Path {
  readonly steps: readonly Step[];
  readonly end: End;
}

export interface Program {
  /** A name that makes the program's components unique. */
  readonly name: string;
  readonly path: Path;
}

/** One decision per node of a run: a router's route, whether an action fails. */
export interface Script {
  readonly routes: Readonly<Record<string, number>>;
  readonly fails: readonly string[];
}

/** A construct of the grammar, for the coverage report (AC3). */
export const CONSTRUCTS = [
  "to-action",
  "optional-input",
  "rewrite-slot",
  "on-error-side-path",
  "router-on-route",
  "in-parallel-join",
  "parallel-skip",
  "join-on-error",
  "finish",
] as const;
export type Construct = (typeof CONSTRUCTS)[number];

export function actionsOf(path: Path): readonly ActionSpec[] {
  const own = path.steps.flatMap((step): readonly ActionSpec[] => [
    ...(step.t === "act" ? [step.action] : step.branches.map((branch) => branch.action)),
    ...(step.onError === undefined ? [] : actionsOf(step.onError)),
  ]);
  const end = path.end.t === "route" ? path.end.routes.flatMap(actionsOf) : [];
  return [...own, ...end];
}

/** The actions that may fail in a run: any action with a handler, any skip branch, any branch of a launch. */
export function failable(path: Path): readonly string[] {
  return actionsOf(path).map((action) => action.id);
}

export function routersOf(path: Path): readonly { readonly id: string; readonly routes: number }[] {
  const own = path.steps.flatMap((step) =>
    step.onError === undefined ? [] : routersOf(step.onError),
  );
  const end =
    path.end.t === "route"
      ? [
          { id: path.end.router.id, routes: path.end.routes.length },
          ...path.end.routes.flatMap(routersOf),
        ]
      : [];
  return [...own, ...end];
}

const actionsOfStep = (step: Step): readonly ActionSpec[] =>
  step.t === "act" ? [step.action] : step.branches.map((branch) => branch.action);

function stepConstructs(step: Step, found: Set<Construct>): void {
  found.add("to-action");
  if (actionsOfStep(step).some((action) => action.reads.some((read) => read.optional)))
    found.add("optional-input");
  if (step.t === "act") {
    if (step.onError !== undefined) found.add("on-error-side-path");
    return;
  }
  found.add("in-parallel-join");
  if (step.branches.some((branch) => branch.skip)) found.add("parallel-skip");
  if (step.onError !== undefined) found.add("join-on-error");
}

/** Whether a slot is written twice on one path. */
function rewrites(path: Path, written: ReadonlySet<Slot>): boolean {
  let seen = written;
  for (const step of path.steps) {
    const slots = actionsOfStep(step).map((action) => action.writes);
    if (slots.some((slot) => seen.has(slot))) return true;
    if (step.onError !== undefined && rewrites(step.onError, seen)) return true;
    seen = new Set([...seen, ...slots]);
  }
  return path.end.t === "route" && path.end.routes.some((route) => rewrites(route, seen));
}

export function constructsOf(program: Program): ReadonlySet<Construct> {
  const found = new Set<Construct>();
  const walk = (path: Path): void => {
    for (const step of path.steps) {
      stepConstructs(step, found);
      if (step.onError !== undefined) walk(step.onError);
    }
    if (path.end.t === "finish") found.add("finish");
    else {
      found.add("router-on-route");
      path.end.routes.forEach(walk);
    }
  };
  walk(program.path);
  if (rewrites(program.path, new Set())) found.add("rewrite-slot");
  return found;
}
