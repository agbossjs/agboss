import type { BuildOptions, McpConnect } from "../../app/app-deps.js";
import type { BuiltApplication } from "../../application/create-app.js";
import { createdClassesOf, type Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { nameOf } from "../../components/name-of.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { boundaryPatchOf, frozenMcpConnect } from "../shadow/shadow-boundaries.js";
import { ShadowBoundaryError, type ShadowBoundaryCode } from "../shadow/shadow-boundary-error.js";
import { MCP_SEPARATOR } from "../shadow/shadow-calls.js";
import { answered, refused, replace } from "../shadow/shadow-frozen-call.js";
import { ShadowBoundary, type ShadowBoundaryMiss } from "../shadow/shadow-kinds.js";
import { withShadowNetworkBlock } from "../shadow/shadow-network.js";
import { inShadowScope } from "../shadow/shadow-scope.js";
import { ShadowTripwire } from "../shadow/shadow-tripwire.js";
import type { EvalCase } from "../suite/cases.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { ReplayingAttempt } from "../replay/session.js";
import { isEffectful } from "../suite/live-effects.js";
import { ToolEvalMode } from "../suite/node-case.js";
import { workflowModeOf } from "../suite/suite-mode.js";
import {
  cassetteAnswersOf,
  givenAnswersOf,
  noAnswersOf,
  type AttemptAnswers,
} from "./boundary-answers.js";
import { configuredMcpOf, ownMcpConnect, withOwnMcp } from "./attempt-mcp.js";
import { idleMcpConnect } from "./idle-mcp.js";
import { readToolCassette, type ToolCassette } from "./node-boundaries.js";
import type { EvalRunError } from "./report.js";
import { sandboxedContainer } from "./sandbox-providers.js";

/**
 * The boundaries of the attempts of a suite of a workflow (#884, decisions 101.6 and 109.2): in every mode but
 * `ToolEvalMode.Live` an attempt — its build, its run, its checks and its close — lives in a scope of its own, where
 * no request but a `@ModelProvider`'s leaves the process.
 *
 * `Sandbox` runs the real tools and actions over the suite's `sandbox` services. `Cassette` and `Mock` answer the
 * tools, MCP servers, knowledge bases, A2A agents and actions that are not read-only — or whose `deps` reach a write — from
 * the cassette or the case's `given`, and a channel delivers nothing: its pause waits for the case's script. An action
 * that says it only reads, and reaches no write, runs for real. The first call that is refused fails the
 * run, whatever the component that made it does with the error.
 */

/** One attempt's world. */
export interface AttemptWorld extends ReplayingAttempt {
  /** Runs `work`, and everything it starts, in the attempt's scope. */
  readonly run: <T>(work: () => Promise<T>) => Promise<T>;
  /** The options the attempt's instance is built with. */
  readonly options: (base: BuildOptions) => BuildOptions;
  /** The first call the attempt was refused; none while there was none. */
  readonly refusal: () => EvalRunError | undefined;
  /** The answers of the case's `given` no call took; none when every one was. */
  readonly unused: () => EvalRunError | undefined;
}

/** How a suite's attempts meet what lies outside. */
export interface AttemptBoundaries {
  readonly mode: ToolEvalMode;
  /** A new world for one attempt of the case. */
  readonly worldOf: (written: EvalCase) => AttemptWorld;
  /** Runs the whole suite: with the network guarded, unless it is live. */
  readonly around: <T>(work: () => Promise<T>) => Promise<T>;
}

/** What a mode can answer a boundary with, for the message of a refusal. */
const WHY: Readonly<Record<Exclude<ToolEvalMode, ToolEvalMode.Live>, string>> = {
  [ToolEvalMode.Sandbox]:
    "is not reached in ToolEvalMode.Sandbox, only a @ModelProvider's calls leave an attempt: give the suite a fake service in sandbox, or answer the call from a toolCassette or the case's given",
  [ToolEvalMode.Cassette]:
    "was called with something the toolCassette has no answer left for, and no call leaves an attempt in ToolEvalMode.Cassette",
  [ToolEvalMode.Mock]:
    "was called with no answer given, and no call leaves an attempt in ToolEvalMode.Mock",
};

const CODES: Readonly<Record<Exclude<ToolEvalMode, ToolEvalMode.Live>, ShadowBoundaryCode>> = {
  [ToolEvalMode.Sandbox]: "eval.network-blocked",
  [ToolEvalMode.Cassette]: "eval.cassette-miss",
  [ToolEvalMode.Mock]: "eval.boundary-unstubbed",
};

const refusalOf =
  (mode: Exclude<ToolEvalMode, ToolEvalMode.Live>) =>
  (miss: ShadowBoundaryMiss): ShadowBoundaryError =>
    miss.boundary === ShadowBoundary.Network
      ? new ShadowBoundaryError({ miss, code: "eval.network-blocked", why: WHY.sandbox })
      : new ShadowBoundaryError({ miss, code: CODES[mode], why: WHY[mode] });

/** `ToolEvalMode.Live`: the application as it is, its MCP servers connected by the attempt. */
const liveWorld: AttemptWorld = {
  run: withOwnMcp,
  options: (base) => ({ ...base, connectMcp: ownMcpConnect(configuredMcpOf(base)) }),
  refusal: () => undefined,
  answered: () => 0,
  unused: () => undefined,
};

/** `Sandbox`: an MCP server lives in another process or behind the network, so no call reaches it. */
const refusingMcpConnect: McpConnect = (bundle) => {
  for (const handle of bundle.mcpServers)
    handle.bind((tool) => refused(ShadowBoundary.Mcp, `${handle.name}${MCP_SEPARATOR}${tool}`));
  return Promise.resolve({
    close: () => {
      for (const handle of bundle.mcpServers) handle.bind(undefined);
      return Promise.resolve();
    },
  });
};

/** The classes the instance can bind to a port, as assembled (a profile applied). */
const boundOf = (built: BuiltApplication): readonly Class[] =>
  built.assembled.modules.flatMap((one) =>
    createdClassesOf([...one.providers, ...(one.services ?? [])]),
  );

/** A channel of a `Cassette` attempt answers with what was recorded of it; one nothing was recorded of awaits the reply. */
function answerChannel(instance: object, name: string, answers: AttemptAnswers): void {
  for (const method of ["send", "poll"] as const) {
    const call = `${name}.${method}`;
    if (answers.knows(ShadowBoundary.Channel, call))
      replace(instance, method, (ask: unknown) => answered(ShadowBoundary.Channel, call, ask));
  }
}

/** The container's `onCreate` of an attempt whose boundaries are answered: each instance gets its frozen calls. */
function freezeFor(instance: unknown, answers: AttemptAnswers, bound: readonly Class[]): void {
  if (typeof instance !== "object" || instance === null) return;
  const cls = instance.constructor as Class;
  const declaration = declarationOf(cls);
  // an action that says it only reads, and reaches nothing that writes, runs: what it reads is answered or refused
  if (
    declaration?.kind === ComponentKind.Action &&
    !isEffectful(cls, declaration.options.effect, bound)
  )
    return;
  const patch = boundaryPatchOf(cls);
  if (patch === undefined) return;
  patch(instance, nameOf(cls));
  if (componentOf(cls)?.kind === "channel") answerChannel(instance, nameOf(cls), answers);
}

/** What the boundaries of a suite's attempts are made from. */
export interface BoundarySources {
  readonly suite: EvalSuiteMeta;
  readonly built: BuiltApplication;
  /** Where the suite's file is: its `toolCassette` is read from beside it. */
  readonly baseDir: string;
  /** Whether every attempt has an instance of its own (`isolateAttempts`). */
  readonly isIsolated: boolean;
}

/** Without an instance of its own an attempt has nothing to put its boundaries on: only a plain `Sandbox` runs so. */
function checkShared(sources: BoundarySources, mode: ToolEvalMode): void {
  const { suite, built, isIsolated } = sources;
  if (isIsolated) return;
  const hasMcp = built.assembled.workflows.some(({ mcpServers }) => mcpServers.length > 0);
  if (mode === ToolEvalMode.Sandbox && (suite.sandbox ?? []).length === 0 && !hasMcp) return;
  throw new RangeError(
    `${suite.name}: ToolEvalMode.${mode} puts its boundaries on an instance of the attempt's own, and isolateAttempts is off`,
  );
}

/** How the options of an attempt's instance answer its boundaries, by mode. */
function optionsFor(
  mode: Exclude<ToolEvalMode, ToolEvalMode.Live>,
  sources: BoundarySources,
  answers: AttemptAnswers,
): (base: BuildOptions) => BuildOptions {
  if (mode === ToolEvalMode.Sandbox)
    return (base) => ({
      ...base,
      container: sandboxedContainer(base.container, sources.suite.sandbox ?? []),
      // how a test connects its own stubs stays: what it reaches past them is blocked like anything else
      connectMcp: ownMcpConnect(
        base.connectMcp === undefined || base.connectMcp === idleMcpConnect
          ? refusingMcpConnect
          : base.connectMcp,
      ),
    });
  const bound = boundOf(sources.built);
  return (base) => ({
    ...base,
    container: {
      ...base.container,
      onCreate: (instance) => {
        base.container?.onCreate?.(instance);
        freezeFor(instance, answers, bound);
      },
    },
    connectMcp: ownMcpConnect(frozenMcpConnect),
  });
}

function answersOf(
  mode: Exclude<ToolEvalMode, ToolEvalMode.Live>,
  cassette: ToolCassette | undefined,
  written: EvalCase,
  tripwire: ShadowTripwire,
): AttemptAnswers {
  if (mode === ToolEvalMode.Mock) return givenAnswersOf(written.given, tripwire);
  return cassette === undefined ? noAnswersOf(tripwire) : cassetteAnswersOf(cassette, tripwire);
}

const errorOf = ({ code, message }: ShadowBoundaryError): EvalRunError => ({
  code,
  // the code is told beside it
  message: message.slice(code.length + 2),
});

/** The boundaries of a suite's attempts; its cassette is read here, before anything runs. */
export function attemptBoundariesOf(sources: BoundarySources): AttemptBoundaries {
  const { suite, baseDir } = sources;
  const mode = workflowModeOf(suite);
  if (mode === ToolEvalMode.Live)
    return { mode, worldOf: () => liveWorld, around: (work) => work() };
  checkShared(sources, mode);
  const cassette =
    mode === ToolEvalMode.Cassette && suite.toolCassette !== undefined
      ? readToolCassette(baseDir, suite.toolCassette)
      : undefined;
  const refusedAs = refusalOf(mode);
  return {
    mode,
    around: withShadowNetworkBlock,
    worldOf: (written) => {
      const tripwire = new ShadowTripwire(undefined, refusedAs);
      const answers = answersOf(mode, cassette, written, tripwire);
      return {
        run: (work) => inShadowScope({ cassette: answers, tripwire }, () => withOwnMcp(work)),
        options: optionsFor(mode, sources, answers),
        refusal: () =>
          tripwire.first === undefined ? undefined : errorOf(refusedAs(tripwire.first)),
        answered: answers.taken,
        unused: () => {
          const left = answers.left();
          return left.length === 0
            ? undefined
            : {
                code: "eval.given-unused",
                message: `the case's given answers ${left.join(", ")}, and no call took the answer`,
              };
        },
      };
    },
  };
}
