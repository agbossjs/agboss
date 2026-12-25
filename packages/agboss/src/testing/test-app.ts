import { experimentsOfApp, rememberExperiments } from "../application/remembered-experiments.js";
import { attachChannelSeam, channelSeamOf } from "../app/channel-seam.js";
import { expectationsProbeOf } from "./test-app-expectations.js";
import { intakeOf } from "./test-app-intake.js";
import { reflectionOf } from "./test-app-reflection.js";
import { ExecutionRole } from "../app/execution-role.js";
import { simulatesOf } from "./test-app-simulate.js";
import { rememberExecutionControl } from "../app/execution-control.js";
import { LeaseGate, rememberLeaseGate } from "./leases.js";
import type { BuiltApplication } from "../application/create-app.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Class, Resolved, Token } from "../components/injection.js";
import type { ArbiterAnswerOf } from "../flow/decorators/arbiter.js";
import type { AgentsConfigOf } from "../config/types.js";
import type { VirtualClock } from "./clock.js";
import type { TestEnvironment } from "./environment.js";
import { TestFailure } from "./errors.js";
import type { AgentCallOptions, AgentInput, AgentRun, RenderedPrompt } from "./agent-types.js";
import type { TestRunOptions, ToolClassOf } from "./slices.js";
import type { UnitRun } from "./units/unit-types.js";
import type { ToolOutput } from "../tools/index.js";
import { isListedProvider, rememberListedProviders } from "../application/listed-providers.js";
import { meshSettingsOf, rememberMeshSettings } from "../mesh/mesh-settings.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ScheduleCommands } from "../app/schedule-control-types.js";
import { erasureProbesOf } from "./test-app-erase.js";
import { scheduleCallsUnder } from "./test-app-schedules.js";
import { experimentsProbeOf } from "./test-app-experiments.js";
import {
  checked,
  forwardedControlOf,
  probesOf,
  resolvingOf,
  runsOf,
  slicesOf,
} from "./test-app-parts.js";
import { watchOf } from "./test-app-watch.js";

/**
 * The app of a test: the same `run` / `resume` as in production, built on first use (so `mockService`
 * in the test body still takes effect), plus the test's clock and slices of single components.
 * A blocked live call or a script problem fails the call, even when the run swallowed it; any call
 * after `close()` (or `recoverApp()`) but the probes (#300) fails with `test.app-closed`.
 */
export interface TestApp extends Pick<
  AnyTenantApp,
  | "execute"
  | "enqueue"
  | "enqueueResume"
  | "role"
  | "simulate"
  | "resume"
  | "setPauseTimeout"
  | "reassignPause"
  | "close"
  | "cancel"
  | "stop"
  | "pause"
  | "unpause"
  | "steer"
  | "getStatusHistory"
  | "readClusterDemand"
  | "checkLiveness"
  | "checkReadiness"
  | "executionExpectations"
  | "auditLogOf"
  | "watchExecution"
  | "outboundCallsOf"
  | "pendingOutboundCallsOf"
  | "listPauses"
  | "recordFeedback"
  | "reflection"
  | "fork"
  | "listHeld"
  | "liftHold"
  | "cancelHeld"
  | "settleOutboundCall"
  | "eraseData"
  | "cancelErasure"
  | "erasureStatus"
  | keyof ScheduleCommands
  | "experiments"
  | "resolve"
> {
  readonly clock: VirtualClock;
  /**
   * The settings each workflow of the application runs with, by its name — a profile of
   * `testWith(App, { profile })` applied (#895): `app.settings["scout-workflow"].agents["scout-agent"].thinking`.
   * Read-only; known before the app is built.
   */
  readonly settings: Readonly<Record<string, AgentsConfigOf<string>>>;
  /**
   * Builds the test's application now (assembly, `onInit` → `onStart`), for a test that executes
   * nothing; the first `execute` builds it otherwise. A second call does nothing.
   */
  ready(): Promise<void>;
  /**
   * What the app's container gives for a token (#1328): a class's instance, the value of an
   * `InjectionToken`, or the resolved values of a `defineEnv` dictionary — `app.get(appEnv).region`.
   * The app must be built (`await app.ready()` or an execute).
   */
  get<TToken extends Token>(token: TToken): Resolved<TToken>;
  /** One action of the app on its own, as its step runs it: its input in, its output out (#1328). */
  runAction(action: Class, input: unknown, options?: TestRunOptions): Promise<UnitRun<unknown>>;
  runAgent(agent: Class, input: AgentInput, options?: AgentCallOptions): Promise<AgentRun>;
  /** What one agent of the app would read for an input — its instructions and its input message — with no model call. */
  renderAgentPrompt(
    agent: Class,
    input: AgentInput,
    options?: TestRunOptions,
  ): Promise<RenderedPrompt>;
  /** One router of the app on its own: an input message in, the component it chooses out. */
  runRouter(router: Class, input: string, options?: TestRunOptions): Promise<UnitRun<Class>>;
  /**
   * One `@Arbiter` of the app on one answer of `target` (the node it arbitrates), as a launch's
   * quorum judges it: `output` is whether the answer counts (#862).
   */
  runArbiter<TTarget extends Class>(
    arbiter: Class,
    target: TTarget,
    answer: ArbiterAnswerOf<TTarget>,
    options?: TestRunOptions,
  ): Promise<UnitRun<boolean>>;
  /** One tool of the app, as the agents get it (validation, timeout, errors as results). */
  runTool<TInput, TOutput>(
    tool: ToolClassOf<TInput, TOutput>,
    input: TInput,
    options?: TestRunOptions,
  ): Promise<UnitRun<ToolOutput<TOutput>>>;
}

/**
 * The app once the module of its probes is loaded too (#300): in production it loads on the first
 * probe; in a test `checkReadiness()` followed at once by `clock.advance(…)` must find its timeouts
 * already waiting on the clock.
 */
async function withProbesLoaded(building: Promise<BuiltApplication>): Promise<BuiltApplication> {
  const [built] = await Promise.all([
    building,
    lazyLoad(import("../health/application-health.js")),
  ]);
  return built;
}

/** The config of each workflow of the application, as assembled (a profile applied), by name. */
const settingsOf = (environment: TestEnvironment): TestApp["settings"] =>
  Object.fromEntries(
    environment.assembled.workflows.map((workflow) => [workflow.config.name, workflow.config]),
  );

/** What other parts of the framework learn of a test app: its providers, mesh, trees and gate. */
function remembering(testApp: TestApp, readyApp: () => AnyTenantApp, gate: LeaseGate): TestApp {
  // a listener built from this app checks its providers like the built application's (#387)
  rememberListedProviders(testApp, (cls) => isListedProvider(readyApp(), cls) ?? false);
  rememberMeshSettings(testApp, () => meshSettingsOf(readyApp()));
  // a channel transport given this app finds the built application's pauses
  attachChannelSeam(testApp, () => channelSeamOf(readyApp()));
  // a transport built from this app reaches its trees by id (#807: an A2A server in a test)
  rememberExecutionControl(testApp, forwardedControlOf(readyApp));
  // the online experiments of the built instance (#1665)
  rememberExperiments(testApp, () => experimentsOfApp(readyApp()));
  // `leases.freeze(app)` closes this instance's gate (#471)
  rememberLeaseGate(testApp, gate);
  return testApp;
}

/** The pause and stop controls of a test app: the built application's own, under the app's checks. */
function controlsOf(
  environment: TestEnvironment,
  built: () => Promise<BuiltApplication>,
): Pick<
  TestApp,
  "setPauseTimeout" | "reassignPause" | "cancel" | "stop" | "pause" | "unpause" | "steer"
> {
  return {
    setPauseTimeout: (request, options) =>
      checked(environment, async () => (await built()).app.setPauseTimeout(request, options)),
    reassignPause: (request, options) =>
      checked(environment, async () => (await built()).app.reassignPause(request, options)),
    cancel: (thread, options) =>
      checked(environment, async () => (await built()).app.cancel(thread, options)),
    stop: (thread, options) =>
      checked(environment, async () => (await built()).app.stop(thread, options)),
    pause: (thread, options) =>
      checked(environment, async () => (await built()).app.pause(thread, options)),
    unpause: (thread, options) =>
      checked(environment, async () => (await built()).app.unpause(thread, options)),
    steer: (thread, options) =>
      checked(environment, async () => (await built()).app.steer(thread, options)),
  };
}

/** `apps[at]` of the test: built at its first use, with `instances[at]`. */
export function createTestApp(environment: TestEnvironment, at = 0): TestApp {
  const gate = new LeaseGate();
  let building: Promise<BuiltApplication> | undefined;
  /** The built application once `building` resolved: `resolve` reads it synchronously. */
  let ready: BuiltApplication | undefined;
  let closed = false;
  const built = (): Promise<BuiltApplication> => {
    if (closed) {
      const message = "this app is closed — after recoverApp() use the app it returned";
      return Promise.reject(new TestFailure({ code: "test.app-closed", message }));
    }
    return (building ??= withProbesLoaded(environment.newApp(gate, at)).then(
      (application) => (ready = application),
    ));
  };
  const probed = (): Promise<BuiltApplication> => building ?? built();
  const readyApp = (): AnyTenantApp => {
    if (ready === undefined) {
      const message = "the app is not built yet — await app.ready() (or an execute) before resolve";
      throw new TestFailure({ code: "test.app-not-ready", message });
    }
    return ready.app;
  };
  const testApp: TestApp = {
    clock: environment.clock,
    settings: settingsOf(environment),
    ...runsOf(environment, built),
    ...intakeOf(environment, built),
    ...simulatesOf(environment, built),
    ...controlsOf(environment, built),
    ...probesOf(environment, probed),
    ...expectationsProbeOf(environment, probed),
    ...{ watchExecution: watchOf(probed), reflection: reflectionOf(environment, probed) },
    ...erasureProbesOf((work) => checked(environment, work), probed),
    ...scheduleCallsUnder((work) => checked(environment, work), built),
    ...experimentsProbeOf((work) => checked(environment, work), probed),
    ready: () => checked(environment, () => built().then(() => undefined)),
    ...resolvingOf(readyApp),
    // the instance's role is its build's (`instances[at].role`): `All` until it is built
    get role() {
      return ready?.app.role ?? ExecutionRole.All;
    },
    close: async (options) => {
      closed = true;
      if (building !== undefined) await (await building).app.close(options);
    },
    ...slicesOf(environment, built),
  };
  return remembering(testApp, readyApp, gate);
}
