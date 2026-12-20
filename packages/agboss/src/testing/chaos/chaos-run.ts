import type { Class } from "../../components/injection.js";
import { systemClock } from "../../infrastructure/clock.js";
import { TestEnvironment } from "../environment.js";
import { testLeasesOf, type TestLeases } from "../leases.js";
import { createTestApp, type TestApp } from "../test-app.js";
import { ChaosObserver } from "./chaos-observer.js";
import type { CrashRecoveryContext, VerifyCrashRecoveryOptions } from "./chaos-types.js";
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
export async function openRun(
  application: Class,
  options: VerifyCrashRecoveryOptions,
): Promise<ChaosRun> {
  const interceptor = new SeamInterceptor(PRIMARY);
  const observer = new ChaosObserver();
  const environment = await TestEnvironment.of(
    application,
    { ...options.testOptions, instances: 2 },
    {
      onCreate: (instance) => {
        interceptor.patch(instance);
      },
      observers: [observer],
    },
  );
  const { leases, end } = testLeasesOf();
  environment.onClose(end);
  const apps = [createTestApp(environment), createTestApp(environment)] as const;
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

/** Lets pending callbacks run, no clock involved. */
export async function settle(): Promise<void> {
  for (let tick = 0; tick < 50; tick += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** How long a run waits, in real time, for work that needs no clock (the hold, the zombie's end). */
const REAL_WAIT = 10_000;

/** Waits one turn at a time until `isMet()`, bounded in real time; whether it was met. */
export async function until(isMet: () => boolean): Promise<boolean> {
  const deadline = systemClock.monotonicNow() + REAL_WAIT;
  while (!isMet()) {
    if (systemClock.monotonicNow() > deadline) return false;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return true;
}
