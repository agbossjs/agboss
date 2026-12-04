import { checkWorkflow, type FlowCheck } from "../../../src/flow/analyse/analyse.js";
import type { Class } from "../../../src/components/injection.js";
import type { RuleViolation } from "../../../src/graph/rule-error.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { execute } from "../../helpers/flow.js";
import { buildProgram, type Built } from "./build.js";
import {
  interpret,
  scriptsOf,
  type Execution,
  type Outcome,
  type Semantics,
} from "./interpreter.js";
import { slotName, slotOfName } from "./pool.js";
import {
  actionsOf,
  constructsOf,
  routersOf,
  type Construct,
  type Program,
  type Script,
} from "./program.js";
import { resetRun, runState } from "./run-state.js";

/**
 * #1456: the three checks of one generated program — accepted ⇒ safe, rejected ⇒ real, one meaning.
 * `evaluate` returns the problems found (each one an analyser or runtime bug, or a bug of the
 * interpreter), the way `check` judged the program and the constructs it used.
 */

export interface Evaluation {
  readonly program: Program;
  readonly verdict: "accepted" | "rejected-data" | "rejected-other";
  /** The error codes `check` reported. */
  readonly codes: readonly string[];
  readonly constructs: ReadonlySet<Construct>;
  readonly problems: readonly string[];
  /** Runs of the real runtime compared with the interpreter. */
  readonly runtimeRuns: number;
}

const DATA_CODES = ["input.missing-on-path", "input.outdated-on-path"] as const;
const FAULT_OF_CODE: Readonly<Record<string, "missing" | "outdated">> = {
  "input.missing-on-path": "missing",
  "input.outdated-on-path": "outdated",
};

export interface EvaluateOptions {
  /** How many scripts of an accepted program also run in the real runtime (0: the interpreter only). */
  readonly runtimeScripts: number;
  /** The analyser under test; a test that sabotages it passes its own. */
  readonly check?: (workflow: Class) => FlowCheck;
  /** The interpreter's meanings; a test that changes one passes its own. */
  readonly semantics?: Semantics;
  /**
   * Also hold the analyser to the worst case on a join's failure path. Off by default: `mostRunning`
   * (`src/flow/analyse/steps.ts`) counts a launch's branches on a join edge only — pinned by #1366
   * ("not on a join-error edge") — so a run that fails the launch and takes its side path takes more steps
   * than the worst case says (finding F1 of #1456, awaiting the maintainer). `SOUNDNESS_STRICT=1` turns it on.
   */
  readonly strictJoinErrorSteps?: boolean;
}

const describeScript = (script: Script): string =>
  `routes=${JSON.stringify(script.routes)} fails=${JSON.stringify(script.fails)}`;

const shortName = (program: Program, name: string): string =>
  name.endsWith("-workflow-start")
    ? "start"
    : name.slice(`${program.name}-`.length).replace(/-(action|router|workflow-finish)$/, "");

/** The scripts the runtime also runs: spread over the program's, the same ones every time. */
function sampled(scripts: readonly Script[], count: number): readonly Script[] {
  if (scripts.length <= count) return scripts;
  return Array.from({ length: count }, (_, index) =>
    Math.floor((index * (scripts.length - 1)) / Math.max(count - 1, 1)),
  ).flatMap((at) => scripts[at] ?? []);
}

function witnessProblems(
  program: Program,
  violations: readonly RuleViolation[],
  executions: readonly { script: Script; execution: Execution }[],
): readonly string[] {
  return violations
    .filter((found) => (DATA_CODES as readonly string[]).includes(found.code))
    .flatMap((found) => {
      const wanted = FAULT_OF_CODE[found.code];
      const isReal = executions.some(({ execution }) =>
        execution.faults.some(
          (fault) =>
            fault.fault === wanted &&
            found.message.includes(`${program.name}-${fault.at}-`) &&
            found.message.includes(slotName(fault.slot)),
        ),
      );
      return isReal
        ? []
        : [
            `rejected ⇒ real: [${found.code}] has no witness in any of ${String(executions.length)} scripts of the interpreter — ${found.message}`,
          ];
    });
}

function acceptedProblems(
  program: Program,
  executions: readonly { script: Script; execution: Execution }[],
  worstSteps: number,
  options: EvaluateOptions,
): readonly string[] {
  const hasJoinHandler = constructsOf(program).has("join-on-error");
  const checksSteps = options.strictJoinErrorSteps === true || !hasJoinHandler;
  return executions.flatMap(({ script, execution }) => {
    const at = describeScript(script);
    const [fault] = execution.faults;
    if (fault !== undefined)
      return [
        `accepted ⇒ safe (S2/S3): ${fault.at} reads ${fault.fault} ${slotName(fault.slot)} under ${at}`,
      ];
    const over =
      checksSteps && execution.steps > worstSteps
        ? [
            `accepted ⇒ safe (S5): ${String(execution.steps)} steps above the worst case ${String(worstSteps)} under ${at}`,
          ]
        : [];
    return over;
  });
}

interface RuntimeRun {
  readonly outcome:
    { kind: "finished"; finish: string } | { kind: "failed" } | { kind: "error"; text: string };
  readonly visits: ReadonlyMap<string, Readonly<Record<string, boolean>>>;
  readonly path: readonly string[];
  readonly scope: readonly string[];
}

async function runtimeRun(
  app: Awaited<ReturnType<typeof createTestAppWith>>,
  built: Built,
  script: Script,
): Promise<RuntimeRun> {
  resetRun(script);
  const { program } = built;
  const visits = (): ReadonlyMap<string, Readonly<Record<string, boolean>>> =>
    new Map(runState.log.map((visit) => [visit.node, visit.saw]));
  try {
    const result = await execute(app, built.start, { text: "go" }, { includeRecord: true });
    const scope = (result.record?.scope ?? []).map((value) => {
      const slotById = new Map((result.record?.scope ?? []).map((one) => [one.valueId, one.slot]));
      const from = value.builtFrom.map((id) => slotOfName(slotById.get(id) ?? "")).sort();
      return `${slotOfName(value.slot)}:${shortName(program, value.producer)}<-${from.join(",")}`;
    });
    return {
      outcome: { kind: "finished", finish: shortName(program, result.finish?.name ?? "") },
      visits: visits(),
      path: result.path.map((node) =>
        shortName(program, typeof node === "string" ? node : String(node)),
      ),
      scope: scope.sort(),
    };
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : "";
    const isStep = name.startsWith("StepError") || name.startsWith("LaunchError");
    return {
      outcome: isStep ? { kind: "failed" } : { kind: "error", text: String(error).slice(0, 200) },
      visits: visits(),
      path: [],
      scope: [],
    };
  }
}

const sorted = (visits: ReadonlyMap<string, Readonly<Record<string, boolean>>>): string[] =>
  [...visits].map(([node, saw]) => `${node}:${JSON.stringify(saw)}`).sort();

function comparison(
  program: Program,
  script: Script,
  execution: Execution,
  runtime: RuntimeRun,
): readonly string[] {
  const at = describeScript(script);
  const expected: Outcome = execution.outcome;
  if (runtime.outcome.kind === "error")
    return [
      `one meaning: the runtime failed with ${runtime.outcome.text} under ${at}, the interpreter ${expected.kind}`,
    ];
  if (runtime.outcome.kind !== expected.kind)
    return [
      `one meaning: the runtime ${runtime.outcome.kind}, the interpreter ${expected.kind} under ${at}`,
    ];
  if (expected.kind === "failed") {
    // a failed launch may stop its sibling branches: the runtime's visits are a part of the interpreter's
    const known = new Set(sorted(execution.visits));
    const stray = sorted(runtime.visits).filter((entry) => !known.has(entry));
    return stray.length === 0
      ? []
      : [
          `one meaning: the runtime visited ${stray.join(" ")} the interpreter did not, under ${at}`,
        ];
  }
  return finishedProblems(program, at, execution, runtime);
}

function scopeProblems(at: string, execution: Execution, runtime: RuntimeRun): readonly string[] {
  const scope = execution.scope
    .map((entry) => `${entry.slot}:${entry.producer}<-${entry.builtFrom.join(",")}`)
    .sort();
  return JSON.stringify(scope) === JSON.stringify(runtime.scope)
    ? []
    : [`one meaning: scope ${scope.join(" ")} | runtime ${runtime.scope.join(" ")} under ${at}`];
}

/** A run that finished: the same reads at every node, the same path, the same scope. */
function finishedProblems(
  program: Program,
  at: string,
  execution: Execution,
  runtime: RuntimeRun,
): readonly string[] {
  const problems: string[] = [];
  const { outcome } = execution;
  const finishOf = (one: { readonly kind: string; readonly finish?: string }): string =>
    one.finish ?? "";
  if (finishOf(runtime.outcome) !== finishOf(outcome))
    problems.push(
      `one meaning: finish ${finishOf(runtime.outcome)} against ${finishOf(outcome)} under ${at}`,
    );
  const mine = sorted(execution.visits).filter((entry) => !entry.startsWith("start:"));
  const theirs = sorted(runtime.visits);
  const routersAndActions = mine.filter((entry) => {
    const node = entry.split(":")[0] ?? "";
    return actionsOf(program.path).some((one) => one.id === node) || /^r\d/.test(node);
  });
  if (JSON.stringify(routersAndActions) !== JSON.stringify(theirs))
    problems.push(
      `one meaning: reads differ under ${at} — interpreter ${routersAndActions.join(" ")} | runtime ${theirs.join(" ")}`,
    );
  if (JSON.stringify(execution.path) !== JSON.stringify(runtime.path))
    problems.push(
      `one meaning: path ${execution.path.join(">")} | runtime ${runtime.path.join(">")} under ${at}`,
    );
  return [...problems, ...scopeProblems(at, execution, runtime)];
}

export async function evaluate(program: Program, options: EvaluateOptions): Promise<Evaluation> {
  const built = buildProgram(program);
  const check = (options.check ?? checkWorkflow)(built.workflow);
  const codes = [...new Set(check.errors.map((found) => found.code))];
  const scripts = scriptsOf(
    routersOf(program.path),
    actionsOf(program.path).map((action) => action.id),
  );
  const executions = scripts.map((script) => ({
    script,
    execution: interpret(program, script, options.semantics),
  }));
  const constructs = constructsOf(program);
  const problems: string[] = [];
  let runtimeRuns = 0;
  if (check.errors.length === 0) {
    const worst = check.analysis?.worstCases[0]?.steps ?? Number.MAX_SAFE_INTEGER;
    problems.push(...acceptedProblems(program, executions, worst, options));
    if (options.runtimeScripts > 0) {
      const app = await createTestAppWith(built.application);
      try {
        for (const script of sampled(scripts, options.runtimeScripts)) {
          const execution = interpret(program, script, options.semantics);
          const run = await runtimeRun(app, built, script);
          runtimeRuns += 1;
          problems.push(...comparison(program, script, execution, run));
        }
      } finally {
        await app.close();
      }
    }
    return { program, verdict: "accepted", codes, constructs, problems, runtimeRuns };
  }
  problems.push(...witnessProblems(program, check.errors, executions));
  const hasData = check.errors.some((found) =>
    (DATA_CODES as readonly string[]).includes(found.code),
  );
  return {
    program,
    verdict: hasData ? "rejected-data" : "rejected-other",
    codes,
    constructs,
    problems,
    runtimeRuns,
  };
}
