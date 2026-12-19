/** #1613: what `app.watchExecution` refuses before it reads a store. */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { watchExecutionOf } from "../../src/application/instance-watch.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { delta, TREE, capped } from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { WatchExecutionOptions } from "../../src/app/watch-types.js";
import { asFixture } from "../helpers/as-fixture.js";

const world = () => {
  const streams = new InMemoryExecutionStreamRepository(new InMemoryDatabase());
  const asked: unknown[][] = [];
  const state: { owner: string | undefined } = { owner: "owner-1" };
  const records = asFixture<Parameters<typeof watchExecutionOf>[0]["records"]>({
    findByTenantIdAndRunId: (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve({ workflow: "desk-workflow", threadId: "thread-1" });
    },
    threadOwner: (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve(state.owner === "thread-unknown" ? undefined : { owner: state.owner });
    },
  });
  const watch = watchExecutionOf({ executionStreams: streams, records, clock: new VirtualClock() });
  return {
    streams,
    watch,
    asked,
    setOwner: (owner: string | undefined) => {
      state.owner = owner;
    },
  };
};

const issuesOf = async (read: () => Promise<unknown>) => {
  const error = await read().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ValidationError.DtoInvalid);
  return (error as ValidationError.DtoInvalid).issues.map((issue) => issue.path);
};

const drain = async (events: AsyncIterable<unknown>): Promise<number> => {
  let count = 0;
  for await (const event of events) {
    expect(event).toBeDefined();
    count += 1;
  }
  return count;
};

describe("app.watchExecution's arguments (#1613)", () => {
  it.each<[string, WatchExecutionOptions]>([
    ["afterSequence", { afterSequence: -1 }],
    ["afterSequence", { afterSequence: 1.5 }],
    ["afterSequence", { afterSequence: Number.NaN }],
    ["view", asFixture<WatchExecutionOptions>({ view: "root" })],
    ["follow", asFixture<WatchExecutionOptions>({ follow: "yes" })],
    ["ownerId", { ownerId: "" }],
  ])(
    "a bad %s is validation.dto-invalid naming it, before any store is read",
    async (path, options) => {
      const { watch, asked } = world();

      expect(await issuesOf(() => drain(watch("root-1", options)))).toContain(path);
      expect(asked).toEqual([]);
    },
  );

  it("a field it does not know is refused, never ignored", async () => {
    const { watch } = world();

    expect(
      await issuesOf(() =>
        drain(watch("root-1", asFixture<WatchExecutionOptions>({ afterSequnce: 3 }))),
      ),
    ).toEqual(["afterSequnce"]);
  });

  it("a root execution id that is no key's text is refused naming it, never read", async () => {
    const { watch, asked } = world();

    expect(await issuesOf(() => drain(watch("a\uD800", {})))).toEqual(["rootExecutionId"]);
    expect(asked).toEqual([]);
  });

  it("a tenant id that is no key's text is refused", async () => {
    const { watch } = world();

    await expect(drain(watch("root-1", { tenantId: "t\uD800" }))).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
  });

  it("the default tenant and the operator view: a read of the records by the tenant, the root and the thread's owner", async () => {
    const { watch, streams, asked } = world();
    await streams.appendBatch(TREE, [delta(TREE, "x")], capped(10, { isTerminal: true }));

    expect(
      await drain(
        watch(TREE.rootExecutionId, { follow: false, view: "client", ownerId: "owner-1" }),
      ),
    ).toBe(1);

    expect(asked).toEqual([
      ["default", TREE.rootExecutionId],
      ["desk-workflow", "default", "thread-1"],
    ]);
  });

  it("with no options at all it watches the default tenant", async () => {
    const { watch, streams } = world();
    await streams.appendBatch(TREE, [delta(TREE, "x")], capped(10, { isTerminal: true }));

    expect(await drain(watch(TREE.rootExecutionId))).toBe(1);
  });
});

describe("what app.watchExecution reads and says (#1613)", () => {
  const dtoOf = async (read: () => Promise<unknown>) => {
    const error = await read().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    return error as ValidationError.DtoInvalid;
  };

  it("a refusal names the options' DTO, the field and what it must be", async () => {
    const { watch } = world();

    const cursor = await dtoOf(() => drain(watch("root-1", { afterSequence: -1 })));
    const view = await dtoOf(() =>
      drain(watch("root-1", asFixture<WatchExecutionOptions>({ view: "root" }))),
    );
    const follow = await dtoOf(() =>
      drain(watch("root-1", asFixture<WatchExecutionOptions>({ follow: "yes" }))),
    );

    expect(cursor.dto).toBe("WatchExecutionOptions");
    expect(cursor.issues).toEqual([
      { path: "afterSequence", reason: "a cursor is a whole number of 0 or more" },
    ]);
    expect(view.issues).toEqual([{ path: "view", reason: "a view is one of client, operator" }]);
    expect(follow.issues).toEqual([{ path: "follow", reason: "follow is true or false" }]);
  });

  it("a cursor of 0 is a cursor", async () => {
    const { watch, streams } = world();
    await streams.appendBatch(TREE, [delta(TREE, "x")], capped(10, { isTerminal: true }));

    expect(await drain(watch(TREE.rootExecutionId, { afterSequence: 0 }))).toBe(1);
  });

  it("the owner of the thread is the client's to be: another, or none, is refused; a thread with no owner needs none; an unknown thread is no owner's", async () => {
    const owned = world();
    const open = world();
    open.setOwner(undefined);
    const missing = world();
    missing.setOwner("thread-unknown");
    for (const one of [owned, open, missing])
      await one.streams.appendBatch(TREE, [delta(TREE, "x")], capped(10, { isTerminal: true }));

    await expect(
      drain(owned.watch(TREE.rootExecutionId, { view: "client", ownerId: "other" })),
    ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    await expect(
      drain(owned.watch(TREE.rootExecutionId, { view: "client" })),
    ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    expect(
      await drain(owned.watch(TREE.rootExecutionId, { view: "client", ownerId: "owner-1" })),
    ).toBe(1);
    expect(await drain(open.watch(TREE.rootExecutionId, { view: "client" }))).toBe(1);
    expect(await drain(missing.watch(TREE.rootExecutionId, { view: "client" }))).toBe(1);
  });

  it("it follows by default; follow: false drains and returns", async () => {
    const { watch, streams } = world();
    await streams.appendBatch(TREE, [delta(TREE, "x")], capped(10));

    expect(await drain(watch(TREE.rootExecutionId, { follow: false }))).toBe(1);
    const stop = new AbortController();
    const following = drain(watch(TREE.rootExecutionId, { signal: stop.signal }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    let isDone = false;
    void following.then(() => {
      isDone = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(isDone).toBe(false);
    stop.abort();

    expect(await following).toBe(1);
  });
});
