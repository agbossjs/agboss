/**
 * #1759 (ADR-0041, mutation shard `effect-guard`): the effect guard judges a component's own code and the services it
 * calls, never what the framework does for it. One test per boundary: a project's own store or logger over a client that
 * says `writes-db` works under the rule of an `idempotent` step, and the step's own writes stay refused.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { boundedStoreOf } from "../../src/app/store-call-bound.js";
import { guarded, inComponent, statementOfToken } from "../../src/app/effect-guard.js";
import type { App } from "../../src/app/types.js";
import type { Class } from "../../src/components/injection.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { Files, OutboundRecovery, provide, StepLogger } from "../../src/index.js";
import { STORE_CONTRACTS } from "../../src/infrastructure/contracts.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { frameworkLogOf } from "../../src/infrastructure/logger.js";
import { RateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { FileRedactor } from "../../src/files/file-redactor.js";
import { FileTranscriber } from "../../src/files/file-transcriber.js";
import { STEP_LOGGER_OUTSIDE_APPLICATION } from "../../src/logging/step-logger.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { ProviderCalls } from "../../src/models/calls/provider-calls.js";
import { CircuitBreakerPolicy, RateLimitPolicy } from "../../src/models/index.js";
import { resilientFetch } from "../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { ZERO_USAGE } from "../../src/finops/usage.js";
import type { DecideSpec } from "../../src/llm/gateway.js";
import { execute } from "../helpers/flow.js";
import { usageRecord } from "../helpers.js";
import { testService, testUnit, testWith } from "../../src/testing/index.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { advanceUntil, slowProvider } from "../models/slow-provider.js";
import { completion } from "../models/stub.js";
import {
  BoundaryAction,
  boundaryApplication,
  BoundaryStart,
  Db,
  DecidingBoundaryStart,
  LedgerWriter,
  LooseBoundaryStart,
  OwnFencedEffects,
  OwnFiles,
  OwnLeases,
  OwnLedger,
  OwnLogger,
  OwnOutboundCalls,
  OwnRateLimits,
  seen,
} from "./fixtures/effect-guard-boundaries.application.js";

const HELLO = { text: "hello" };

/** `client` as the container hands it to a class: behind the guard of what it says. */
const guardedDb = (): Db => guarded(new Db(), Db, statementOfToken(Db));

const messagesOf = (error: unknown): string =>
  error instanceof Error ? `${error.message} | ${messagesOf(error.cause)}` : "";

/** `"finished"`, or why the execution failed. */
const outcomeOf = (app: Pick<App, "execute">): Promise<string> =>
  execute(app, BoundaryStart, HELLO).then(() => "finished", messagesOf);

/** `runOnce` whose `execute` does `work`. */
const once = (action: BoundaryAction, work: () => unknown) =>
  action.idempotency.runOnce({
    name: "write",
    ttl: days(1),
    execute: () => {
      work();
      return Promise.resolve("done");
    },
  });

const writeLine = (action: BoundaryAction): Promise<void> => {
  action.log.info("own.line", "hello");
  return Promise.resolve();
};

const writeInBody = (action: BoundaryAction): Promise<void> => {
  action.db.query("in its own body");
  return Promise.resolve();
};

beforeEach(() => {
  seen.writes = [];
  seen.isLeaseWatched = false;
  seen.act = () => Promise.resolve();
});

describe("#1759 AC1: a project's own store over a writes-db client, called for an idempotent action", () => {
  testWith(boundaryApplication(OwnFencedEffects), { storage: "listed" })(
    "runOnce runs its callback once",
    async ({ app }) => {
      seen.act = (action) =>
        once(action, () => {
          action.db.query("own write");
        });

      expect(await outcomeOf(app)).toBe("finished");
      expect(seen.writes).toEqual(["db runOnce", "db own write"]);
    },
  );

  testWith(boundaryApplication(OwnOutboundCalls), { storage: "listed" })(
    "sendOnce sends once",
    async ({ app }) => {
      seen.act = (action) =>
        action.idempotency.sendOnce({
          name: "send",
          target: "mail",
          request: HELLO,
          timeout: seconds(1),
          ttl: days(3),
          send: () => Promise.resolve(action.mail.send("hello")),
          recovery: OutboundRecovery.replayWithin(days(2)),
        });

      expect(await outcomeOf(app)).toBe("finished");
      expect(seen.writes).toEqual(["db saveIfAbsent", "mail hello"]);
    },
  );

  testWith(boundaryApplication(OwnLeases), { storage: "listed" })(
    "fenced renews the lease",
    async ({ app }) => {
      seen.act = async (action) => {
        seen.isLeaseWatched = true;
        await action.idempotency.fenced("write", () => "x");
        seen.isLeaseWatched = false;
      };

      expect(await outcomeOf(app)).toBe("finished");
      expect(seen.writes).toEqual(["db renew"]);
    },
  );

  testWith(boundaryApplication(OwnFiles), { storage: "listed" })(
    "Files.save saves the file",
    async ({ app }) => {
      seen.act = (action) =>
        action.files.save({
          filename: "a.txt",
          mediaType: "text/plain",
          bytes: new Uint8Array([65]),
        });

      expect(await outcomeOf(app)).toBe("finished");
      expect(seen.writes).toEqual(["db save"]);
    },
  );

  it("the spend of a DecisionModel is written once, at once", async () => {
    const app = await createTestAppWith(boundaryApplication(OwnLedger), {
      gateway: {
        ...createScriptedGateway(new ScriptBook()),
        decide: ({ caller }: DecideSpec) =>
          Promise.resolve({
            answers: { fine: { type: "boolean" as const, probability: 1 } },
            usage: { ...usageRecord(caller, 1), ...ZERO_USAGE },
          }),
      },
    });

    await execute(app, DecidingBoundaryStart, HELLO);

    expect(seen.writes).toEqual(["db saveAll", "answered"]);
    await app.close();
  });
});

describe("#1759 AC2: a line of a project's own Logger", () => {
  const test = testWith(boundaryApplication(OwnLogger));

  test("a step's line is written", async ({ app }) => {
    seen.act = writeLine;

    expect(await outcomeOf(app)).toBe("finished");
    expect(seen.writes).toContain("db log own.line");
  });

  for (const start of [BoundaryStart, LooseBoundaryStart])
    test(`a dry run from ${start.name} writes it and lists no effect`, async ({ app }) => {
      seen.act = writeLine;

      const { simulation } = await app.simulate(start as never, HELLO as never, {
        onUnstubbedWrite: "fail",
      });

      expect(simulation.effects).toEqual([]);
      expect(seen.writes).toContain("db log own.line");
    });

  it("the framework's own line, written while a component runs, is written", () => {
    const log = frameworkLogOf(new OwnLogger(guardedDb()), new VirtualClock());

    inComponent("some-action", "read-only", () => {
      log.warn("framework.line", "said");
    });

    expect(seen.writes).toEqual(["db log framework.line"]);
  });
});

describe("#1759 AC3, AC4: the action's own code stays judged", () => {
  const test = testWith(boundaryApplication(OwnFencedEffects), { storage: "listed" });

  test("AC3: a call that leaves the system inside runOnce is refused", async ({ app }) => {
    seen.act = (action) => once(action, () => action.mail.send("inside runOnce"));

    expect(await outcomeOf(app)).toContain("boundary-action called Mail (writes-external)");
    expect(seen.writes).toEqual(["db runOnce"]);
  });

  test("AC4: a write after a runOnce that worked is refused", async ({ app }) => {
    seen.act = async (action) => {
      await once(action, () => {
        action.db.query("own write");
      });
      action.db.query("in its own body");
    };

    expect(await outcomeOf(app)).toContain("boundary-action called Db (writes-db) in its own body");
    expect(seen.writes).toEqual(["db runOnce", "db own write"]);
  });
});

/** A store of one method over the client, and one that is an async iterable writing at every step. */
class Probe {
  constructor(private readonly db: Db) {}

  write(): Promise<string> {
    this.db.query("write");
    return Promise.resolve("written");
  }

  async *list(): AsyncGenerator<number> {
    try {
      for (const step of [1, 2, 3]) {
        this.db.query(`step ${String(step)}`);
        yield await Promise.resolve(step);
      }
    } finally {
      this.db.query("close");
    }
  }
}

const boundedProbe = (contract: Class): Probe =>
  boundedStoreOf(contract, new Probe(guardedDb()), { clock: new VirtualClock() });

const asIdempotent = <T>(work: () => T): T => inComponent("some-action", "idempotent", work);

describe("#1759: the handle of a store", () => {
  it.each(STORE_CONTRACTS.map((contract) => [contract.name, contract] as const))(
    "%s: a method runs outside the component that calls it",
    async (_name, contract) => {
      const store = boundedProbe(contract);

      await expect(asIdempotent(() => store.write())).resolves.toBe("written");
    },
  );

  it.each([
    [FileTranscriber.name, FileTranscriber],
    [FileRedactor.name, FileRedactor],
  ] as const)("%s is the project's code: it stays under the rule", (_name, contract) => {
    const store = boundedProbe(contract);

    expect(() => asIdempotent(() => store.write())).toThrow("some-action called Db (writes-db)");
    expect(seen.writes).toEqual([]);
  });

  it("an async iterable writes at every step and at its close, read to the end or left early", async () => {
    const store = boundedProbe(RateLimitRepository);

    await asIdempotent(async () => {
      const read: number[] = [];
      for await (const step of store.list()) read.push(step);
      expect(read).toEqual([1, 2, 3]);
      const left = store.list();
      await left.next();
      await left.return(undefined);
    });

    expect(seen.writes).toEqual([
      ...["db step 1", "db step 2", "db step 3", "db close"],
      ...["db step 1", "db close"],
    ]);
  });
});

/** A provider's client whose slots, windows and breaker are in the project's own store. */
function ownProvider(clock: VirtualClock, status = 200) {
  const application = applicationContextOf({
    name: "boundary-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: clock.now(),
  });
  const own = new OwnRateLimits(clock, application, new InMemoryDatabase(), guardedDb());
  const calls = new ProviderCalls(boundedStoreOf(RateLimitRepository, own, { clock }), clock);
  const provider = slowProvider(clock, { replies: [{ ...completion("done"), status }] });
  const gate = calls.gateOf("own", RateLimitPolicy.of({ maxConcurrentCalls: 1 }));
  const breaker = calls.breakerOf(
    "own",
    CircuitBreakerPolicy.fixed({
      failureThreshold: 5,
      failureWindow: minutes(1),
      openDuration: seconds(30),
    }),
  );
  const send = resilientFetch(
    {
      provider: "own",
      timeout: seconds(30),
      maxStreamDuration: minutes(5),
      ...(gate === undefined ? {} : { gate }),
      breaker,
      clock,
    },
    provider.fetch,
  );
  const call = async (): Promise<number> => {
    const response = await send("http://own.test/v1", { method: "POST", body: "{}" });
    await response.text();
    return response.status;
  };
  return { call, stats: provider.stats };
}

describe("#1759: a model call of a read-only component over a project's own RateLimitRepository", () => {
  const asJudge = <T>(work: () => T): T => inComponent("some-judge", "read-only", work);

  it("two calls that share one slot both answer", async () => {
    const clock = new VirtualClock();
    const { call, stats } = ownProvider(clock);

    const both = Promise.all([asJudge(call), asJudge(call)]);

    expect(await advanceUntil(clock, both)).toEqual([200, 200]);
    expect(stats()).toMatchObject({ most: 1, answered: 2 });
    expect(seen.writes.filter((write) => write === "db release")).toHaveLength(2);
  });

  it("the breaker counts a failure", async () => {
    const clock = new VirtualClock();
    const { call } = ownProvider(clock, 500);

    const failed = asJudge(call).catch(messagesOf);

    expect(await advanceUntil(clock, failed)).not.toContain("some-judge");
    expect(seen.writes).toContain("db addToWindow");
  });
});

describe("#1759: testUnit of an idempotent action over an own store", () => {
  const input = { message: HELLO };
  // a unit runner has neither: the action under test uses none of them
  const NO_LOG = provide(StepLogger as Class, STEP_LOGGER_OUTSIDE_APPLICATION);
  const NO_FILES = provide(Files as Class, {});

  it("listed as a class: runOnce works, the action's own write is refused", async () => {
    const runAction = testUnit(BoundaryAction, { services: [OwnFencedEffects, NO_LOG, NO_FILES] });
    seen.act = (action) =>
      once(action, () => {
        action.db.query("own write");
      });

    await runAction(input);
    expect(seen.writes).toEqual(["db runOnce", "db own write"]);

    seen.act = writeInBody;
    await expect(runAction(input)).rejects.toThrow("Db (writes-db) in its own body");
  });

  it("given as a ready instance: the store's write is not refused", async () => {
    const ledger = new OwnLedger(guardedDb());
    const runAction = testService(LedgerWriter, {
      services: [provide(CostLedgerRepository as Class, ledger)],
    });

    await runAction.run((writer) => asIdempotent(() => writer.write()));

    expect(seen.writes).toEqual(["db saveAll"]);
  });
});
