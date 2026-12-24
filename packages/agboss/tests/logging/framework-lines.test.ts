/**
 * Spec answer r2 (2026-12-24): a line the framework itself writes (an observer that threw, a recovery that failed) goes through the
 * log's queue when a policy has a detector that may wait — so the line is read, masked, and not only `MASK_FAILED` — in the order of
 * the calls, within the detector's bound and the stop's end.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import { Observer, PiiAction, PiiPolicy } from "../../src/index.js";
import type { PiiMatch, PiiPolicyHandler } from "../../src/index.js";
import {
  frameworkLogOf,
  LogLevel,
  maskedLogOf,
  withLateWrite,
  type LineMask,
  type LogEntry,
} from "../../src/infrastructure/logger.js";
import { LogPipeline, MASK_FAILED } from "../../src/logging/log-pipeline.js";
import { applicationPiiMaskOf } from "../../src/application/application-pii.js";
import { maskFailedOn } from "../../src/pii/mask-failed-log.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute } from "../helpers/flow.js";
import { logged, recordingLog, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  LogEmailPolicy,
  LoggingStart,
  loggingApplication,
  ParentStart,
  SecretCodePolicy,
} from "./logging.fixture.js";

type MaskArguments = Parameters<typeof applicationPiiMaskOf>;

beforeEach(resetLogged);

/** Sees a run's start, then breaks with a value of its own: the framework says so in its log. */
@Observer()
class BreakingObserver {
  onExecutionStart(): void {
    throw new Error("broke on SECRET-7 of bob@example.com");
  }
}

const messagesOf = (code: string): string[] =>
  logged.filter((entry) => entry.code === code).map(({ message }) => message);

/** The application whose observer breaks at a run's start, under `piiPolicies`. */
async function observedApp(
  piiPolicies: readonly Class[],
  options: Parameters<typeof loggingApplication>[0] = {},
) {
  const application = loggingApplication({
    providers: [RecordingLogger],
    observers: [BreakingObserver],
    piiPolicies,
    ...options,
  });
  const { app } = await buildApplication(await applicationOf(application), {});
  return app;
}

/** Lets the queue reach the mask it waits for. */
const asked = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A mask that answers later than it is asked, and never at once. */
const lateMask = (find: RegExp, over: Partial<LineMask> = {}): LineMask => ({
  text: () => MASK_FAILED,
  value: async (text) => {
    await Promise.resolve();
    return String(text).replace(find, "<found>");
  },
  isSyncOnly: false,
  ...over,
});

const nowMask = (find: RegExp): LineMask => ({
  text: (line) => line.replace(find, "<now>"),
  value: () => Promise.reject(new Error("not asked")),
  isSyncOnly: true,
});

/** A pipeline over a logger that keeps its entries, and the framework's log on it. */
function rig(...masks: LineMask[]) {
  const entries: LogEntry[] = [];
  const clock = new VirtualClock();
  const pipeline = new LogPipeline();
  const logger = { write: (entry: LogEntry) => entries.push(entry) } as never;
  pipeline.bind({ logger, clock, application: { instanceId: "i-1" }, mask: masks[0] } as never);
  const view = withLateWrite(
    {
      write: (entry: LogEntry) => {
        pipeline.writeFramework(entry);
      },
    } as never,
    (entry, late) => {
      pipeline.writeFramework(entry, late);
    },
  );
  return { entries, clock, pipeline, log: frameworkLogOf(view, clock, ...masks) };
}

describe("a line of the framework in an application with a project's detector", () => {
  it("is written with what the detector found masked, not as MASK_FAILED", async () => {
    @PiiPolicy({ name: "app-code-pii-policy", description: "x", action: PiiAction.mask() })
    class AppCodePolicy implements PiiPolicyHandler {
      async findMatches(text: string): Promise<readonly PiiMatch[]> {
        return new SecretCodePolicy().findMatches(text);
      }
    }
    const app = await observedApp([LogEmailPolicy, AppCodePolicy]);

    await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    const [message] = messagesOf("observer.failed");
    expect(message).toContain("broke on <app-code> of <email>");
    expect(message).not.toContain(MASK_FAILED);
  });

  it("of a child is masked by the child's own policy too", async () => {
    const app = await observedApp([LogEmailPolicy], {
      childPolicies: [SecretCodePolicy],
      asChild: true,
    });

    await execute(app, ParentStart, { text: "hi" });
    await app.close();

    const messages = messagesOf("observer.failed");
    expect(messages.some((message) => message.includes("<secret-code> of <email>"))).toBe(true);
    for (const message of messages) expect(message).not.toContain("bob@example.com");
  });

  it("of a detector that never answers is MASK_FAILED at its timeout, and holds no stop", async () => {
    @PiiPolicy({ name: "stuck-pii-policy", action: PiiAction.mask(), timeout: ms(10) })
    class SoonStuckPolicy implements PiiPolicyHandler {
      findMatches(): Promise<readonly PiiMatch[]> {
        return new Promise(() => undefined);
      }
    }
    const app = await observedApp([SoonStuckPolicy]);
    await execute(app, LoggingStart, { text: "hi" });

    await app.close({ timeout: ms(300) });

    expect(messagesOf("observer.failed")).toEqual([MASK_FAILED]);
  });
});

describe("the framework's log over the pipeline", () => {
  it("a mask that may wait: the entry has the place, the time and the ids of the call, in the order of the calls", async () => {
    const { entries, clock, pipeline, log } = rig(lateMask(/\d+/));
    const at = clock.now();

    log.warn("a", "first 12", { executionId: "e-1", tenantId: "t-1", attributes: { count: 2 } });
    void clock.advance(seconds(1));
    log.error("b", "second 34");
    expect(entries).toEqual([]);
    await pipeline.settled();

    expect(entries).toEqual([
      {
        level: "warn",
        code: "a",
        message: "first <found>",
        time: at,
        instanceId: "i-1",
        executionId: "e-1",
        tenantId: "t-1",
        attributes: { count: 2 },
      },
      expect.objectContaining({ level: "error", code: "b", message: "second <found>" }),
    ]);
  });

  it("masks that answer at once: written at once, each mask in turn", () => {
    const { entries, log } = rig(nowMask(/a/), nowMask(/b/));

    log.info("a", "a b");

    expect(entries.map(({ message }) => message)).toEqual(["<now> <now>"]);
  });

  it("a workflow above adds its mask in front, and one that may wait makes the line wait", async () => {
    const { entries, pipeline, log } = rig(lateMask(/<found> x/));

    maskedLogOf(log, lateMask(/\d+/)).info("a", "7 x");
    await pipeline.settled();

    expect(entries.map(({ message }) => message)).toEqual(["<found>"]);
  });

  it("a mask that fails, answers with no text or runs past its bound leaves MASK_FAILED, and the queue goes on", async () => {
    for (const failing of [
      lateMask(/x/, { valueOrThrow: () => Promise.reject(new Error("down")) }),
      lateMask(/x/, { value: () => Promise.resolve(7) }),
    ]) {
      const { entries, pipeline, log } = rig(failing);
      log.warn("a", "raw");
      await pipeline.settled();
      expect(entries.map(({ message }) => message)).toEqual([MASK_FAILED]);
    }

    const stuck = lateMask(/x/, {
      value: () => new Promise(() => undefined),
      detectorTimeout: seconds(2),
    });
    const { entries, clock, pipeline, log } = rig(stuck);
    log.warn("a", "raw");
    await vi.waitFor(async () => {
      await clock.advance(seconds(1));
      expect(entries).toHaveLength(1);
    });
    await pipeline.settled();
    expect(entries[0]?.message).toBe(MASK_FAILED);
  });

  it("waits for each mask its own bound, five seconds by default", async () => {
    const never = { value: () => new Promise(() => undefined) };
    for (const [stuck, bound] of [
      [lateMask(/x/, never), 5],
      [lateMask(/x/, { ...never, detectorTimeout: seconds(2) }), 2],
    ] as const) {
      const { entries, clock, pipeline, log } = rig(stuck);
      log.warn("a", "raw");
      await asked();
      await clock.advance(ms(seconds(bound) - 1));
      expect(entries).toEqual([]);
      await clock.advance(ms(1));
      await pipeline.settled();
      expect(entries).toHaveLength(1);
    }
  });

  it("a logger with no queue, and a log made elsewhere, are masked by what is found at once", () => {
    const written: LogEntry[] = [];
    const logger = { write: (entry: LogEntry) => written.push(entry) } as never;
    frameworkLogOf(logger, new VirtualClock(), lateMask(/x/)).info("a", "raw");
    expect(written.map(({ message }) => message)).toEqual([MASK_FAILED]);

    const { log, entries } = recordingLog();
    const masked = maskedLogOf(log, nowMask(/raw/));
    masked.info("a", "raw");
    masked.warn("b", "raw");
    masked.error("c", "raw");
    expect(entries).toEqual([
      { level: "info", code: "a", message: "<now>" },
      { level: "warn", code: "b", message: "<now>" },
      { level: "error", code: "c", message: "<now>" },
    ]);
  });
});

describe("a detector that is stuck", () => {
  /** A mask that answers only while `isStuck` is false; how often it was asked. */
  function stuckMask(over: Partial<LineMask> = {}) {
    const state = { isStuck: true, asked: 0 };
    const mask = lateMask(/raw/, {
      value: (text) => {
        state.asked += 1;
        return state.isStuck
          ? new Promise(() => undefined)
          : Promise.resolve(String(text).replace("raw", "<found>"));
      },
      detectorTimeout: seconds(2),
      ...over,
    });
    return { state, mask };
  }
  const shown = (entries: readonly LogEntry[]): string[] => entries.map(({ message }) => message);

  it("holds up the log for one timeout, not for one a line: the lines after it are failed at once, in order", async () => {
    const { state, mask } = stuckMask();
    const { entries, clock, pipeline, log } = rig(lateMask(/none/), mask);
    for (let line = 0; line < 80; line += 1) log.error(`line-${String(line)}`, "raw");
    await asked();

    await clock.advance(seconds(2));
    await pipeline.settled();

    expect(entries.map(({ code }) => code)).toEqual(
      Array.from({ length: 80 }, (_, line) => `line-${String(line)}`),
    );
    expect(new Set(shown(entries))).toEqual(new Set([MASK_FAILED]));
    expect(state.asked).toBe(1);
  });

  it("is asked again after a pause that doubles up to a minute; an answer ends it", async () => {
    const { state, mask } = stuckMask();
    const { entries, clock, pipeline, log } = rig(mask);
    const line = async (): Promise<string | undefined> => {
      log.error("a", "raw");
      await asked();
      return shown(entries).at(-1);
    };
    await line();
    for (const pause of [2, 4, 8, 16, 32, 60, 60]) {
      await clock.advance(seconds(2));
      const before = state.asked;
      await clock.advance(ms(seconds(pause) - 1));
      expect(await line()).toBe(MASK_FAILED);
      expect(state.asked).toBe(before);
      await clock.advance(ms(1));
      await line();
      expect(state.asked).toBe(before + 1);
    }
    await clock.advance(seconds(2));
    state.isStuck = false;
    await clock.advance(seconds(60));

    expect(await line()).toBe("<found>");
    expect(await line()).toBe("<found>");

    // what comes next starts from the first pause again
    state.isStuck = true;
    await line();
    await clock.advance(seconds(2));
    await clock.advance(seconds(2));
    state.isStuck = false;
    expect(await line()).toBe("<found>");
    await pipeline.settled();
  });

  it("whose mask gives up at that bound by itself is stuck too; one that fails quickly is asked every time", async () => {
    const { clock, pipeline, log, entries } = rig(
      lateMask(/x/, {
        value: () => Promise.reject(new Error("down")),
      }),
    );
    const own = stuckMask({
      valueOrThrow: () => {
        own.state.asked += 1;
        return clock.sleep(seconds(2)).then(() => Promise.reject(new Error("late")));
      },
    });
    const failing = maskedLogOf(log, own.mask);
    log.info("quick", "raw");
    log.info("quick", "raw");
    failing.info("late", "raw");
    failing.info("late", "raw");
    await asked();
    await clock.advance(seconds(2));
    await pipeline.settled();

    expect(own.state.asked).toBe(1);
    expect(entries).toHaveLength(4);
  });

  it("holds up no line of another workflow's mask", async () => {
    const { mask } = stuckMask();
    const { entries, clock, pipeline, log } = rig(lateMask(/raw/));
    maskedLogOf(log, mask).error("a", "raw");
    log.error("b", "raw");
    await asked();
    await clock.advance(seconds(2));
    await pipeline.settled();

    expect(shown(entries)).toEqual([MASK_FAILED, "<found>"]);
  });

  it("a component's lines are failed at once as well, their attributes with them", async () => {
    const { state, mask } = stuckMask();
    const { entries, clock, pipeline } = rig(mask);
    for (const code of ["a", "b", "c"])
      pipeline.log({ level: LogLevel.Info, code, message: "raw", attributes: { note: "raw" } });
    await asked();
    await clock.advance(seconds(2));
    await pipeline.settled();

    expect(state.asked).toBe(1);
    expect(entries.map(({ code, message }) => [code, message])).toEqual([
      ["a", MASK_FAILED],
      ["b", MASK_FAILED],
      ["c", MASK_FAILED],
    ]);
    expect(JSON.stringify(entries)).not.toContain("raw");
  });
});

describe("the application's own mask", () => {
  it("says what it gave up on as a warning with the count", () => {
    const { log, entries } = recordingLog();
    maskFailedOn(log)(3);
    expect(entries).toEqual([
      {
        level: "warn",
        code: "pii.mask-failed",
        message:
          "the PII mask gave up on 3 string(s) of a value (a detector threw or ran past its timeout): they are shown as a placeholder",
      },
    ]);
  });

  it("tells how many strings of a value it gave up on, a workflow's policies included", async () => {
    const told: number[] = [];
    const mask = applicationPiiMaskOf(
      asFixture<MaskArguments[0]>({ piiPolicies: [] }),
      asFixture<MaskArguments[1]>({}),
      asFixture<MaskArguments[2]>({}),
      {
        processEnv: {},
        fieldKey: "k",
        contexts: asFixture<MaskArguments[3]["contexts"]>({
          tenantContext: Object,
          executionContext: Object,
        }),
        onMaskFailed: (strings) => {
          told.push(strings);
        },
      },
    );
    const down = runtimePolicyOf({
      meta: { name: "down-pii-policy", action: PiiAction.mask(), deps: [] },
      instance: { findMatches: () => Promise.reject(new Error("down")) },
      key: "k",
    });
    expect(await mask.value(["a", "b"])).toEqual(["a", "b"]);

    mask.withWorkflow({ observed: new PiiPolicySet([down], "k"), shapes: undefined });

    expect(await mask.value(["a", "b"])).toEqual([MASK_FAILED, MASK_FAILED]);
    expect(told).toEqual([2]);
  });
});
