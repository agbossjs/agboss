import { Integer } from "../../../src/dto/index.js";
import type { Class } from "../../../src/components/injection.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";
import {
  Action,
  DecidedBy,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { days, seconds } from "../../../src/units/index.js";

/**
 * #1756 — components made by functions, for flows with as many bookings as a test asks for: every step reads the start's
 * `RequestDto` unless told otherwise. The options are the decorators' own; their compile-time checks are not the subject here.
 */

export class RequestDto {
  @Integer({ prompt: "the request's number" })
  id!: number;
}

const timeout = seconds(30);

/** The class under the name its component's rules ask for: `book-action` → `BookAction`. */
function named(component: Class, name: string): Class {
  const value = name.replaceAll(/(?:^|-)([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
  return Object.defineProperty(component, "name", { value });
}

type Run = (input: never) => unknown;
/** The options, or what they are once the class exists: an action that names itself needs it. */
type Options = object | ((self: Class) => object);

export function actionOf(name: string, options: Options = {}, run: Run = () => undefined): Class {
  class Step {
    execute(input: unknown): Promise<unknown> {
      return Promise.resolve(input as never)
        .then(run);
    }
  }
  Action({
    name,
    description: "a step",
    timeout,
    effect: "read-only",
    input: { request: RequestDto },
    ...(typeof options === "function" ? options(Step) : options),
  } as never)(Step as never);
  return named(Step, name);
}

export const undoOf = (name: string, options: object = {}, run?: Run): Class =>
  actionOf(name, { effect: "idempotent", deps: [FencedEffectRepository], ...options }, run);

export const bookingOf = (
  name: string,
  undo: Class,
  options: object = {},
  run?: Run,
): Class =>
  actionOf(
    name,
    {
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      compensateWith: undo,
      ...options,
    },
    run,
  );

export function routerOf(
  name: string,
  routes: readonly Class[],
  options: object = {},
  pick: () => Class | undefined = () => routes[0],
): Class {
  class Picker {
    route(): Promise<Class | undefined> {
      return Promise.resolve(pick());
    }
  }
  Router({
    name,
    description: "picks the next step",
    decidedBy: DecidedBy.Code,
    timeout,
    input: { request: RequestDto },
    routes,
    ...options,
  } as never)(Picker as never);
  return named(Picker, name);
}

export function startOf(name: string, input: Class = RequestDto): Class {
  @WorkflowStart({ name, description: "a request", input } as never)
  class Start {}
  return named(Start, name);
}

export function finishOf(name: string, output: Class = RequestDto): Class {
  @WorkflowFinish({ name, description: "an end", output } as never)
  class Finish {}
  return named(Finish, name);
}

export function workflowOf(name: string, flow: readonly PathBuilder[]): Class {
  @Workflow({
    name,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    executionLimits: { maxSteps: 200 },
    flow,
  } as never)
  class Flow {}
  return named(Flow, name);
}
