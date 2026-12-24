import type { BuiltApp } from "../app/create-app.js";
import { isClassProvider, type Class } from "../components/injection.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { moduleOf } from "../components/module.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * #1615: a `buildInput` that is a property is on no prototype: the assembly's rules did not see it, nor what it takes and gives. It
 * is refused by its name, never left out in silence.
 */
function refusePropertyInput(cls: Class, schedule: unknown): void {
  if (!Object.hasOwn(schedule as object, "buildInput")) return;
  throw new ConfigError.Option({
    message: `@Schedule ${cls.name}: buildInput is a property — write it as a method: buildInput(tick) { … }`,
  });
}

/** The providers of the application's modules, but for those of the workflows a test leaves out. */
function createProviders(assembled: AssembledApplication, first: BuiltApp): void {
  for (const module of assembled.modules) {
    if (module.isLeftOut === true) continue;
    for (const provider of module.providers) {
      if (typeof provider === "function") first.app.resolve(provider);
      // a class for a token (#891): created now too, under its token, its hooks with the rest
      else if (isClassProvider(provider)) first.app.resolve(provider.useClass);
    }
  }
}

/**
 * Every class the application and its workflows list (providers, budgets, schedules), created now — one
 * instance each, so a missing dependency fails at start and every one gets its hooks.
 */
export function createListed(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
): void {
  const [first] = workflows;
  if (first === undefined) return;
  createProviders(assembled, first);
  for (const cls of assembled.schedules) refusePropertyInput(cls, first.app.resolve(cls));
  // a workflow's own services (#1324) are created in its container, each workflow's alone
  for (const workflow of workflows) {
    for (const service of moduleOf(workflow.bundle.graph.type).services ?? []) {
      if (typeof service === "function") workflow.app.resolve(service);
    }
  }
}
