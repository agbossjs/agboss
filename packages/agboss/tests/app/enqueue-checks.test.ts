/**
 * #1614 AC2, AC4: what `app.enqueue` checks before it writes, in the order it checks, and what each refusal names — the
 * request a rejection is observed as, the owner id, the business key and its retention, the file caps, the thread's owner,
 * the budgets, the minted thread id, and an instance whose record store keeps no builds.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkedRequest, requestOf } from "../../src/app/enqueue-checks.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { Injectable, SqliteDriver } from "../../src/index.js";
import { DatabaseStorage } from "../../src/storage/index.js";
import { Clock, IdGenerator } from "../../src/infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { BuildStore } from "../../src/turns/index.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { hours, Ttl, usd } from "../../src/units/index.js";
import { readerApplication } from "../files/reader.factory.js";
import { execute } from "../helpers/flow.js";
import {
  ENQUEUE_IDEMPOTENCY_VARIABLE,
  ENQUEUE_PII_VARIABLE,
  EnqueueFiles,
  SealedMemoryStorage,
  enqueueApplication,
} from "./fixtures/enqueue.fixture.js";
import { AnswerDto, rejections, resetEvents } from "./fixtures/run-events.workflow.js";
import { Redeem, VoucherClerk, VouchersApplication } from "./fixtures/run-rejected.workflow.js";

const api = { instances: [{ role: ExecutionRole.Api }] };

/** A bundle input whose document is `kilobytes` of inline bytes (the digest is the caller's claim, never trusted). */
const bundle = (kilobytes: number, note = "n") => {
  const bytes = Buffer.from("a".repeat(kilobytes * 1024));
  return {
    document: {
      mediaType: "text/plain",
      filename: "f.txt",
      inline: bytes.toString("base64"),
      sha256: "0".repeat(64),
      sizeBytes: bytes.byteLength,
    },
    note,
  };
};

beforeAll(() => {
  vi.stubEnv(ENQUEUE_PII_VARIABLE, "checks-pii-key");
  vi.stubEnv(ENQUEUE_IDEMPOTENCY_VARIABLE, "checks-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(() => {
  EnqueueFiles.reset();
  resetEvents();
});

describe("#1614 AC2: the request a refused enqueue is observed as", () => {
  it("AC2: names the operation, the thread, and the tenant only when it is a string", () => {
    expect(requestOf({ threadId: "th-1", tenant: { tenantId: "acme" } })).toEqual({
      operation: ExecutionOperation.Enqueue,
      threadId: "th-1",
      tenantId: "acme",
    });
    expect(requestOf({ tenant: { tenantId: 7 } } as never)).toEqual({
      operation: ExecutionOperation.Enqueue,
      threadId: undefined,
      tenantId: undefined,
    });
    expect(requestOf({})).toEqual({
      operation: ExecutionOperation.Enqueue,
      threadId: undefined,
      tenantId: undefined,
    });
  });
});

describe("#1614 AC2: the first check is that the app is taking roots", () => {
  it("AC2: an app that is closing refuses before the owner, the input or the files are looked at", async () => {
    const inline = { check: vi.fn() };
    const closing = new ApplicationStoppingError({ message: "closing" });
    const parts = {
      accepting: () => {
        throw closing;
      },
      inline,
    };

    await expect(
      checkedRequest(parts as never, {} as never, { text: "x" }, { ownerId: "x\uD800" }),
    ).rejects.toBe(closing);
    expect(inline.check).not.toHaveBeenCalled();
  });
});

const plain = enqueueApplication();
const plainTest = testWith(plain.Application, api);

describe("#1614 AC2: the checks, before anything is written", () => {
  plainTest(
    "AC2: an owner id that is no key's text is refused naming ExecutionOptions and ownerId",
    async ({ app }) => {
      await app.ready();

      const refused = await app
        .enqueue(plain.Start, bundle(1) as never, { ownerId: "x\uD800" })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toContain("ExecutionOptions");
      expect((refused as Error).message).toContain("ownerId");
    },
  );

  plainTest(
    "#1615: a queue that answers slot-taken to a root with no slot key is a broken store, never a replay",
    async ({ app }) => {
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const first = await app.enqueue(plain.Start, bundle(1) as never);
      const held = await queue.findByTenantIdAndExecutionId("default", first.executionId);
      vi.spyOn(queue, "enqueue").mockResolvedValue({ kind: "slot-taken", row: held! });

      const refused = await app
        .enqueue(plain.Start, bundle(1) as never)
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toContain(
        "unreachable: the root queue answered slot-taken",
      );
    },
  );

  plainTest(
    "AC2: a business key that is no key's text is IdempotencyError.InvalidKey naming app.enqueue",
    async ({ app }) => {
      await app.ready();

      const refused = await app
        .enqueue(plain.Start, bundle(1) as never, { idempotencyKey: "order:\uD800" })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(IdempotencyError.InvalidKey);
      expect(refused).toMatchObject({ effect: "app.enqueue" });
    },
  );

  plainTest(
    "AC2: a thread of another owner is refused before an id is claimed or a file offloaded",
    async ({ app }) => {
      await app.ready();
      const leases = app.resolve(ExecutionLeaseRepository);
      await app.enqueue(plain.Start, bundle(1) as never, {
        threadId: "thread-mine",
        ownerId: "owner-1",
      });
      const claim = vi.spyOn(leases, "claimExecutionId");
      EnqueueFiles.reset();

      await expect(
        app.enqueue(plain.Start, bundle(70) as never, {
          threadId: "thread-mine",
          ownerId: "owner-2",
        }),
      ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);

      expect(claim).not.toHaveBeenCalled();
      expect(EnqueueFiles.saved).toEqual([]);
    },
  );
});

@DatabaseStorage({
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
})
class UnsecuredStorage {}

const unsecured = readerApplication({ providers: [EnqueueFiles], storage: UnsecuredStorage });
const unsecuredTest = testWith(unsecured.Application, api);

describe("#1614 AC2: a business key needs the application's idempotency secret", () => {
  unsecuredTest(
    "AC2: without one the enqueue is IdempotencyError.SecretKeyMissing naming app.enqueue, nothing queued",
    async ({ app }) => {
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);

      const refused = await app
        .enqueue(unsecured.Start, bundle(1) as never, { idempotencyKey: "order:1" })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(IdempotencyError.SecretKeyMissing);
      expect(refused).toMatchObject({ effect: "app.enqueue" });
      expect((refused as Error).message).toContain('"app.enqueue"');
      expect((await queue.countByStatus()).queued).toBe(0);
    },
  );
});

const noStore = readerApplication({ providers: [] });
const noStoreTest = testWith(noStore.Application, api);

describe("#1614 AC2: an application whose files stay inline", () => {
  noStoreTest(
    "AC2: an inline file over the cap is refused with nothing claimed, queued or written",
    async ({ app }) => {
      await app.ready();
      const leases = app.resolve(ExecutionLeaseRepository);
      const queue = app.resolve(RootExecutionQueueRepository);
      const claim = vi.spyOn(leases, "claimExecutionId");

      const refused = await app
        .enqueue(noStore.Start, bundle(70) as never)
        .catch((error: unknown) => error);

      expect(refused).toMatchObject({ code: expect.stringContaining("file") as unknown });
      expect(claim).not.toHaveBeenCalled();
      expect((await queue.countByStatus()).queued).toBe(0);
    },
  );
});

const sealed = enqueueApplication(SealedMemoryStorage);
const sealedTest = testWith(sealed.Application, api);

describe("#1614 AC2: the retention and the refusals of a business key", () => {
  sealedTest(
    "AC2: a key lives 24 hours by default, as long as idempotencyTtl says, and for ever with Ttl.Forever",
    async ({ app }) => {
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const row = async (executionId: string) =>
        queue.findByTenantIdAndExecutionId("default", executionId);

      const byDefault = await app.enqueue(sealed.Start, bundle(1) as never, {
        idempotencyKey: "ttl:default",
      });
      const short = await app.enqueue(sealed.Start, bundle(1) as never, {
        idempotencyKey: "ttl:short",
        idempotencyTtl: hours(2),
      });
      const forever = await app.enqueue(sealed.Start, bundle(1) as never, {
        idempotencyKey: "ttl:forever",
        idempotencyTtl: Ttl.Forever,
      });

      const expiry = async (queued: { executionId: string; queuedAt: Date }) =>
        (await row(queued.executionId))?.idempotencyExpiresAt;
      expect(await expiry(byDefault)).toEqual(new Date(byDefault.queuedAt.getTime() + hours(24)));
      expect(await expiry(short)).toEqual(new Date(short.queuedAt.getTime() + hours(2)));
      expect(await expiry(forever)).toBeNull();
    },
  );

  sealedTest("AC2: a ttl that is none is ConfigError.Option, nothing queued", async ({ app }) => {
    await app.ready();
    const queue = app.resolve(RootExecutionQueueRepository);

    const refused = await app
      .enqueue(sealed.Start, bundle(1) as never, {
        idempotencyKey: "ttl:bad",
        idempotencyTtl: 0 as never,
      })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ConfigError.Option);
    expect((refused as Error).message).toContain("app.enqueue: idempotencyTtl");
    expect((await queue.countByStatus()).queued).toBe(0);
  });

  sealedTest(
    "AC2: another asker's replay and a changed input are KeyConflict naming app.enqueue",
    async ({ app }) => {
      await app.ready();
      await app.enqueue(sealed.Start, bundle(1, "same") as never, {
        idempotencyKey: "order:conflict",
        ownerId: "owner-1",
      });

      const other = await app
        .enqueue(sealed.Start, bundle(1, "same") as never, {
          idempotencyKey: "order:conflict",
          ownerId: "owner-2",
        })
        .catch((error: unknown) => error);
      const changed = await app
        .enqueue(sealed.Start, bundle(1, "changed") as never, {
          idempotencyKey: "order:conflict",
          ownerId: "owner-1",
        })
        .catch((error: unknown) => error);

      for (const refused of [other, changed]) {
        expect(refused).toBeInstanceOf(IdempotencyError.KeyConflict);
        expect(refused).toMatchObject({ effect: "app.enqueue" });
        expect((refused as Error).message).toContain('"app.enqueue" was already made');
      }
    },
  );

  sealedTest(
    "AC4: a key whose first root was erased is refused as erased naming the enqueue and the new root",
    async ({ app }) => {
      await app.ready();
      const leases = app.resolve(ExecutionLeaseRepository);
      const first = await app.enqueue(sealed.Start, bundle(1, "one") as never, {
        idempotencyKey: "gdpr:strings",
      });
      await leases.markErased({
        tenantId: "default",
        rootExecutionId: first.executionId,
        threadId: first.threadId,
        ownerId: undefined,
      });

      const refused = await app
        .enqueue(sealed.Start, bundle(1, "one") as never, { idempotencyKey: "gdpr:strings" })
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ExecutionError.Erased);
      expect(refused).toMatchObject({
        scopeKey: "enqueue",
        tenantId: "default",
        effect: "app.enqueue",
        token: 0,
      });
      const named = refused as { leaseExecutionId: string; rootExecutionId: string };
      expect(named.leaseExecutionId).toBe(named.rootExecutionId);
      expect(named.rootExecutionId).not.toBe(first.executionId);
    },
  );
});

describe("#1614 AC2: the budgets of a root are opened before it is queued", () => {
  const vouchers = testWith(VouchersApplication, api);

  vouchers(
    "AC2: a tenant's day spent: the enqueue is refused with limit.budget, observed, nothing queued",
    async ({ app, mockModel }) => {
      mockModel(VoucherClerk).thenReturn(
        replyWith(AnswerDto, { text: "Too dear." }, { cost: usd(0.06) }),
      );
      await execute(app, Redeem, { text: "one", code: "V-1" });
      resetEvents();
      const queue = app.resolve(RootExecutionQueueRepository);

      const refused = await app
        .enqueue(Redeem, { text: "two", code: "V-2" } as never)
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(LimitError.Budget);
      expect(rejections).toHaveLength(1);
      expect(rejections[0]).toMatchObject({
        operation: ExecutionOperation.Enqueue,
        tenantId: "default",
        code: "limit.budget",
      });
      expect((await queue.countByStatus()).queued).toBe(0);
    },
  );
});

/** Minted thread ids a test scripts: what `newThreadId` answers, in order, then fresh ones. */
@Injectable()
class ScriptedIds extends IdGenerator {
  static script: string[] = [];
  static asked = 0;
  static fresh = 0;

  newThreadId(): string {
    ScriptedIds.asked += 1;
    const next = ScriptedIds.script.shift();
    if (next !== undefined) return next;
    ScriptedIds.fresh += 1;
    return `thread-fresh-${String(ScriptedIds.fresh)}`;
  }

  newExecutionId(): string {
    ScriptedIds.fresh += 1;
    return `execution-${String(ScriptedIds.fresh)}`;
  }
}

const scripted = readerApplication({
  providers: [ScriptedIds, EnqueueFiles],
});
const scriptedTest = testWith(scripted.Application, api);

describe("#1614 AC2: the thread of a new root is a minted id the tenant has no thread of", () => {
  beforeEach(() => {
    ScriptedIds.script = [];
    ScriptedIds.asked = 0;
    ScriptedIds.fresh = 0;
  });

  scriptedTest(
    "AC2: an id the tenant already has is not the root's: the generator is asked again",
    async ({ app }) => {
      await app.ready();
      await app.enqueue(scripted.Start, bundle(1) as never, { threadId: "thread-taken" });
      ScriptedIds.script = ["thread-taken", "thread-taken", "thread-free"];
      ScriptedIds.asked = 0;

      const queued = await app.enqueue(scripted.Start, bundle(1) as never);

      expect(queued.threadId).toBe("thread-free");
      expect(ScriptedIds.asked).toBe(3);
    },
  );

  scriptedTest(
    "AC2: a generator that repeats 8 times is ExecutionError.ThreadIdsExhausted with 8 tries, nothing queued",
    async ({ app }) => {
      await app.ready();
      await app.enqueue(scripted.Start, bundle(1) as never, { threadId: "thread-taken" });
      const queue = app.resolve(RootExecutionQueueRepository);
      const before = (await queue.countByStatus()).queued;
      ScriptedIds.script = Array.from({ length: 20 }, () => "thread-taken");
      ScriptedIds.asked = 0;

      const refused = await app
        .enqueue(scripted.Start, bundle(1) as never)
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ExecutionError.ThreadIdsExhausted);
      expect(refused).toMatchObject({ tries: 8 });
      expect(ScriptedIds.asked).toBe(8);
      expect((await queue.countByStatus()).queued).toBe(before);
    },
  );
});

/** A record store written before the build store: it keeps no builds. */
@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class RecordsWithoutBuilds extends InMemoryExecutionRecordRepository {
  override get builds(): BuildStore {
    return undefined as never;
  }
}

const legacy = readerApplication({ providers: [RecordsWithoutBuilds, EnqueueFiles] });
const legacyTest = testWith(legacy.Application, api);
const legacyRuns = testWith(legacy.Application);

describe("#1614 AC2: an instance whose record store keeps no builds", () => {
  legacyTest("AC2: queues a root with no build to name, and stamps none", async ({ app }) => {
    await app.ready();
    const queue = app.resolve(RootExecutionQueueRepository);

    const queued = await app.enqueue(legacy.Start, bundle(1) as never);

    const row = await queue.findByTenantIdAndExecutionId("default", queued.executionId);
    expect(row).toMatchObject({ status: "queued" });
    expect(row?.buildId).toBeUndefined();
    expect(row?.snapshotHash).toBeUndefined();
    expect(row?.buildSequence).toBeUndefined();
  });
});

describe("#1614 AC2: the queued record of a root", () => {
  sealedTest(
    "AC2: says only that the root is queued: no reply, no stop reason, no route, no steps, no cost",
    async ({ app }) => {
      await app.ready();

      const queued = await app.enqueue(sealed.Start, bundle(1) as never);

      const record = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", queued.executionId);
      expect(record).toMatchObject({
        status: "queued",
        replyWith: "",
        stopReason: "",
        route: [],
        steps: [],
      });
      expect(Number(record?.costUsd)).toBe(0);
    },
  );
});

describe("#1614 AC2: a queued root on a store that keeps no builds", () => {
  legacyRuns(
    "AC2: is run by the worker and answered: the build it ran under is none to name",
    async ({ app, mockModel }) => {
      mockModel(legacy.Agent).thenReturnAlways(replyWith("ok"));
      await app.ready();

      const queued = await app.enqueue(legacy.Start, bundle(1) as never);

      await expect
        .poll(
          async () =>
            (
              await app
                .resolve(ExecutionRecordRepository)
                .findByTenantIdAndRunId("default", queued.executionId)
            )?.status,
          { timeout: 8000 },
        )
        .toBe("answered");
    },
  );
});
