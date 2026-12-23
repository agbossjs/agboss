import { StepError } from "../../../src/core/error-families/step-errors.js";
import { AGBossError } from "../../../src/core/errors.js";
import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import {
  Action,
  DecidedBy,
  optional,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { PathSource } from "../../../src/flow/ast.js";
import { fromSource, subPathFrom, type PathBuilder } from "../../../src/flow/path-builder.js";
import { skip } from "../../../src/flow/parallel-step.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";
import { WorkflowStartTextDto } from "../fixtures/dtos.js";
import { dtoOf } from "./pool.js";
import { runState } from "./run-state.js";
import type { ActionSpec, Path, Program, Slot } from "./program.js";
import { seconds, days } from "../../../src/units/index.js";

/** #1456: turns a `Program` into decorated classes — what the analyser reads and the runtime runs. */

/** The error the scripted actions throw. */
export class ScriptedFailure extends AGBossError {
  static override readonly code: string = "test.soundness-scripted-failure";
}

export interface Built {
  readonly program: Program;
  readonly start: Class;
  readonly workflow: Class;
  readonly application: Class;
  readonly nodes: ReadonlyMap<string, Class>;
}

const side = (): PathBuilder<undefined> => subPathFrom({ kind: "side" });
const fieldOf = (slot: Slot): string => `f${slot}`;

function actionOf(program: Program, spec: ActionSpec): Class {
  const input = Object.fromEntries(
    spec.reads.map((read) => [
      fieldOf(read.slot),
      read.optional ? optional(dtoOf(read.slot)) : dtoOf(read.slot),
    ]),
  );
  const fields = spec.reads.map((read) => read.slot);
  @Action({
    name: `${program.name}-${spec.id}-action`,
    description: "A generated action",
    effect: "read-only",
    input,
    output: dtoOf(spec.writes),
  })
  class GeneratedAction {
    execute(received: Readonly<Record<string, unknown>>): { text: string } {
      runState.log.push({
        node: spec.id,
        saw: Object.fromEntries(
          fields.map((slot) => [slot, received[fieldOf(slot)] !== undefined]),
        ),
      });
      if (runState.script.fails.includes(spec.id)) throw new ScriptedFailure(`${spec.id} broke`);
      return { text: spec.id };
    }
  }
  return GeneratedAction;
}

export function buildProgram(program: Program): Built {
  const nodes = new Map<string, Class>();
  /** Every action's class is made once: the router's target and the fold's step are one class. */
  const classOf = (spec: ActionSpec): Class => {
    const known = nodes.get(spec.id);
    if (known !== undefined) return known;
    const fresh = actionOf(program, spec);
    nodes.set(spec.id, fresh);
    return fresh;
  };

  @WorkflowStart({
    name: `${program.name}-workflow-start`,
    description: "A generated run",
    input: WorkflowStartTextDto,
  })
  class GeneratedStart {}

  const finishes = new Map<string, Class>();
  const finishOf = (id: string, reads: Slot): Class => {
    const known = finishes.get(id);
    if (known !== undefined) return known;
    @WorkflowFinish({
      name: `${program.name}-${id}-workflow-finish`,
      description: "A generated finish",
      output: dtoOf(reads),
    })
    class GeneratedFinish {}
    finishes.set(id, GeneratedFinish);
    nodes.set(id, GeneratedFinish);
    return GeneratedFinish;
  };

  const routerOf = (id: string, routes: readonly Path[]): Class => {
    const known = nodes.get(id);
    if (known !== undefined) return known;
    const targets = routes.map((route) => firstOf(route)) as [Class, ...Class[]];
    @Router({
      name: `${program.name}-${id}-router`,
      description: "A generated router",
      decidedBy: DecidedBy.Code,
      input: { message: WorkflowStartTextDto },
      routes: targets,
    })
    class GeneratedRouter {
      route(): unknown {
        const chosen = runState.script.routes[id] ?? 0;
        runState.log.push({ node: id, saw: {} });
        return targets[chosen % targets.length];
      }
    }
    nodes.set(id, GeneratedRouter);
    return GeneratedRouter;
  };

  /** The class a path starts at: its first action, or its finish. */
  const firstOf = (path: Path): Class => {
    const first = path.steps[0];
    if (first === undefined) {
      return path.end.t === "finish"
        ? finishOf(path.end.finish.id, path.end.finish.reads)
        : routerOf(path.end.router.id, path.end.routes);
    }
    if (first.t !== "act") throw new TypeError("a side path starts at an action");
    return classOf(first.action);
  };
  const fold = (initial: PathBuilder | undefined, path: Path): PathBuilder => {
    let builder = initial;
    const start = (): PathBuilder => builder ?? side();
    for (const step of path.steps) {
      if (step.t === "act") {
        builder = start().toAction(classOf(step.action));
        if (step.onError !== undefined)
          builder = builder.onError(StepError, fold(undefined, step.onError));
      } else {
        const branches = step.branches.map((branch) => {
          const target = side().toAction(classOf(branch.action));
          return branch.skip ? target.onError(StepError, skip()) : target;
        });
        builder = start().inParallel(branches).join();
        if (step.onError !== undefined)
          builder = builder.onError(StepError, fold(undefined, step.onError));
      }
    }
    if (path.end.t === "finish")
      return start().toFinish(finishOf(path.end.finish.id, path.end.finish.reads));
    const router = routerOf(path.end.router.id, path.end.routes);
    let routed = start().toRouter(router);
    for (const route of path.end.routes) routed = routed.onRoute(fold(undefined, route));
    return routed;
  };

  const main = fold(
    fromSource({ kind: ComponentKind.WorkflowStart, node: GeneratedStart }),
    program.path,
  ) as PathBuilder<PathSource>;

  @Workflow({
    name: `${program.name}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    defaults: { actions: { timeout: seconds(30) } },
    flow: [main],
  })
  class GeneratedWorkflow {}

  @Application({
    name: `${program.name}-application`,
    version: "1.0.0",
    workflows: [GeneratedWorkflow],
    budgets: TEST_BUDGETS,
  })
  class GeneratedApplication {}

  return {
    program,
    start: GeneratedStart,
    workflow: GeneratedWorkflow,
    application: GeneratedApplication,
    nodes,
  };
}
