/**
 * #1685: a project's `@PiiPolicy` detector bounded outside the log pipeline — the observability mask walks a
 * value under one deadline (AC1), and the model boundary fails closed with a PII error (AC2).
 */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiKind } from "../../src/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { maskedModelText, maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { maskedLater, payloadOf } from "../../src/logging/log-payload.js";
import type { PiiMatch, PiiPolicyMeta } from "../../src/pii/pii-policy.decorator.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds, type Milliseconds } from "../../src/units/index.js";

type Finder = (text: string) => readonly PiiMatch[] | Promise<readonly PiiMatch[]>;

/** A project's detector with the given answer and (optionally) `timeout`. */
function policyOf(name: string, findMatches: Finder, timeout?: Milliseconds, refusal?: Finder) {
  const meta: PiiPolicyMeta = {
    name,
    action: PiiAction.mask(),
    deps: [],
    ...(timeout === undefined ? {} : { timeout }),
  };
  return { meta, instance: { findMatches, ...(refusal === undefined ? {} : { refusal }) } };
}

function setOf(clock: VirtualClock, ...policies: ReturnType<typeof policyOf>[]): PiiPolicySet {
  return new PiiPolicySet(
    policies.map(({ meta, instance }) => runtimePolicyOf({ meta, instance, key: "k", clock })),
    "field-key",
  );
}

/** A detector that never answers until `release`, and counts its calls. */
function stuck() {
  const calls: string[] = [];
  let release: (matches: readonly PiiMatch[]) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const findMatches: Finder = (text) => {
    calls.push(text);
    return new Promise<readonly PiiMatch[]>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
  };
  return {
    findMatches,
    calls,
    release: (m: readonly PiiMatch[] = []) => {
      release(m);
    },
    fail: (e: Error) => {
      fail(e);
    },
  };
}

/** Whether `promise` has settled after the work already queued ran. */
async function settled(promise: Promise<unknown>): Promise<"pending" | "done"> {
  let state: "pending" | "done" = "pending";
  void promise.then(
    () => {
      state = "done";
    },
    () => {
      state = "done";
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return state;
}

/** A clock that keeps the signal of every sleep it was asked for. */
class WatchedClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];
  override sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

// the names of the fields are the framework's own: no detector is asked about them (any other key a stuck detector cannot tell is
// masked too: `observed-walk.test.ts`)
describe("#1685 AC1: the observability mask walks a value under one deadline", () => {
  it("AC1: every string leaf is MASK_FAILED once the one deadline passes, the shape and the numbers stay", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );
    const walked = mask.value({
      input: "one",
      count: 7,
      output: { steps: ["two", "three"], isHeld: true },
      text: "",
    });

    expect(await settled(walked)).toBe("pending");
    await clock.advance(seconds(5));

    expect(await walked).toEqual({
      input: MASK_FAILED,
      count: 7,
      output: { steps: [MASK_FAILED, MASK_FAILED], isHeld: true },
      text: "",
    });
    // the stuck detector was asked once; the rest did not wait for it
    expect(detector.calls).toEqual(["one"]);
  });

  it("AC1: no N x 5 s — thirty strings end with the one deadline", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );
    const walked = mask.value(Array.from({ length: 30 }, (_, at) => `text ${String(at)}`));

    await clock.advance(seconds(5));

    expect(await walked).toEqual(Array.from({ length: 30 }, () => MASK_FAILED));
    expect(clock.now().getTime() - new Date("2026-01-05T09:00:00.000Z").getTime()).toBe(5000);
  });

  it("AC1: the bound is the largest policy timeout, five seconds when none sets one", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(
        clock,
        policyOf("quick-pii-policy", () => [], seconds(2)),
        policyOf("slow-pii-policy", detector.findMatches, seconds(8)),
      ),
      undefined,
      clock,
    );
    const walked = mask.value({ text: "x" });

    await clock.advance(seconds(7));
    expect(await settled(walked)).toBe("pending");
    await clock.advance(seconds(1));

    expect(await walked).toEqual({ text: MASK_FAILED });
  });

  it("AC1: a detector that throws fails the rest of the walk at once, with no waiting", async () => {
    const clock = new VirtualClock();
    const calls: string[] = [];
    const mask = observabilityMaskOf(
      setOf(
        clock,
        policyOf("broken-pii-policy", (text) => {
          calls.push(text);
          if (text === "bad")
            return Promise.reject(new Error("detector broke on secret@example.com"));
          return [];
        }),
      ),
      undefined,
      clock,
    );

    const shown = await mask.value({
      input: "fine",
      output: "bad",
      reason: "after",
      steps: ["more"],
    });

    expect(shown).toEqual({
      input: "fine",
      output: MASK_FAILED,
      reason: MASK_FAILED,
      steps: [MASK_FAILED],
    });
    expect(calls).toEqual(["fine", "bad"]);
  });

  it("AC1: what the detector answers or rejects late is swallowed", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      const mask = observabilityMaskOf(
        setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
        undefined,
        clock,
      );
      const walked = mask.value({ text: "x" });
      await clock.advance(seconds(5));
      await walked;

      detector.fail(new Error("late failure"));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", listener);
    }

    expect(unhandled).toEqual([]);
  });

  it("AC1: traceData keeps JSON text valid JSON and a plain text a text", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );
    const json = mask.traceData(JSON.stringify({ input: "alice", count: 1, steps: ["a"] }));
    await clock.advance(seconds(5));

    expect(JSON.parse((await json) as string)).toEqual({
      input: MASK_FAILED,
      count: 1,
      steps: [MASK_FAILED],
    });

    const plain = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );
    const text = plain.traceData("not json");
    await clock.advance(seconds(5));
    expect(await text).toBe(MASK_FAILED);
  });

  it("AC1: each walk arms its own deadline — a later value is masked afresh", async () => {
    const clock = new VirtualClock();
    let isStuck = true;
    const mask = observabilityMaskOf(
      setOf(
        clock,
        policyOf("flaky-pii-policy", (text) =>
          isStuck ? new Promise(() => undefined) : [{ start: 0, end: text.length }],
        ),
      ),
      undefined,
      clock,
    );
    const first = mask.value("one");
    await clock.advance(seconds(5));
    expect(await first).toBe(MASK_FAILED);

    isStuck = false;
    expect(await mask.value("two")).toBe("<flaky>");
  });

  it("AC1: a message of an event keeps its shape, its text MASK_FAILED", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );
    const walked = mask.value({ messages: [new HumanMessage("alice@example.com")] });
    await clock.advance(seconds(5));

    const shown = (await walked) as { messages: HumanMessage[] };
    expect(shown.messages[0]).toBeInstanceOf(HumanMessage);
    expect(shown.messages[0]?.content).toBe(MASK_FAILED);
  });
});

describe("#1685 AC2: the model boundary fails closed", () => {
  it("AC2: a stuck detector refuses the model call with a PII error after its timeout", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const set = setOf(clock, policyOf("stuck-pii-policy", detector.findMatches, seconds(3)));
    const asked = maskForModel(set, [new HumanMessage("alice@example.com")], {});
    const outcome = asked.then(
      (request) => ({ request }),
      (error: unknown) => ({ error }),
    );

    await clock.advance(seconds(2));
    expect(await settled(outcome)).toBe("pending");
    await clock.advance(seconds(1));
    const result = await outcome;

    expect("request" in result).toBe(false);
    const err = (result as { error: PiiError.DetectionFailed }).error;
    expect(err).toMatchObject({
      kind: "detection-failed",
      message: "stuck-pii-policy: the PII policy did not answer in time",
      usage: [],
    });
    expect(JSON.stringify(err.message)).not.toContain(MASK_FAILED);
  });

  it("AC2: the default bound is five seconds, and a router's text is refused the same way", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const set = setOf(clock, policyOf("stuck-pii-policy", detector.findMatches));
    const asked = maskedModelText(set, "alice@example.com", {}).then(
      () => "masked",
      (error: unknown) => error,
    );

    await clock.advance(seconds(4));
    expect(await settled(asked)).toBe("pending");
    await clock.advance(seconds(1));

    expect(await asked).toMatchObject({ kind: "detection-failed" });
  });

  it("AC2: a detector that answers in time is masked as before, and its timer is released", async () => {
    const clock = new VirtualClock();
    const set = setOf(
      clock,
      policyOf("quick-pii-policy", (text) => [{ start: 0, end: text.length }]),
    );

    const request = await maskForModel(set, [new HumanMessage("alice")], {});

    expect(request.messages[0]?.content).toBe("<quick>");
    await clock.advance(seconds(10));
  });

  it("AC2: a detector that throws refuses the call with a PII error that names its policy, not its own text", async () => {
    const clock = new VirtualClock();
    const set = setOf(
      clock,
      policyOf("broken-pii-policy", () => Promise.reject(new Error("boom"))),
    );

    const refused = expect(maskForModel(set, [new HumanMessage("alice")], {})).rejects;
    await refused.toMatchObject({
      kind: "detection-failed",
      message: "broken-pii-policy: the PII policy failed",
      usage: [],
    });
  });

  it("AC2: late answers and rejections of the detector after the refusal are swallowed", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      const set = setOf(clock, policyOf("stuck-pii-policy", detector.findMatches, ms(100)));
      const asked = maskedModelText(set, "alice", {}).catch(() => "refused");
      await clock.advance(ms(100));
      expect(await asked).toBe("refused");
      detector.fail(new Error("late"));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", listener);
    }

    expect(unhandled).toEqual([]);
  });

  it("AC2: a refusal text that hangs refuses the call too", async () => {
    const clock = new VirtualClock();
    const meta: PiiPolicyMeta = {
      name: "block-pii-policy",
      rules: [PiiKind.Email.block()],
      deps: [],
    };
    const refusal = new Promise<string>(() => undefined);
    const policy = runtimePolicyOf({ meta, instance: { refusal: () => refusal }, key: "k", clock });

    const asked = policy
      .refusalOf(PiiKind.Email, PiiAction.block())
      .catch((error: unknown) => error);
    await clock.advance(seconds(5));

    expect(await asked).toMatchObject({ kind: "detection-failed" });
  });
});

describe("#1685 AC1: a log entry fails by the mask's own signal, never by its text", () => {
  it("AC1: a payload whose text is exactly the placeholder is logged as it is, apart from the masking", async () => {
    const clock = new VirtualClock();
    const mask = observabilityMaskOf(
      setOf(
        clock,
        policyOf("quick-pii-policy", () => []),
      ),
      undefined,
      clock,
    );

    const logged = await maskedLater(
      mask,
      undefined,
      payloadOf(MASK_FAILED, { note: MASK_FAILED, other: "fine" }),
    );

    expect(logged).toEqual({
      message: MASK_FAILED,
      attributes: { note: MASK_FAILED, other: "fine" },
    });
  });

  it("AC1: a detector that hangs fails the whole entry as `maskedError`", async () => {
    const clock = new VirtualClock();
    const detector = stuck();
    const mask = observabilityMaskOf(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      undefined,
      clock,
    );

    const logged = maskedLater(mask, undefined, payloadOf("text", { note: "x" }));
    await clock.advance(seconds(5));

    expect(await logged).toEqual({
      message: MASK_FAILED,
      attributes: { maskedError: MASK_FAILED },
    });
  });

  it("AC1: a detector that throws fails the whole entry as `maskedError`", async () => {
    const clock = new VirtualClock();
    const mask = observabilityMaskOf(
      setOf(
        clock,
        policyOf("broken-pii-policy", () => Promise.reject(new Error("boom"))),
      ),
      undefined,
      clock,
    );

    expect(await maskedLater(mask, undefined, payloadOf("text", { note: "x" }))).toEqual({
      message: MASK_FAILED,
      attributes: { maskedError: MASK_FAILED },
    });
  });
});

describe("#1685 AC2: the model boundary's timer", () => {
  it("AC2: the timer is released when the detector answers and when it throws", async () => {
    const answered = new WatchedClock();
    await maskForModel(
      setOf(
        answered,
        policyOf("quick-pii-policy", () => []),
      ),
      [new HumanMessage("alice")],
      {},
    );
    const failed = new WatchedClock();
    await maskForModel(
      setOf(
        failed,
        policyOf("broken-pii-policy", () => Promise.reject(new Error("boom"))),
      ),
      [new HumanMessage("alice")],
      {},
    ).catch(() => undefined);

    expect(answered.signals.map((signal) => signal?.aborted)).toEqual([true]);
    expect(failed.signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it("AC2: a policy without a timeout waits the default five seconds, not none and not forever", async () => {
    const clock = new WatchedClock();
    const detector = stuck();
    const asked = maskedModelText(
      setOf(clock, policyOf("stuck-pii-policy", detector.findMatches)),
      "alice",
      {},
    ).catch((error: unknown) => error);

    await clock.advance(ms(4999));
    expect(await settled(asked)).toBe("pending");
    await clock.advance(ms(1));
    expect(await asked).toMatchObject({ kind: "detection-failed" });
  });
});
