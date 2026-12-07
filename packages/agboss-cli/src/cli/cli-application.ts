import type { Class } from "@agboss/core";
import type { AssembledWorkflow } from "@agboss/core/internal";
import {
  applicationOf,
  loadApplicationClass,
  startsOfApplication,
  type ApplicationStart,
  type AssembledApplication,
} from "@agboss/core/internal";
import { applicationPathOf, type ApplicationPath } from "./application-path.js";
import { loadOptions, trustedEnvOf, type CommandContext } from "./context.js";
import { isCiEnvironment } from "../eval/judge-gate-trust.js";
import { loadProjectEnv } from "./project-env.js";
import { startOf } from "./start-choice.js";

/**
 * Whether a command may read the project's `.env`: not `agboss gate …`, and not any command run by a CI system
 * (judged by the process's own environment, never the file's) — a day-0 convenience of a person's machine.
 */
export const readsProjectEnv = (context: Pick<CommandContext, "command" | "io">): boolean =>
  context.command.split(" ")[0] !== "gate" && !isCiEnvironment(trustedEnvOf(context.io));

/**
 * The application a command works on (#268): the module of its path loaded, its starts read from
 * the decorators. Commands that run one workflow choose it by `--start`; the others work on every
 * workflow of the application.
 */
export interface CliApplication {
  readonly path: ApplicationPath;
  readonly application: Class;
  readonly starts: readonly ApplicationStart[];
}

/** The `@Application` of `--application` / `package.json`, and its starts. */
export async function loadCliApplication(
  context: CommandContext,
  { projectEnv = true }: { readonly projectEnv?: boolean } = {},
): Promise<CliApplication> {
  const path = applicationPathOf(context);
  // the language layer reads the source alone: no `.env` of the machine (#1464); nor does a gate or a CI run,
  // whose whole environment is the runner's: the `.env` is written by the change under review (#863)
  if (projectEnv && readsProjectEnv(context))
    loadProjectEnv(context.io.env, path.file, context.warn);
  const application = await loadApplicationClass(path.file, loadOptions(context));
  return {
    path,
    application,
    starts: startsOfApplication(application, `agboss ${context.command}`),
  };
}

/** The application with the start `--start` names (the only one when it has one). */
export interface ChosenStart extends CliApplication {
  readonly start: ApplicationStart;
}

export async function loadChosenStart(context: CommandContext): Promise<ChosenStart> {
  const loaded = await loadCliApplication(context);
  return { ...loaded, start: startOf(context, loaded.starts) };
}

/**
 * The whole application assembled as `createApp` assembles it (no instance, nothing started).
 * `withoutSecrets`: for a command that reads what the application is and never runs it (`eval surfaces`,
 * `eval review`, `gate check`; #1466 decision 97) — the idempotency and PII secrets, which only a running
 * instance needs, are not asked for, so the command works with no provider key and no `defineEnv` secret.
 */
export const assembleApplication = (
  context: CommandContext,
  loaded: CliApplication,
  profile?: string | readonly string[],
  { withoutSecrets = false }: { readonly withoutSecrets?: boolean } = {},
): Promise<AssembledApplication> =>
  applicationOf(
    loaded.application,
    {
      profile,
      processEnv: context.io.env,
      ...(withoutSecrets ? { withoutIdempotencyKeys: true as const } : {}),
    },
    `agboss ${context.command}`,
  );

/** The assembled workflow a start opens (the application assembles every one it runs). */
export function workflowOfStart(
  assembled: AssembledApplication,
  start: ApplicationStart,
): AssembledWorkflow {
  const found = assembled.workflows.find((workflow) => workflow.config.name === start.workflow);
  if (found === undefined)
    throw new Error(`${start.workflow} is not assembled in ${assembled.name}`);
  return found;
}
