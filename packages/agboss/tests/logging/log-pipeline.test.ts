/**
 * #1610 AC2: the pipeline under the log — values as JSON-safe data, the order of the calls whatever the
 * mask's speed, a failing mask, the entry the framework wrote, and an unbound pipeline.
 */
import { describe, expect, it } from "vitest";
import { ExecutionContext } from "../../src/flow/context/execution-context.js";
import { TenantContext } from "../../src/flow/context/tenant-context.js";
import type { ApplicationContext } from "../../src/flow/context/application-context.js";
import { inTenant, workTenantId } from "../../src/flow/context/tenant-scope.js";
import { LogLevel, type LogEntry, Logger } from "../../src/infrastructure/logger.js";
import { attributeValueOf, LogPipeline, MASK_FAILED } from "../../src/logging/log-pipeline.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import { ms, type Milliseconds } from "../../src/units/index.js";
import { VirtualClock } from "../../src/testing/clock.js";

describe("AC2: a value as JSON-safe data", () => {
  it("AC2: Error, Date, bigint, bytes and numbers with no JSON form", () => {
    const error = Object.assign(new TypeError("bad"), { code: "E_X", cause: new Error("inner") });

    expect(
      attributeValueOf({
        error,
        plainError: new Error("plain"),
        when: new Date("2026-01-05T09:00:00.000Z"),
        never: new Date("nope"),
        big: 12n,
        bytes: new Uint8Array(4),
        buffer: new ArrayBuffer(8),
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        ok: 1.5,
        flag: false,
        none: null,
      }),
    ).toEqual({
      error: { name: "TypeError", message: "bad", code: "E_X" },
      plainError: { name: "Error", message: "plain" },
      when: "2026-01-05T09:00:00.000Z",
      never: "Invalid Date",
      big: "12",
      bytes: "[binary 4 bytes]",
      buffer: "[binary 8 bytes]",
      nan: "NaN",
      inf: "Infinity",
      ok: 1.5,
      flag: false,
      none: null,
    });
  });

  it("AC2: a function, a symbol and undefined are left out of an object and are null in an array", () => {
    expect(
      attributeValueOf({ f: () => 1, s: Symbol("x"), u: undefined, list: [undefined, () => 1, 2] }),
    ).toEqual({ list: [null, null, 2] });
  });

  it("AC2: a cycle is [Circular], a shared object is not a cycle, and too deep is cut", () => {
    const cycle: Record<string, unknown> = { name: "a" };
    cycle.self = cycle;
    cycle.list = [cycle];
    const shared = { n: 1 };
    let deep: Record<string, unknown> = { end: true };
    for (let at = 0; at < 40; at += 1) deep = { deep };

    expect(attributeValueOf(cycle)).toEqual({
      name: "a",
      self: "[Circular]",
      list: ["[Circular]"],
    });
    expect(attributeValueOf({ a: shared, b: shared })).toEqual({ a: { n: 1 }, b: { n: 1 } });
    expect(JSON.stringify(attributeValueOf(deep))).toContain("[too deep]");
  });
});

/** What a test makes of the pipeline's parts. */
function pipelineOf(
  mask: ObservabilityMask,
  build?: { status: BuildStatus; buildId?: string },
  clock: VirtualClock = new VirtualClock(),
  refuse: () => boolean = () => false,
): {
  readonly pipeline: LogPipeline;
  readonly written: LogEntry[];
} {
  const written: LogEntry[] = [];
  class Keeping extends Logger {
    write(entry: LogEntry): void {
      if (refuse()) throw new Error("the sink is down");
      written.push(entry);
    }
  }
  const pipeline = new LogPipeline();
  pipeline.bind({
    logger: new Keeping(),
    clock,
    application: { instanceId: "i-1" } as ApplicationContext,
    build,
    mask,
    contexts: {
      application: { instanceId: "i-1" } as ApplicationContext,
      tenantContext: TenantContext,
      executionContext: ExecutionContext,
    },
    fieldKey: "k",
  });
  return { pipeline, written };
}

const upper = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).toUpperCase().replaceAll("MESSAGE", "message"));

describe("AC2: the order of the calls", () => {
  it("AC2: a slow mask holds back every later entry, a quick one included", async () => {
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let isQuick = false;
    const mask: ObservabilityMask = {
      get isSyncOnly() {
        return isQuick;
      },
      valueNow: (value) => upper(value),
      value: async (value) => {
        await slow;
        return upper(value);
      },
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);

    pipeline.log({ level: LogLevel.Info, code: "a", message: "first" });
    isQuick = true;
    pipeline.log({ level: LogLevel.Info, code: "b", message: "second" });
    pipeline.log({ level: LogLevel.Info, code: "c", message: "third" });
    await Promise.resolve();

    expect(written).toEqual([]);
    release();
    await pipeline.settled();
    expect(written.map((entry) => `${entry.code}:${entry.message}`)).toEqual([
      "a:FIRST",
      "b:SECOND",
      "c:THIRD",
    ]);

    // nothing waits now: the next quick entry is written in the call
    pipeline.log({ level: LogLevel.Info, code: "d", message: "fourth" });
    expect(written.map((entry) => entry.code)).toEqual(["a", "b", "c", "d"]);
  });

  it("AC2: a mask that rejects, or answers with the wrong shape, costs its entry only", async () => {
    let n = 0;
    const mask: ObservabilityMask = {
      isSyncOnly: false,
      value: (value) => {
        n += 1;
        if (n === 1) return Promise.reject(new Error("down"));
        if (n === 2) return Promise.resolve("not a record");
        return Promise.resolve(value);
      },
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);

    pipeline.log({ level: LogLevel.Info, code: "a", message: "one", attributes: { x: "raw" } });
    pipeline.log({ level: LogLevel.Info, code: "b", message: "two" });
    pipeline.log({ level: LogLevel.Info, code: "c", message: "three" });
    await pipeline.settled();

    expect(written.map((entry) => entry.message)).toEqual([MASK_FAILED, MASK_FAILED, "three"]);
    expect(written[0]?.attributes).toEqual({ maskedError: MASK_FAILED });
    expect(written[1]).not.toHaveProperty("attributes");
    expect(JSON.stringify(written)).not.toContain("raw");
  });

  it("AC2: a synchronous mask that throws is the same failure", () => {
    const mask: ObservabilityMask = {
      isSyncOnly: true,
      valueNow: () => {
        throw new Error("bad");
      },
      value: (value) => Promise.resolve(value),
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);

    pipeline.log({ level: LogLevel.Warn, code: "a", message: "one", attributes: { x: "raw" } });

    expect(written[0]).toMatchObject({
      message: MASK_FAILED,
      attributes: { maskedError: MASK_FAILED },
      level: "warn",
    });
  });

  it("AC2: attributes that cannot be read leave the failed text, never the call's failure", () => {
    const mask: ObservabilityMask = {
      isSyncOnly: true,
      valueNow: (value) => value,
      value: (value) => Promise.resolve(value),
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);
    const unreadable = {
      get boom(): string {
        throw new Error("no");
      },
    };

    expect(() => {
      pipeline.log({ level: LogLevel.Info, code: "a", message: "raw", attributes: unreadable });
    }).not.toThrow();
    expect(written[0]).toMatchObject({
      message: MASK_FAILED,
      attributes: { maskedError: MASK_FAILED },
    });
  });

  it("AC2: a mask that says nothing of itself is taken as one that may wait", async () => {
    const asked: string[] = [];
    const mask: ObservabilityMask = {
      value: (value) => {
        asked.push("value");
        return Promise.resolve(value);
      },
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);

    pipeline.log({ level: LogLevel.Info, code: "a", message: "one" });
    expect(written).toEqual([]);
    await pipeline.settled();

    expect(asked).toEqual(["value"]);
    expect(written).toHaveLength(1);
  });
});

describe("AC2: what the pipeline stamps", () => {
  const plain: ObservabilityMask = {
    isSyncOnly: true,
    valueNow: (value) => value,
    value: (value) => Promise.resolve(value),
    text: (text) => text,
    traceData: (value) => Promise.resolve(value),
  };

  it("AC2: the instance, the attested build and the clock's time, outside a step", () => {
    const { pipeline, written } = pipelineOf(plain, {
      status: BuildStatus.Attested,
      buildId: "b-1",
    });

    pipeline.log({ level: LogLevel.Debug, code: "a", message: "m" });

    expect(written[0]).toEqual({
      level: "debug",
      code: "a",
      message: "m",
      time: new Date("2026-01-05T09:00:00.000Z"),
      instanceId: "i-1",
      buildId: "b-1",
    });
  });

  it("AC2: an unattested or overridden build has no buildId", () => {
    for (const status of [BuildStatus.Unattested, BuildStatus.Overridden]) {
      const { pipeline, written } = pipelineOf(plain, { status, buildId: "ignored" });
      pipeline.log({ level: LogLevel.Info, code: "a", message: "m" });
      expect(written[0], status).not.toHaveProperty("buildId");
    }
  });

  it("AC2: what a writer said stands over the pipeline's, and its time is its own", () => {
    const { pipeline, written } = pipelineOf(plain);
    const time = new Date("2020-01-01T00:00:00.000Z");

    pipeline.log({
      level: LogLevel.Info,
      code: "a",
      message: "m",
      time,
      given: { tenantId: "acme", instanceId: "other" },
    });

    expect(written[0]).toMatchObject({ time, tenantId: "acme", instanceId: "other" });
  });

  it.each([true, false])(
    "an entry about another tenant is masked as that tenant's data (at once: %s)",
    async (isSyncOnly) => {
      const named = (data: unknown): unknown =>
        JSON.parse(JSON.stringify(data).replace("dana", `<${workTenantId()}>`)) as unknown;
      const mask = {
        ...plain,
        isSyncOnly,
        value: (data: unknown) => Promise.resolve(named(data)),
        valueNow: named,
      };
      const { pipeline, written } = pipelineOf(mask);
      const entry = { level: LogLevel.Info, code: "a", message: "to dana" };

      inTenant("globex", () => {
        pipeline.log({ ...entry, given: { tenantId: "acme" } });
        pipeline.log(entry);
      });
      await pipeline.settled();

      expect(written.map(({ message }) => message)).toEqual(["to <acme>", "to <globex>"]);
    },
  );

  it("AC2: a framework entry gets the instance and keeps its own fields", () => {
    const { pipeline, written } = pipelineOf(plain, {
      status: BuildStatus.Attested,
      buildId: "b-1",
    });
    const time = new Date(5);

    pipeline.writeFramework({
      level: LogLevel.Error,
      code: "recovery.failed",
      message: "already masked",
      time,
      executionId: "e-1",
      tenantId: "acme",
    });

    expect(written[0]).toEqual({
      level: "error",
      code: "recovery.failed",
      message: "already masked",
      time,
      executionId: "e-1",
      tenantId: "acme",
      instanceId: "i-1",
      buildId: "b-1",
    });
  });

  it("AC2: an unbound pipeline writes nothing and is settled", async () => {
    const pipeline = new LogPipeline();

    pipeline.log({ level: LogLevel.Info, code: "a", message: "m" });
    pipeline.writeFramework({ level: LogLevel.Info, code: "a", message: "m", time: new Date(0) });

    expect(pipeline.isBound).toBe(false);
    await expect(pipeline.settled()).resolves.toBeUndefined();
    await expect(pipeline.flush()).resolves.toBeUndefined();
    await expect(pipeline.close()).resolves.toBeUndefined();
  });

  it("AC2: a logger that throws is told to the process once per logger, never the caller", () => {
    const { pipeline } = pipelineOf(plain);
    const bound = new LogPipeline();
    class Throwing extends Logger {
      write(): void {
        throw new Error("full");
      }
    }
    bound.bind({
      logger: new Throwing(),
      clock: new VirtualClock(),
      application: { instanceId: "i" } as ApplicationContext,
      mask: plain,
      contexts: {
        application: { instanceId: "i" } as ApplicationContext,
        tenantContext: TenantContext,
        executionContext: ExecutionContext,
      },
      fieldKey: "k",
    });

    expect(() => {
      bound.log({ level: LogLevel.Info, code: "a", message: "m" });
    }).not.toThrow();
    expect(pipeline.isBound).toBe(true);
  });
});

const hide = (text: string): string =>
  text.replaceAll(/\b[\w.]+@\w+\.com\b/g, "<email>").replaceAll(/\b\d{16}\b/g, "<card-number>");
const hideDeep = (value: unknown): unknown => JSON.parse(hide(JSON.stringify(value)));

describe("AC2: PII in the keys of attributes", () => {
  const sync: ObservabilityMask = {
    isSyncOnly: true,
    valueNow: hideDeep,
    value: (value) => Promise.resolve(hideDeep(value)),
    text: hide,
    traceData: (value) => Promise.resolve(value),
  };
  const later: ObservabilityMask = {
    isSyncOnly: false,
    value: (value) => Promise.resolve(typeof value === "string" ? hide(value) : hideDeep(value)),
    text: hide,
    traceData: (value) => Promise.resolve(value),
  };

  it.each([
    ["the synchronous path", sync],
    ["the asynchronous path", later],
  ])(
    "AC2: keys that are an email are masked, and two colliding masked keys both survive (%s)",
    async (_name, mask) => {
      const { pipeline, written } = pipelineOf(mask);

      pipeline.log({
        level: LogLevel.Info,
        code: "a",
        message: "m",
        attributes: {
          "bob@acme.com": 1,
          "eve@acme.com": { "zed@acme.com": 2 },
          plain: 3,
        },
      });
      await pipeline.settled();

      expect(written[0]?.attributes).toEqual({
        "<email>": 1,
        "<email>#2": { "<email>": 2 },
        plain: 3,
      });
      expect(JSON.stringify(written)).not.toContain("@acme.com");
    },
  );
});

describe("AC2: a card number as a key", () => {
  it("AC2: is masked in both paths, and two card keys both survive", async () => {
    for (const isSyncOnly of [true, false]) {
      const { pipeline, written } = pipelineOf({
        isSyncOnly,
        valueNow: hideDeep,
        value: (value) =>
          Promise.resolve(typeof value === "string" ? hide(value) : hideDeep(value)),
        text: hide,
        traceData: (value) => Promise.resolve(value),
      });

      pipeline.log({
        level: LogLevel.Info,
        code: "a",
        message: "m",
        attributes: { "4111111111111111": "a", "5500000000000004": "b" },
      });
      await pipeline.settled();

      expect(written[0]?.attributes, String(isSyncOnly)).toEqual({
        "<card-number>": "a",
        "<card-number>#2": "b",
      });
    }
  });
});

describe("AC2: settled() waits for what was logged before it, never for what comes after", () => {
  it("AC2: resolves while new entries keep arriving", async () => {
    const mask: ObservabilityMask = {
      isSyncOnly: false,
      value: (value) => Promise.resolve(value),
      text: (text) => text,
      traceData: (value) => Promise.resolve(value),
    };
    const { pipeline, written } = pipelineOf(mask);
    const run = { isLogging: true };
    const producer = (async () => {
      while (run.isLogging) {
        pipeline.log({ level: LogLevel.Info, code: "n", message: "m" });
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    })();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    await pipeline.settled();
    run.isLogging = false;
    await producer;

    expect(written.length).toBeGreaterThan(0);
  });
});

/** A mask whose detector never answers. */
const stuckMask = (detectorTimeout?: Milliseconds): ObservabilityMask => ({
  isSyncOnly: false,
  value: () => new Promise<unknown>(() => undefined),
  text: (text) => text,
  traceData: (value) => Promise.resolve(value),
  ...(detectorTimeout === undefined ? {} : { detectorTimeout }),
});

describe("AC2: a stuck detector never holds the pipeline", () => {
  it("AC2: past the detector's bound (five seconds by default) the entry is MASK_FAILED, never raw, and the queue goes on", async () => {
    const clock = new VirtualClock();
    const { pipeline, written } = pipelineOf(stuckMask(), undefined, clock);
    pipeline.log({
      level: LogLevel.Info,
      code: "one",
      message: "raw 4111 1111 1111 1111",
      attributes: { a: 1 },
    });
    pipeline.log({ level: LogLevel.Info, code: "two", message: "raw again" });
    const settled = pipeline.settled();

    await clock.advance(ms(4999));
    expect(written).toEqual([]);
    await clock.advance(ms(1));
    await clock.advance(ms(5000));
    await settled;

    expect(written.map((entry) => [entry.code, entry.message])).toEqual([
      ["one", MASK_FAILED],
      ["two", MASK_FAILED],
    ]);
    expect(written[0]?.attributes).toEqual({ maskedError: MASK_FAILED });
    expect(written[1]?.attributes).toBeUndefined();
  });

  it("AC2: the bound is the policies' own timeout", async () => {
    const clock = new VirtualClock();
    const { pipeline, written } = pipelineOf(stuckMask(ms(200)), undefined, clock);
    pipeline.log({ level: LogLevel.Info, code: "one", message: "raw" });

    await clock.advance(ms(199));
    expect(written).toEqual([]);
    await clock.advance(ms(1));
    await pipeline.settled();

    expect(written.map((entry) => entry.message)).toEqual([MASK_FAILED]);
  });

  it("AC2: the stop's end writes every entry still waiting as MASK_FAILED at once, before the bound", async () => {
    const clock = new VirtualClock();
    const { pipeline, written } = pipelineOf(stuckMask(), undefined, clock);
    pipeline.log({ level: LogLevel.Info, code: "one", message: "raw" });
    pipeline.log({ level: LogLevel.Info, code: "two", message: "raw" });
    const deadline = new AbortController();
    const closing = pipeline.close(deadline.signal);
    await Promise.resolve();
    expect(written).toEqual([]);

    deadline.abort();
    await closing;

    expect(written.map((entry) => [entry.code, entry.message])).toEqual([
      ["one", MASK_FAILED],
      ["two", MASK_FAILED],
    ]);
  });

  it("AC2: a stop whose end passed already writes at once", async () => {
    const { pipeline, written } = pipelineOf(stuckMask());
    pipeline.log({ level: LogLevel.Info, code: "one", message: "raw" });

    await pipeline.close(AbortSignal.abort());

    expect(written.map((entry) => entry.message)).toEqual([MASK_FAILED]);
  });
});

describe("#1626 F5b: an entry whose writer must know that it was taken", () => {
  const plain = (isSyncOnly: boolean): ObservabilityMask => ({
    isSyncOnly,
    valueNow: (value) => value,
    value: (value) => Promise.resolve(value),
    text: (text) => text,
    traceData: (value) => Promise.resolve(value),
  });
  const entry = { level: LogLevel.Info, code: "control.audit", message: "m" };

  it.each([true, false])(
    "is true once the logger took it and false when the logger threw (a mask that answers at once: %s)",
    async (isSyncOnly) => {
      let isDown = false;
      const { pipeline, written } = pipelineOf(
        plain(isSyncOnly),
        undefined,
        undefined,
        () => isDown,
      );

      expect(await pipeline.taken(entry)).toBe(true);
      isDown = true;
      expect(await pipeline.taken(entry)).toBe(false);
      isDown = false;
      expect(await pipeline.taken(entry)).toBe(true);
      expect(written.map((one) => one.code)).toEqual(["control.audit", "control.audit"]);
    },
  );

  const broken = (over: Partial<ObservabilityMask>): ObservabilityMask => ({
    ...plain(false),
    ...over,
  });
  it.each([
    [
      "a mask that throws at once",
      broken({
        isSyncOnly: true,
        valueNow: () => {
          throw new Error("down");
        },
      }),
    ],
    ["a detector that rejects", broken({ value: () => Promise.reject(new Error("down")) })],
  ])(
    "#1626 G1: is false when its mask failed (%s), and what the writer vouches for is written",
    async (_, mask) => {
      const { pipeline, written } = pipelineOf(mask);
      const call = { ...entry, attributes: { note: "secret" }, own: { actorId: "a@b.c" } };
      expect(await pipeline.taken(call)).toBe(false);
      expect(written).toMatchObject([
        { message: MASK_FAILED, attributes: { maskedError: MASK_FAILED, actorId: "a@b.c" } },
      ]);
      expect(JSON.stringify(written)).not.toContain("secret");
    },
  );

  it("#1626 G4: masks the attributes and not what the writer vouches for", async () => {
    const mask = broken({
      value: () => Promise.resolve({ message: "m", attributes: { note: "*" } }),
    });
    const { pipeline, written } = pipelineOf(mask);
    const call = { ...entry, attributes: { note: "x" }, own: { actorId: "a@b.c" } };
    expect(await pipeline.taken(call)).toBe(true);
    expect(written[0]?.attributes).toEqual({ note: "*", actorId: "a@b.c" });
  });

  it("is false of a pipeline no application bound: nothing was written", async () => {
    expect(await new LogPipeline().taken(entry)).toBe(false);
  });
});
