import type { ForkPermit } from "../app/remote/fork-permit.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import type { Class } from "../components/injection.js";
import type { Clock, IdGenerator, StoreClock } from "../infrastructure/clock.js";
import type { InMemoryDatabase } from "../infrastructure/in-memory-database.js";
import type { FingerprintKeys } from "../infrastructure/fenced-effect-key.js";
import type { InstanceBase } from "./instance-base.js";
import type { ExecutionLeaseGate } from "./lease-gate.js";
import type { ExecutionOutput } from "../app/types.js";
import type { ForkLauncher } from "../app/remote/fork-handle.js";

/**
 * What whoever starts an instance on the internal path says, with no default (#1625): one that registers a build works — it
 * sweeps, resumes erasures, deletes what is out of its time and claims queued executions — so a command that only reads
 * must not be one by oversight.
 */
export interface InstanceDuty {
  /** `true`: a build that works. `false`: an operator's read or a single write; it takes no rank and continues nothing (#1465). */
  readonly registersBuild: boolean;
}

/**
 * What a test gives an application instance beyond `createApp`'s options (never in production):
 * the instances an earlier app of the test created (its stores: a paused execution survives
 * `recoverApp()`), this instance's id, the in-memory rows its instances share, its ids (#313: unless
 * the application lists an `IdGenerator`) and its `VirtualClock` — always, whatever `Clock` the
 * application lists: tests never run on real time. In production the listed ones, else built-in.
 */
import type { SecretRotation } from "./secret-rotation.js";

export interface InstanceSeams {
  /** The program's entry file the build check holds to the attested files (#1461); absent = `process.argv[1]`. */
  readonly entry?: string | undefined;
  /** The process of an isolated child whose parent was held to no manifest (#1758): it looks for none. */
  readonly hasNoManifest?: boolean | undefined;
  /** The start refuses a live judge's certificate that is not the judge's as it runs (#1664): what `createApp` asks; a test and a tool do not. */
  readonly checksCertificates?: boolean | undefined;
  /** `false`: the instance saves no snapshot and takes no rank (#1465): an operator's read of the builds (`agboss snapshots`). */
  readonly registersBuild?: boolean | undefined;
  /** The build an instance was checked as (#1461): a rebuild of the same assembly keeps it and checks nothing again. */
  readonly build?: StartedBuild | undefined;
  readonly reused?: ReadonlyMap<Class, unknown>;
  /** The instance the workflow set of a candidate profile runs in (#1665, `candidate-application.ts`): its stores, log, observers and build. */
  readonly host?: InstanceBase | undefined;
  readonly instanceId?: string;
  readonly database?: InMemoryDatabase;
  readonly clock?: Clock;
  /** The secrets a cloud store holds, fetched before the instance is built (#1619): stopped with it. */
  readonly rotation?: SecretRotation | undefined;
  /** What the container made before the instance was built (the `Clock` the secrets' refresh runs on): its lifecycle is the instance's. */
  readonly earlyCreated?: readonly unknown[] | undefined;
  /**
   * The business time (#884): pause deadlines, budgets' windows, memory TTLs, history's times, what a
   * component injecting `Clock` reads. Absent = `clock`, the runtime's — production and `testWith`.
   */
  readonly businessClock?: Clock;
  /** The stores' time (#533, `testWith`: the test's clock, unskewed); absent = the database's. */
  readonly storeClock?: StoreClock;
  readonly idGenerator?: IdGenerator;
  /** A test's instance: an unlisted `Logger` is silent, and the start is not logged. */
  readonly quiet?: boolean;
  /**
   * The PII key when the application sets none (`testWith`: a fixed one shared by its instances,
   * #334); absent = a key of the instance, one per root execution — what production does.
   */
  readonly piiTestKey?: string;
  /** `testWith(…, withInstancePiiKeys)` (#334): tokens on a key of each instance, never a failed start. */
  readonly piiInstanceKeys?: boolean;
  /** The idempotency keys of a key field with no value (#825, `testWith`); absent = the start fails. */
  readonly idempotencyTestKeys?: FingerprintKeys;
  /** Observers of the instance besides the application's (a test's call recorder, #262). */
  readonly observers?: readonly ExecutionObserver[];
  /**
   * An isolated worker's fork (#1286b, `isolated-fork-main.ts`): the instance claims the one child
   * it was started for and runs only that — no recovery sweep, no pause timers, no general claim, no
   * supervisor. `onClaimed` is called with the claim's instance once the child is claimed, `onEnded` once, when the child's pass ended or there was nothing to claim.
   */
  readonly isolatedChild?: {
    readonly tenantId: string;
    readonly executionId: string;
    /** Whether the process has its step slot (`maxConcurrentSteps`): its steps wait for it. Absent: it has. */
    readonly permit?: Pick<ForkPermit, "granted">;
    readonly onClaimed?: (instanceId: string) => void;
    readonly onEnded: () => void;
  };
  /**
   * An eval attempt (#884, decisions 54 and 61): a virtual worker of its own claims what the instance's
   * child queue holds for another worker and for isolated children, and no process is forked.
   */
  readonly virtualWorker?: boolean;
  /** Starts the process of an isolated child (#1286b): a test's recorder; absent = a child process. */
  readonly isolatedLauncher?: ForkLauncher;
  /**
   * An eval attempt whose case scripts time (#886): the output of every pass of a root execution, with its
   * record, before the pass's end is observed — a pass a deadline started has no caller to return it to.
   */
  readonly onPassEnded?: ((output: ExecutionOutput) => void) | undefined;
  /** A test's gate over the instance's lease (#471, `leases.freeze`): its store and its timers. */
  readonly leaseGate?: ExecutionLeaseGate;
  /**
   * The CLI's local SQLite file (`.agboss/cli.sqlite`, #998): backs the database stores only when the
   * application uses default in-memory stores (no durable `@DatabaseStorage`, no `@ClusterStorage`, and
   * no custom database store implementation listed in `providers`), so it never collides with an
   * application's own database configuration.
   */
  readonly cliSqlitePath?: string | undefined;
  /** Called once the CLI store is actually used (`cliSqlitePath` applies): the CLI creates `cli.sqlite` there. */
  readonly cliSqlitePrepare?: (() => void) | undefined;
}
