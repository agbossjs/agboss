import type { ActionSpec, Path, Program, Step } from "./program.js";

/**
 * #1456: shrinking a failing program. Every candidate is the program with one piece taken away — a
 * step, a side path, a branch, a read, a route (a router given up for one of its routes); a candidate
 * the builder refuses simply does not fail. `minimise` keeps the first candidate that still fails and
 * starts again, until no candidate does: the program printed is one nothing can be taken from.
 */

function actionVariants(action: ActionSpec): readonly ActionSpec[] {
  return action.reads.map((_, index) => ({
    ...action,
    reads: action.reads.filter((__, at) => at !== index),
  }));
}

function stepVariants(step: Step): readonly Step[] {
  const handler = step.onError;
  const withoutHandler: readonly Step[] = handler === undefined ? [] : [withoutHandlerOf(step)];
  const handlerShrunk =
    handler === undefined ? [] : pathVariants(handler).map((onError) => ({ ...step, onError }));
  const own: readonly Step[] =
    step.t === "act"
      ? actionVariants(step.action).map((action) => ({ ...step, action }))
      : [
          ...step.branches.flatMap((branch, index) => [
            ...(step.branches.length > 2
              ? [{ ...step, branches: step.branches.filter((_, at) => at !== index) }]
              : []),
            ...(branch.skip
              ? [
                  {
                    ...step,
                    branches: step.branches.map((one, at) =>
                      at === index ? { ...one, skip: false } : one,
                    ),
                  },
                ]
              : []),
            ...actionVariants(branch.action).map((action) => ({
              ...step,
              branches: step.branches.map((one, at) => (at === index ? { ...one, action } : one)),
            })),
          ]),
        ];
  return [...withoutHandler, ...handlerShrunk, ...own];
}

/** The step with its side path taken away. */
function withoutHandlerOf(step: Step): Step {
  return step.t === "act"
    ? { t: "act", action: step.action }
    : { t: "par", branches: step.branches };
}

export function pathVariants(path: Path): readonly Path[] {
  const steps = path.steps.flatMap((step, index) => [
    { ...path, steps: path.steps.filter((_, at) => at !== index) },
    ...stepVariants(step).map((one) => ({
      ...path,
      steps: path.steps.map((same, at) => (at === index ? one : same)),
    })),
  ]);
  if (path.end.t === "finish") return steps;
  const { router, routes } = path.end;
  const collapsed = routes.map((route): Path => ({
    steps: [...path.steps, ...route.steps],
    end: route.end,
  }));
  const dropped =
    routes.length > 2
      ? routes.map((_, index): Path => ({
          ...path,
          end: { t: "route", router, routes: routes.filter((__, at) => at !== index) },
        }))
      : [];
  const inside = routes.flatMap((route, index) =>
    pathVariants(route).map((one): Path => ({
      ...path,
      end: { t: "route", router, routes: routes.map((same, at) => (at === index ? one : same)) },
    })),
  );
  return [...collapsed, ...dropped, ...steps, ...inside];
}

/** The smallest program (by this greedy walk) for which `fails` still holds. */
export async function minimise(
  program: Program,
  fails: (candidate: Program) => Promise<boolean>,
): Promise<Program> {
  let current = program;
  for (let progress = true; progress;) {
    progress = false;
    for (const path of pathVariants(current.path)) {
      const candidate: Program = { ...current, path };
      if (await fails(candidate)) {
        current = candidate;
        progress = true;
        break;
      }
    }
  }
  return current;
}
