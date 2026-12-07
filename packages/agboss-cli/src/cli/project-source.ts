import {
  openSourceProject,
  reachedSpecifiers,
  SourceConfigError,
  type SourceProject,
  type SourceProjectOptions,
} from "../analysis/source-project.js";
import { CliError } from "./errors.js";

/** What each way a project's tsconfig cannot be taken has to be fixed with. */
const CONFIG_ADVICE = {
  missing:
    "add a tsconfig.json at the project's root: the options its code is read with decide what a check or a digest covers",
  unreadable: "make the project's tsconfig.json readable",
  invalid: "fix the project's tsconfig.json: it has to parse whole",
} as const;

/**
 * Runs `open` on the project's source, a tsconfig it cannot take being a language error (#1467, exit 3, `source.tsconfig-<why>`): a check
 * that read the code with other options would pass on what it did not see, a digest would cover something else.
 */
function withConfig<T>(open: () => T): T {
  try {
    return open();
  } catch (error) {
    if (!(error instanceof SourceConfigError)) throw error;
    throw new CliError(
      "language",
      `source.tsconfig-${error.failure}`,
      `${error.file}: ${error.message}`,
      { hint: CONFIG_ADVICE[error.failure] },
    );
  }
}

/** The project at `options.root`, opened with its own tsconfig. */
export const openProjectSource = (options: SourceProjectOptions): SourceProject =>
  withConfig(() => openSourceProject(options));

/** The module specifiers the project's sources reach, read with its own tsconfig. */
export const reachedInProject = (options: SourceProjectOptions): ReadonlySet<string> =>
  withConfig(() => reachedSpecifiers(options));
