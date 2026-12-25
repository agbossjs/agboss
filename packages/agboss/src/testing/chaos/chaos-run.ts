import type { Class } from "../../components/injection.js";
import { systemClock } from "../../infrastructure/clock.js";
import { TestEnvironment } from "../environment.js";
import { testLeasesOf, type TestLeases } from "../leases.js";
import { createTestApp, type TestApp } from "../test-app.js";
import { ChaosObserver } from "./chaos-observer.js";
import type { ChaosRunOptions, CrashRecoveryContext } from "./chaos-types.js";
import { SeamInterceptor } from "./seam-interceptor.js";

/**
 * One run of a crash-recovery verification (#1623): a test environment of two instances over one set
 * of in-memory stores and one virtual clock, its `Idempotency` seams intercepted, its events observed,
 * the context handed to the scenario's own `setup` and `execute`.
 */

/** The instance id of `apps[0]`: built first. */
export const PRIMARY = "instance-1";

export interface ChaosRun {
  readonly environment: TestEnvironment;
  readonly apps: readonly [TestApp, TestApp];
  readonly leases: TestLeases;
  readonly context: CrashRecoveryContext;
  readonly interceptor: SeamInterceptor;
  readonly observer: ChaosObserver;
  readonly sideEffects: Map<string, number>;
}

/** Opens a run: built, both instances ready (the primary first), `setup` done. */
export async function openRun(application: Class, options: ChaosRunOptions): Promise<ChaosRun> {
  const interceptor = new SeamInterceptor(PRIMARY);
  const observer = new ChaosObserver();
  // `instances` needs no count: each `createTestApp` builds one more instance over the same stores
  const environment = await TestEnvironment.of(application, options.testOptions, {
    onCreate: (instance) => {
      interceptor.patch(instance);
      options.onCreate?.(instance);
    },
    observers: [observer],
  });
  const { leases, end } = testLeasesOf();
  // a close never leaves the primary held or frozen: it lets it go, then thaws it
  environment.onClose(() => {
    interceptor.gate.release();
  });
  environment.onClose(end);
  const apps = [createTestApp(environment, 0), createTestApp(environment, 1)] as const;
  for (const app of apps) await app.ready();
  const sideEffects = new Map<string, number>();
  const context: CrashRecoveryContext = {
    app: apps[0],
    apps,
    clock: environment.clock,
    mockModel: (component) => environment.mockModel(component),
    mockAction: (action) => environment.mocks.mockAction(action),
    mockTool: (tool) => environment.mocks.mockTool(tool),
    mockService: (component) => environment.mocks.mockService(component),
    mockMcp: (server) => environment.mockMcp(server),
    recordSideEffect: (key) => {
      sideEffects.set(key, (sideEffects.get(key) ?? 0) + 1);
    },
  };
  await options.setup?.(context);
  return { environment, apps, leases, context, interceptor, observer, sideEffects };
}

/** One turn of the event loop. */
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** The turns `settle` lets pass: enough for what a moved clock set off to run. */
const SETTLE_TURNS = Array.from({ length: 50 });

/** Lets pending callbacks run, no clock involved. */
export const settle = (): Promise<void> =>
  SETTLE_TURNS.reduce<Promise<void>>((done) => done.then(nextTurn), Promise.resolve());

/** How long a run waits, in real time, for work that needs no clock (the hold, the zombie's end). */
export const REAL_WAIT = 10_000;

/** Waits one turn at a time until `isMet()`, at most `wait` ms of real time; whether it was met. */
export async function until(isMet: () => boolean, wait = REAL_WAIT): Promise<boolean> {
  const deadline = systemClock.monotonicNow() + wait;
  while (!isMet()) {
    if (systemClock.monotonicNow() > deadline) return false;
    await nextTurn();
  }
  return true;
}
