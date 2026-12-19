/** #1613: what `app.watchExecution` refuses before it reads a store. */
import { describe, expect, it } from "vitest";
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
  const records = asFixture<Parameters<typeof watchExecutionOf>[0]["records"]>({
    findByTenantIdAndRunId: (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve({ workflow: "desk-workflow", threadId: "thread-1" });
    },
    threadOwner: (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve({ owner: "owner-1" });
    },
  });
  const watch = watchExecutionOf({ executionStreams: streams, records, clock: new VirtualClock() });
  return { streams, watch, asked };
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
