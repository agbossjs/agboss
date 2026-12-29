import type { TenantValues } from "../flow/context/context-values.js";
import { hooked, type EnvironmentHooks } from "./environment-hooks.js";
import type { ExecutionLeaseGate } from "../application/lease-gate.js";
import type { BuildOptions } from "../app/app-deps.js";
import type { ExecutionOutput } from "../app/types.js";
import { applicationOf, type AssembledApplication } from "../application/assemble.js";
import { buildApplication, type BuiltApplication } from "../application/create-app.js";
import type { Class, ServiceEntry } from "../components/injection.js";
import type { McpServerClient, ServerTools } from "../components/mcp-client.js";
import type { RuntimeNode } from "../flow/runtime/graph-model.js";
import { CLOSE_TIMEOUT, closedWithin } from "./bounded-close.js";
import { VirtualClock } from "./clock.js";
import { startOf } from "./start-at.js";
import { assemblyOf, tracingOf, type TestWithSeams } from "./test-with-seams.js";
import type { NetworkPolicy } from "./network-guard.js";
import { SkewedClock } from "./clock-skew.js";
import { branchSchedulerOf } from "./branch-scheduler.js";
import { runtimeOptionsOf, testInstancesOf, type TestInstanceOptions } from "./instances.js";
import { StoreClock, StoreTimeSource, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import { SequentialIdGenerator } from "./id-generator.js";
import { TestSetupError } from "./errors.js";
import { McpStubs, realServers, stubbedMcpConnect, type McpStub } from "./mcp-stubs.js";
import { ScriptBook, type ModelScript } from "./script-book.js";
import type { ModelTarget } from "./scripted-gateway.js";
import { ModelTargets, scriptKeyOf } from "./model-targets.js";
import { mcpServersOf, usedComponentsOf } from "./workflow-parts.js";
import { TestMocks } from "./test-mocks.js";
import { testStoresOf } from "./test-stores.js";
import { reusableInfrastructure } from "../infrastructure/contracts.js";
import { InMemoryDatabase } from "../infrastructure/in-memory-database.js";
import { gatewaySeamOf } from "./gateway-seam.js";
import type { VcrConfig } from "./vcr.js";
import { networkPolicyOf, vcrEnvOf } from "./vcr-recording.js";
import { testKeyedProcessEnvOf, testPiiKeyOf } from "./pii-parts.js";
import { ChannelSimulator } from "./channel-simulator.js";
import { channelBindingsOf } from "./channel-simulator-wiring.js";
import type { TestConcurrency } from "./concurrency/test-concurrency.js";
import type { ProfileSelection } from "../config/profile-names.js";
import { TEST_IDEMPOTENCY_KEYS } from "../application/idempotency-key.js";
import { envOverridesOf, type TestEnvOverrides } from "../application/env-overrides.js";

/**
 * What `testWith` takes besides the application. `profile` selects the configuration (default
 * `test`: a test never falls back to dev's values); `env` overrides `defineEnv` variables.
 */
export interface TestWithOptions extends TestWithSeams {
  /**
   * `defineEnv` variables the test sets (#1324b): `env: configureEnv(appEnv, { apiUrl: "http://fake" })`,
   * one `configureEnv` per `defineEnv`, or a list of them. They take the place of the process's
   * variables for their keys, over what the selected profiles set; the keys left out resolve from
   * the process. The components read them through `deps: [appEnv]`; `testApp.get(appEnv)` shows
   * what they got.
   */
  readonly env?: TestEnvOverrides | undefined;
  /**
   * Fetch the secrets `configureSecrets` binds from their cloud stores (#1619). Default false: a test reads the process, and
   * calls no cloud.
   */
  readonly cloudSecrets?: boolean | undefined;
  /**
   * The tenant the test's calls run for (`ContextValues` of the application's `TenantContext`): what
   * `app.runAgent` / `runAction` / `runRouter` / `runTool` and `app.execute` use when the call names
   * none. An application that declares a `tenantContext` refuses a call with neither
   * (`ValidationError.TenantRequired`).
   */
  readonly tenant?: TenantValues & Readonly<Record<string, unknown>>;
  /** The execution-context values calls run with when they name none (`ContextValues` of the `ExecutionContext`). */
  readonly execution?: Readonly<Record<string, unknown>>;
  /** Components kept real: MCP server classes connect through their configured transports. */
  readonly real?: readonly Class[];
  /** Hosts a test may reach (`localhost` covers every loopback address); everything else is blocked. */
  readonly allowNetwork?: readonly string[];
  /**
   * Refuses what `allowNetwork` does not see (#1625): a socket the code opens itself (a database driver's, a broker's) to a
   * host that is not allowed, a datagram, another process and a worker thread. Each is `test.live-call-blocked` and fails the
   * test, even when the code swallows it. Default `false`: they are open. Files and name lookups are not sealed.
   */
  readonly seal?: boolean;
  /**
   * Models answer from a recorded cassette instead of scripts: recorded once with real models,
   * replayed in every later run (REPLAY by default under `CI`: no key, no network).
   */
  readonly vcr?: VcrConfig;
  /**
   * The application instances the test runs (default 1): `apps[0]` (= `app`) … `apps[n-1]`, each
   * with its own container and instance id, over one set of stores and one clock — so a lease, a
   * pause resumed on the other instance or a rate-limit slot is tested across instances. A number
   * of plain instances, or one `TestInstanceOptions` per instance (#831: `instances: [{}, {
   * clockSkew: ClockSkew.ahead(seconds(300)) }]`): `instances[i]` is `apps[i]`'s, whichever instance starts first.
   * `recoverApp()` starts `apps[0]` again, with `instances[0]`.
   */
  readonly instances?: number | readonly TestInstanceOptions[];
  /**
   * How parallel branches run (#262 S33): `TestConcurrency.Sequential` (default — one at a time,
   * in listed / item order), `TestConcurrency.Real`, or `TestConcurrency.inOrder([step(A), …])`.
   */
  readonly concurrency?: TestConcurrency;
  /**
   * What the application's container creates or holds instead of the real ones (#1324, #1328): a
   * fake class that `extends` the real service or names its port (`@Injectable({ injectAs })`), a
   * channel for a pause target (`AutoApproveChannel.for(Target)`), and values
   * (`provide(TOKEN, value)`) — the same `services` as the unit runners take.
   */
  readonly services?: readonly ServiceEntry[];
  /**
   * The application's `@Channel` classes run in memory at `$0` (#1622): `true` simulates every one, a list only the
   * channel classes (or pause targets) in it. Each keeps its `@Channel` metadata and loses its `deps`, so a vendor
   * client is never built; the pause engine, calendars, interpreters and `permitAnswer` stay real. Read the cards and
   * drive them with the `channelSimulator` fixture. Left out: every channel is the application's own.
   */
  readonly simulateChannels?: boolean | readonly Class[];
  /**
   * The workflows the test runs (#996, #1328): `only: [CreditWorkflow]` assembles the application with
   * these workflows and the child workflows they launch — a large application's siblings stay out of
   * the test (their models, tools and stores are never built). A class that is not a workflow of the
   * application is a setup error. Default: every workflow.
   */
  readonly only?: readonly Class[];
  /**
   * The profiles layered on the application, its child workflows too (#895, #1318): as
   * `createApp(App, { profile })` applies them — `src/config/<name>.config.ts|yaml` next to the
   * application file, over `base.config.*` — but with the models scripted and no keys. Default
   * the one `agboss test --profile` names (`AGBOSS_TEST_PROFILE`), else `test`: a test never runs on dev's values. `app.settings` shows what they applied.
   */
  readonly profile?: ProfileSelection | undefined;
  /**
   * The stores the test runs on (#1625). Left out: every store the application lists (`storage`: database, cluster and
   * objects, and each store in `providers`) is replaced by a fresh one in memory, before anything is constructed; the
   * instances of the test and `recoverApp()` share it, no other test does. `"listed"`: the ones the application lists, for
   * a test of the database itself — or the one the selected profile names in its place. A profile alone opens no store, and the one of `agboss test --profile` is refused here: the test names its own. What
   * nothing in memory can stand in for is refused by name.
   */
  readonly storage?: "listed" | undefined;
}

/** The process env as the tests see it: a copy, so no test writes through to the process. (Tests never export traces: tracing is on only with a `tracerProvider`.) */
const testEnv = (): NodeJS.ProcessEnv => ({ ...process.env });

/**
 * Everything one test owns: scripts, mocks, MCP stubs, a controllable clock and deterministic ids —
 * and its stores (in memory whatever the application lists, unless the test asks for the listed ones),
 * created by the first app of the test and kept by every later one, so an execution resumed after
 * `recoverApp()` continues; never shared between tests.
 */
export class TestEnvironment {
  readonly book = new ScriptBook();
  readonly clock: VirtualClock;
  /** The test's ids (#313): `thread-1`, `execution-1`, … unless the application lists its own. */
  readonly idGenerator = new SequentialIdGenerator();
  readonly mcp = new McpStubs(this.book);
  /** The rows of the in-memory defaults, shared by every app instance of the test. */
  readonly database = new InMemoryDatabase();
  /** `mockService`, `mockTool`, `mockAction`: what the test replaces or watches. */
  readonly mocks: TestMocks;
  /** The channel simulator of the test (#1622): what `channelSimulator` hands out. */
  readonly channelSimulator: ChannelSimulator;
  /** The tenant of the test (`testWith(App, { tenant })`), when it names one. */
  readonly tenant: TenantValues | undefined;
  /** The execution values of the test (`testWith(App, { execution })`), when it names them. */
  readonly execution: Readonly<Record<string, unknown>> | undefined;
  /** The hosts the test may reach and where a blocked call is reported (its `allowNetwork`). */
  readonly networkPolicy: NetworkPolicy;
  /** What the last `execute` or `resume` of any app of the test gave: `answerPause` answers its pause. */
  lastOutput: ExecutionOutput | undefined;
  readonly #apps: BuiltApplication[] = [];
  readonly #nodes: readonly RuntimeNode[];
  readonly #used: ReadonlySet<Class>;
  readonly #targets: ModelTargets;
  readonly #servers: ReadonlyMap<Class, string>;
  readonly #options: BuildOptions;
  /** The PII key of its instances when the application sets none (#334). */
  readonly #piiTestKey: string | undefined;
  /** Each instance's own settings (#831): its clock skew (#533), its meter provider (#485). */
  readonly #instances: readonly TestInstanceOptions[];
  #reused: ReadonlyMap<Class, unknown> = new Map();
  readonly #beforeClose: (() => void)[] = [];
  /** The app being built: instances are built one after the other, the first one's stores kept. */
  #building: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly assembled: AssembledApplication,
    options: TestWithOptions,
    processEnv: NodeJS.ProcessEnv,
    private readonly hooks: EnvironmentHooks = {},
  ) {
    this.tenant = options.tenant;
    this.execution = options.execution;
    this.networkPolicy = networkPolicyOf(options, assembled.workflows, processEnv, this.book);
    this.clock = new VirtualClock(startOf(options.startAt));
    const { workflows } = assembled;
    this.#nodes = workflows.flatMap((workflow) => [...workflow.graph.nodes.values()]);
    this.#used = usedComponentsOf(assembled);
    this.#targets = new ModelTargets(assembled, this.#nodes);
    this.channelSimulator = new ChannelSimulator(this.clock);
    const bindings = channelBindingsOf(options, assembled, this.channelSimulator);
    this.mocks = new TestMocks(this.book, this.#nodes, this.#used, bindings.values);
    for (const node of this.#nodes) {
      const key = scriptKeyOf(node);
      if (key !== undefined) this.book.name(key, node.component.name);
    }
    this.#servers = mcpServersOf(assembled);
    this.#piiTestKey = testPiiKeyOf(options);
    this.#instances = testInstancesOf(options);
    const real = realServers(this.#servers, options.real ?? []);
    const labels = new Map([...this.#servers].map(([cls, name]) => [name, cls.name] as const));
    this.#options = {
      processEnv,
      cloudSecrets: options.cloudSecrets === true,
      envOverrides: envOverridesOf(options.env),
      ...gatewaySeamOf(workflows, options.vcr, this, processEnv),
      ...tracingOf(options),
      connectMcp: stubbedMcpConnect(this.mcp, labels, real),
      container: hooked({ ...this.mocks.container, replacements: bindings.replacements }, hooks),
      ...branchSchedulerOf(options.concurrency, this.book),
    };
  }

  /**
   * Assembles the application once up front (the `test` profile unless `profile` names another):
   * every assembly error fails the test before it runs — a PII key's missing variable excepted,
   * which gets the test key (#778).
   */
  static async of(
    application: Class,
    options: TestWithOptions = {},
    hooks: EnvironmentHooks = {},
  ): Promise<TestEnvironment> {
    const stores = testStoresOf(application, options);
    const assembly = { ...assemblyOf(options, hooks), ...stores.assembly };
    const checked = stores.checked(await applicationOf(application, assembly, "testWith"));
    const restricted = hooks.assembled?.(checked) ?? checked;
    const env = vcrEnvOf(options.vcr, testEnv());
    return new TestEnvironment(restricted, options, testKeyedProcessEnvOf(restricted, env), hooks);
  }

  /**
   * A new app instance over this test's state: the real container and graphs, models and MCP
   * servers scripted, the infrastructure of the first app kept. `at` is its place in the test's `apps`: its settings
   * are `instances[at]`, whatever the order the instances start in.
   */
  newApp(leaseGate?: ExecutionLeaseGate, at = 0): Promise<BuiltApplication> {
    this.mocks.started();
    const building = this.#building.then(async () => {
      const seams = {
        reused: this.#reused,
        instanceId: `instance-${String(this.#apps.length + 1)}`,
        database: this.database,
        clock: this.#instanceClock(at),
        // the stores' time is the test's own, unskewed: a database's clock (#533)
        storeClock: new StoreClock(StoreTimeSource.Test, this.clock),
        idGenerator: this.idGenerator,
        quiet: true,
        ...(this.#piiTestKey === undefined
          ? { piiInstanceKeys: true }
          : { piiTestKey: this.#piiTestKey }),
        // #825: a key field with no value in the test's environment gets the test's keys
        idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
        observers: [this.mocks.actions, ...(this.hooks.observers ?? [])],
        ...(leaseGate === undefined ? {} : { leaseGate }),
      };
      const built = await buildApplication(this.assembled, this.#optionsOf(at), seams);
      if (this.#apps.length === 0) this.#reused = reusableInfrastructure(built.infrastructure);
      this.#apps.push(built);
      return built;
    });
    this.#building = building.catch(() => undefined);
    return building;
  }

  /** The build options of `apps[at]`: its meter provider (#485) and role (#1614), if any. */
  #optionsOf(at: number): BuildOptions {
    return { ...this.#options, ...runtimeOptionsOf(this.#instances[at]) };
  }

  /** The clock of `apps[at]`: the test's, skewed as its `clockSkew` says (#533). */
  #instanceClock(at: number): Clock {
    const skew = this.#instances[at]?.clockSkew;
    return skew === undefined ? this.clock : new SkewedClock(this.clock, skew);
  }

  mockModel(target: ModelTarget): ModelScript {
    const label = target.name;
    const component = this.#targets.componentKeyOf(target);
    if (component !== undefined) {
      this.book.name(component, label);
      return this.book.scriptOf(component);
    }
    const node = this.#nodes.find((item) => item.component === target);
    const key = node === undefined ? undefined : scriptKeyOf(node);
    if (key === undefined)
      throw new TestSetupError({
        message: `mockModel(${label}): ${this.#targets.whyNoScript(target)}`,
      });
    return this.book.scriptOf(key);
  }

  mockMcp<TServer extends McpServerClient<ServerTools>>(
    server: new () => TServer,
  ): McpStub<TServer> {
    const name = this.#servers.get(server);
    if (name === undefined) {
      throw new TestSetupError({
        message: `mockMcp(${server.name}): not an MCP server of this application`,
      });
    }
    return this.mcp.stubOf<TServer>(name);
  }

  /** Runs `work` first when the test's apps close (a frozen lease thawed, #471). */
  onClose(work: () => void): void {
    this.#beforeClose.push(work);
  }

  /** Closes every app (their `onStop` hooks), each bounded in real time (#509: never a hung run). */
  async close(timeout: Milliseconds = CLOSE_TIMEOUT): Promise<void> {
    for (const work of this.#beforeClose) work();
    for (const [index, built] of this.#apps.entries()) {
      await closedWithin(built.app.close(), index + 1, timeout);
    }
  }
}
