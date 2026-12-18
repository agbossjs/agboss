import type { SourceComponent } from "./components.js";
import { frameworkBaseOf } from "./components.js";
import { ambientUsesOf } from "./ambient.js";
import { allowsAmbient, closureOf } from "./effects/code.js";
import { at } from "./effects/model.js";
import type { SourceProject } from "./source-project.js";

/**
 * `[log.raw-console]` (#1610): a component that writes to the global `console` — itself or through a
 * helper of the project it imports — bypasses the application's `@PiiPolicy` masking and the trace
 * correlation of its step. `StepLogger` (`deps: [StepLogger]`) does both. A warning, not an error: it
 * becomes one under `agboss gate` with `language: { warnings: error }`.
 *
 * Found by the checker, not by spelling (#997): a local `const console = …`, a parameter or an import
 * named `console` is the project's own and is not reported. Exempt: a class that is a logger itself
 * (`extends Logger`) — it is where the line is finally written — and a class marked
 * `@AllowAmbientEffects({ reason })`.
 */

/** One raw console use a component holds. */
export interface RawConsoleFinding {
  readonly component: SourceComponent;
  /** The first use: the project file and its 1-based line. */
  readonly file: string;
  readonly line: number;
  /** The chains used, sorted: `console.log`, `console.warn`. */
  readonly chains: readonly string[];
}

/** The framework loggers: a class that extends one writes the line itself. */
const LOGGER_BASES: ReadonlySet<string | undefined> = new Set<string | undefined>([
  "Logger",
  "ConsoleLogger",
  "JsonLogger",
  "SilentLogger",
]);

/**
 * What only lists components: its closure is every component it lists, so a console of theirs would be told
 * again under it, at the price of walking the whole application.
 */
const COMPOSITIONS: ReadonlySet<string> = new Set(["Application", "Workflow"]);

const isLogger = (component: SourceComponent): boolean =>
  LOGGER_BASES.has(frameworkBaseOf(component.declaration));

/** The raw console uses of a component's closure; none for an exempt class. */
export function rawConsoleFindingsOf(
  project: SourceProject,
  component: SourceComponent,
): readonly RawConsoleFinding[] {
  if (
    COMPOSITIONS.has(component.decorator) ||
    isLogger(component) ||
    allowsAmbient(component.declaration)
  )
    return [];
  const { statements } = closureOf(project, component.declaration);
  const uses = statements
    .flatMap((statement) => ambientUsesOf(project, statement))
    .filter((use) => use.name === "console");
  const [first] = uses;
  if (first === undefined) return [];
  return [
    {
      component,
      ...at(project, first.node),
      chains: [...new Set(uses.map((use) => use.chain))].sort(),
    },
  ];
}

/** The text of a finding. */
export const rawConsoleMessageOf = (found: RawConsoleFinding): string =>
  `${found.component.className} writes to raw console (${found.chains.join(", ")}) bypassing @PiiPolicy masking and trace correlation — inject StepLogger (deps: [StepLogger]) instead, or mark the class @AllowAmbientEffects({ reason })`;
