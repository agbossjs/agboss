/**
 * #1612 AC1 — the wiring under the provider metrics, one unit at a time: how a failed call is read into its outcome,
 * what a call is for (the caller's name, a scope, the step it runs in), a chat model's `_generate` and
 * `_streamResponseChunks` counted once (and left alone when nothing meters), and the exact labels, instruments and
 * warnings of the model meters.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AIMessage, AIMessageChunk } from "../../src/langchain-adapter/messages.js";
import { BaseChatModel, ChatGenerationChunk } from "../../src/langchain-adapter/models.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { listenToUsage, tellUsage } from "../../src/finops/usage-listener.js";
import { CostSource, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { guardedOf } from "../../src/metrics/guarded-metric.js";
import { METRICS } from "../../src/metrics/metric-catalog.js";
import { modelGaugesOf } from "../../src/metrics/model-gauges.js";
import {
  countUsageOfCurrentStep,
  histogramOf,
  modelMetersOn,
} from "../../src/metrics/model-metrics.js";
import { ModelCallError } from "../../src/models/circuit-breaker.js";
import { RETRIED } from "../../src/finops/fallback-mark.js";
import { tellRetried } from "../../src/models/transport/billed-answer.js";
import { withPartialSpend } from "../../src/models/transport/stream-partial.js";
import { outcomeOfFailure } from "../../src/models/calls/call-outcome.js";
import { countedCall, measuredCall, type CallAbout } from "../../src/models/calls/metered-call.js";
import { meteredChat } from "../../src/models/calls/metered-chat.js";
import {
  currentOperation,
  operationOfCaller,
  withOperation,
} from "../../src/models/calls/operation-scope.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { collect, instanceMeter } from "./support/metric-reader.js";

const warn = vi.fn();
const log = { info: vi.fn(), warn, error: vi.fn() };
afterEach(() => {
  warn.mockClear();
  listenToUsage(undefined);
});

/** A step whose execution has an observer that holds no meters (an instance with no `meterProvider`). */
const NO_METERS = Symbol("no meters");

/** A step's frame of kind `kind`, whose execution counts on `meters` when given. */
function frameOf(kind: ComponentKind, meters?: unknown): FrameSpec {
  const frame = testFrame();
  return {
    ...frame,
    step: { ...frame.step, component: { ...frame.step.component, kind } },
    execution: {
      ...frame.execution,
      observer:
        meters === undefined
          ? undefined
          : new ExecutionObserverManager(
              [],
              () => undefined,
              undefined,
              [],
              undefined,
              (meters === NO_METERS ? undefined : meters) as never,
            ),
    },
  };
}

/** Meters that keep what they are told, in order. */
function recordingMeters(clock = new VirtualClock()) {
  const calls: {
    provider: string;
    model: string;
    operation: string;
    outcome: string;
    seconds: number;
    ttftSeconds: number | undefined;
  }[] = [];
  const models = { call: (report: (typeof calls)[number]) => calls.push(report) };
  return { calls, clock, meters: { models, rag: {}, clock } as never };
}

describe("#1612 AC1: how a failed call is read into its outcome", () => {
  it("an open breaker is `circuit-open`, wherever it is in the chain of causes", () => {
    const open = new ModelCallError({ code: "model.circuit-open", provider: "p", message: "open" });

    expect(outcomeOfFailure(open, undefined)).toBe("circuit-open");
    expect(outcomeOfFailure(new Error("wrapped", { cause: open }), undefined)).toBe("circuit-open");
  });

  it("a call the framework failed itself for another reason is a plain failure", () => {
    const refused = new ModelCallError({
      code: "model.unsupported-input",
      provider: "p",
      message: "no audio",
    });

    expect(outcomeOfFailure(refused, undefined)).toBe("failed");
  });

  it("an AbortError is `cancelled` even when the caller's own signal did not abort", () => {
    const aborted = new DOMException("stop", "AbortError");

    expect(outcomeOfFailure(aborted, undefined)).toBe("cancelled");
    expect(outcomeOfFailure(aborted, new AbortController().signal)).toBe("cancelled");
  });

  it("a timeout name is `timed-out`, and a name that is neither is `failed`", () => {
    expect(
      outcomeOfFailure(Object.assign(new Error("t"), { name: "TimeoutError" }), undefined),
    ).toBe("timed-out");
    expect(outcomeOfFailure(Object.assign(new Error("t"), { name: "Other" }), undefined)).toBe(
      "failed",
    );
  });
});

describe("#1612 AC1: what a model call is for", () => {
  it.each([
    ["router:triage", "router"],
    ["judge:quality", "judge"],
    ["arbiter:pick", "arbiter"],
    ["memory:thread", "compaction"],
    ["guardrail:injection", "guardrail"],
    ["reranker:docs", "reranker"],
    ["channel-interpreter:slack", "channel-interpreter"],
    ["pii:policy", "pii-policy"],
    ["embeddings:docs", "embeddings"],
    ["file-transcriber:audio", "file-transcriber"],
    ["files:transcriber", "file-transcriber"],
    ["file-redactor:scan", "file-redactor"],
    ["files:redactor", "file-redactor"],
  ] as const)("the caller `%s` is the operation `%s`", (caller, operation) => {
    expect(operationOfCaller(caller)).toBe(operation);
  });

  it("an agent's own name, or a prefix that is not at the start, is no operation", () => {
    expect(operationOfCaller("support-agent")).toBeUndefined();
    expect(operationOfCaller("my-judge:quality")).toBeUndefined();
    expect(operationOfCaller("")).toBeUndefined();
  });

  it("a scope says it for the calls its run makes, and gives back the run's result", async () => {
    const seen: string[] = [];

    const value = await withOperation("judge", async () => {
      await Promise.resolve();
      seen.push(currentOperation());
      return 7;
    });
    seen.push(currentOperation());

    expect(value).toBe(7);
    expect(seen).toEqual(["judge", "agent"]);
  });

  it("no operation says nothing: the run goes on, the step's kind decides", async () => {
    expect(withOperation(undefined, () => currentOperation())).toBe("agent");
    expect(
      await runInFrame(frameOf(ComponentKind.Router), async () =>
        withOperation(undefined, currentOperation),
      ),
    ).toBe("router");
  });

  it("a scope with no operation inside one that has it leaves the outer one in force", () => {
    expect(withOperation("judge", () => withOperation(undefined, currentOperation))).toBe("judge");
  });

  it.each([
    [ComponentKind.Router, "router"],
    [ComponentKind.Arbiter, "arbiter"],
    [ComponentKind.Judge, "judge"],
    [ComponentKind.Guardrail, "guardrail"],
    [ComponentKind.ChannelInterpreter, "channel-interpreter"],
    [ComponentKind.RagReranker, "reranker"],
    [ComponentKind.Agent, "agent"],
    [ComponentKind.Tool, "agent"],
  ] as const)("a call made in a `%s` step is `%s`", async (kind, operation) => {
    expect(await runInFrame(frameOf(kind), async () => currentOperation())).toBe(operation);
  });

  it("the scope's operation wins over the step's; outside any step a call is an agent's", async () => {
    expect(
      await runInFrame(frameOf(ComponentKind.Router), async () =>
        withOperation("embeddings", currentOperation),
      ),
    ).toBe("embeddings");
    expect(currentOperation()).toBe("agent");
  });
});

describe("#1612 AC1: a call measured on its own", () => {
  const about: CallAbout = { provider: "p", model: "m", operation: "agent" };

  it("a failure is counted by its outcome and is the caller's own error, thrown again", async () => {
    const { calls, clock, meters } = recordingMeters();
    const error = new Error("boom");

    const failing = measuredCall(meters, about, async () => {
      await clock.advance("2s");
      throw error;
    });

    await expect(failing).rejects.toBe(error);
    expect(calls).toEqual([
      {
        provider: "p",
        model: "m",
        operation: "agent",
        outcome: "failed",
        seconds: 2,
        ttftSeconds: undefined,
      },
    ]);
  });

  it("a failure after the caller's abort is `cancelled`; a success is `succeeded`, with its value", async () => {
    const { calls, meters } = recordingMeters();
    const controller = new AbortController();
    controller.abort();

    await expect(
      measuredCall(meters, about, () => Promise.reject(new Error("x")), controller.signal),
    ).rejects.toThrow("x");
    const value = await measuredCall(meters, about, () => Promise.resolve("ok"));

    expect(value).toBe("ok");
    expect(calls.map((call) => call.outcome)).toEqual(["cancelled", "succeeded"]);
  });

  it("a call with no operation said takes the one of the step it runs in", async () => {
    const { calls, meters } = recordingMeters();

    await runInFrame(frameOf(ComponentKind.Judge), async () => {
      countedCall(meters, { provider: "p", model: "m" }).succeeded();
    });

    expect(calls.map((call) => call.operation)).toEqual(["judge"]);
  });

  it("a clock that went backwards is a zero duration, never a negative one", () => {
    const { calls, clock, meters } = recordingMeters();
    const times = [10_000, 4_000, 2_000];
    vi.spyOn(clock, "monotonicNow").mockImplementation(() => times.shift() ?? 0);

    const call = countedCall(meters, about);
    call.firstContent();
    call.succeeded();

    expect(calls[0]).toMatchObject({ seconds: 0, ttftSeconds: 0 });
  });
});

/** A chunk of text, or — when `toolCall` — an empty one that starts a tool call. */
const chunkOf = (text: string, toolCall = false): ChatGenerationChunk =>
  new ChatGenerationChunk({
    text,
    message: new AIMessageChunk({
      content: text,
      ...(toolCall ? { tool_call_chunks: [{ name: "lookup", args: "", id: "c1", index: 0 }] } : {}),
    }),
  });

/** What a scripted chat model does: each step is a time to wait, then the chunk it yields. */
interface Script {
  readonly clock: VirtualClock;
  readonly steps: readonly (readonly [`${number}s`, ChatGenerationChunk])[];
  readonly failWith?: Error;
}

/** An empty chunk whose message carries no `tool_call_chunks` at all (a provider's own message type). */
function withoutToolCallChunks(): ChatGenerationChunk {
  const message = new AIMessageChunk({ content: "" });
  Reflect.deleteProperty(message, "tool_call_chunks");
  return new ChatGenerationChunk({ text: "", message });
}

/** Reads a stream to its end; the texts it gave. */
async function drain(stream: AsyncIterable<ChatGenerationChunk>): Promise<string[]> {
  const texts: string[] = [];
  for await (const chunk of stream) texts.push(chunk.text);
  return texts;
}

/** A chat model that streams `script` and whose `_generate` answers. */
class ScriptedChat extends BaseChatModel {
  generated = 0;
  constructor(readonly script: Script) {
    super({});
  }
  _llmType(): string {
    return "scripted";
  }
  _generate(..._args: unknown[]): Promise<{ generations: { text: string; message: AIMessage }[] }> {
    this.generated += 1;
    return this.script.failWith === undefined
      ? Promise.resolve({ generations: [{ text: "hi", message: new AIMessage("hi") }] })
      : Promise.reject(this.script.failWith);
  }
  override async *_streamResponseChunks(
    _messages?: unknown,
    _options?: unknown,
  ): AsyncGenerator<ChatGenerationChunk> {
    for (const [wait, chunk] of this.script.steps) {
      await this.script.clock.advance(wait);
      yield chunk;
    }
    if (this.script.failWith !== undefined) throw this.script.failWith;
  }
}

/** A chat model whose `_generate` streams inside, through its own (wrapped) `_streamResponseChunks`. */
class StreamingInsideChat extends ScriptedChat {
  override async _generate(
    ...args: Parameters<ScriptedChat["_generate"]>
  ): ReturnType<ScriptedChat["_generate"]> {
    await drain(this._streamResponseChunks([], {}));
    return super._generate(...args);
  }
}

const ABOUT: CallAbout = { provider: "p", model: "m", operation: "agent" };

describe("#1612 AC1: a chat model's calls are counted once, by the wrapper", () => {
  it("a generate is one call with its duration; the answer is the model's", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const chat = meteredChat(new ScriptedChat({ clock, steps: [] }), ABOUT, () => meters);

    const answer = await chat._generate([], {});

    expect(answer.generations[0]?.text).toBe("hi");
    expect(calls.map((call) => [call.outcome, call.ttftSeconds])).toEqual([
      ["succeeded", undefined],
    ]);
  });

  it("a failed generate is counted with its outcome and the error is the model's", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const error = Object.assign(new Error("slow down"), { status: 429 });
    const chat = meteredChat(
      new ScriptedChat({ clock, steps: [], failWith: error }),
      ABOUT,
      () => meters,
    );

    await expect(chat._generate([], {})).rejects.toBe(error);

    expect(calls.map((call) => call.outcome)).toEqual(["rate-limited"]);
  });

  it("the abort signal of the call's options makes a failure a cancel", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const controller = new AbortController();
    controller.abort();
    const chat = meteredChat(
      new ScriptedChat({ clock, steps: [], failWith: new Error("x") }),
      ABOUT,
      () => meters,
    );

    await expect(chat._generate([], { signal: controller.signal })).rejects.toThrow("x");

    expect(calls.map((call) => call.outcome)).toEqual(["cancelled"]);
  });

  it("with no meters (none yet, or no meter provider) the model's calls run uncounted, generate and stream", async () => {
    const clock = new VirtualClock();
    const chat = new ScriptedChat({ clock, steps: [["1s", chunkOf("a")]] });
    meteredChat(chat, ABOUT, () => undefined);

    const answer = await chat._generate([], {});
    const streamed: string[] = [];
    for await (const chunk of chat._streamResponseChunks([], {})) streamed.push(chunk.text);

    expect(answer.generations).toHaveLength(1);
    expect(streamed).toEqual(["a"]);
    expect(chat.generated).toBe(1);
  });

  it("a streamed call is timed to its first content: a token of text, or the start of a tool call", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const chat = meteredChat(
      new ScriptedChat({
        clock,
        steps: [
          ["1s", chunkOf("")],
          ["1s", withoutToolCallChunks()],
          ["1s", chunkOf("", true)],
          ["2s", chunkOf("late")],
        ],
      }),
      ABOUT,
      () => meters,
    );

    const streamed: string[] = [];
    for await (const chunk of chat._streamResponseChunks([], {})) streamed.push(chunk.text);

    expect(streamed).toEqual(["", "", "", "late"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ outcome: "succeeded", seconds: 5, ttftSeconds: 3 });
  });

  it("a streamed call whose first content is text: its ttft is that chunk's", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const chat = meteredChat(
      new ScriptedChat({
        clock,
        steps: [
          ["2s", chunkOf("a")],
          ["3s", chunkOf("b")],
        ],
      }),
      ABOUT,
      () => meters,
    );

    await drain(chat._streamResponseChunks([], {}));

    expect(calls[0]).toMatchObject({ seconds: 5, ttftSeconds: 2 });
  });

  it("a stream that fails is counted once, with its outcome, and its error is the model's", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const error = new ModelCallError({
      code: "model.circuit-open",
      provider: "p",
      message: "open",
    });
    const chat = meteredChat(
      new ScriptedChat({ clock, steps: [["1s", chunkOf("a")]], failWith: error }),
      ABOUT,
      () => meters,
    );

    const read = async (): Promise<void> => {
      await drain(chat._streamResponseChunks([], {}));
    };

    await expect(read()).rejects.toBe(error);
    expect(calls.map((call) => [call.outcome, call.seconds, call.ttftSeconds])).toEqual([
      ["circuit-open", 1, 1],
    ]);
  });

  it("a consumer that stops reading ends the call: one call, `cancelled`, with the time it had", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const chat = meteredChat(
      new ScriptedChat({
        clock,
        steps: [
          ["1s", chunkOf("a")],
          ["4s", chunkOf("b")],
        ],
      }),
      ABOUT,
      () => meters,
    );

    for await (const chunk of chat._streamResponseChunks([], {})) {
      expect(chunk.text).toBe("a");
      break;
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ outcome: "cancelled", seconds: 1, ttftSeconds: 1 });
  });

  it("a model whose generate streams inside is one call, counted by the outer method", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    const chat = meteredChat(
      new StreamingInsideChat({ clock, steps: [["2s", chunkOf("a")]] }),
      ABOUT,
      () => meters,
    );

    await chat._generate([], {});

    expect(calls.map((call) => [call.outcome, call.seconds, call.ttftSeconds])).toEqual([
      ["succeeded", 2, undefined],
    ]);
  });

  it("a generate that calls itself again (a delegating model) is still one call", async () => {
    const clock = new VirtualClock();
    const { calls, meters } = recordingMeters(clock);
    class Delegating extends ScriptedChat {
      private isInner = false;
      override async _generate(
        ...args: Parameters<ScriptedChat["_generate"]>
      ): ReturnType<ScriptedChat["_generate"]> {
        if (this.isInner) return super._generate(...args);
        this.isInner = true;
        return this._generate(...args);
      }
    }
    const chat = meteredChat(new Delegating({ clock, steps: [] }), ABOUT, () => meters);

    await chat._generate([], {});

    expect(calls.map((call) => call.outcome)).toEqual(["succeeded"]);
  });

  it("a model that cannot stream keeps the base class's method; one that cannot generate is left as it is", () => {
    const clock = new VirtualClock();
    const { meters } = recordingMeters(clock);
    class GenerateOnly extends BaseChatModel {
      constructor() {
        super({});
      }
      _llmType(): string {
        return "generate-only";
      }
      _generate(): Promise<never> {
        return Promise.reject(new Error("unused"));
      }
    }
    const chat = new GenerateOnly();
    const inherited = Reflect.get(BaseChatModel.prototype, "_streamResponseChunks");
    const bare = Object.create(BaseChatModel.prototype) as BaseChatModel;

    const metered = meteredChat(chat, ABOUT, () => meters);
    const untouched = meteredChat(bare, ABOUT, () => meters);

    expect(metered).toBe(chat);
    expect(Reflect.get(chat, "_streamResponseChunks")).toBe(inherited);
    expect(Reflect.get(chat, "_generate")).not.toBe(
      Reflect.get(GenerateOnly.prototype, "_generate"),
    );
    expect(untouched).toBe(bare);
    expect(Reflect.has(bare, "_generate")).toBe(false);
  });

  it("a model with a generate and no stream method at all is wrapped for its generate only", async () => {
    const { calls, meters } = recordingMeters();
    const plain = Object.assign(Object.create(null) as BaseChatModel, {
      _generate: () => Promise.resolve({ generations: [] }),
    });

    const metered = meteredChat(plain, ABOUT, () => meters);
    await metered._generate([], {});

    expect(calls).toHaveLength(1);
    expect(Reflect.has(plain, "_streamResponseChunks")).toBe(false);
  });

  it("marks retried spend on generate answers (and skips empty generations or no retries) and on first stream chunk", async () => {
    const clock = new VirtualClock();
    const { meters } = recordingMeters(clock);
    const spend = {
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };

    class RetryingChat extends ScriptedChat {
      override _generate(_messages?: unknown, _options?: unknown) {
        tellRetried(withPartialSpend(new Error("429"), spend));
        return Promise.resolve({ generations: [{ text: "hi", message: new AIMessage("hi") }] });
      }
      override async *_streamResponseChunks(_messages?: unknown, _options?: unknown) {
        tellRetried(withPartialSpend(new Error("429"), spend));
        yield chunkOf("first");
        yield chunkOf("second");
      }
    }

    const chat = meteredChat(new RetryingChat({ clock, steps: [] }), ABOUT, () => meters);
    const gen = await chat._generate([], {});
    expect(Reflect.get(gen.generations[0]?.message.response_metadata ?? {}, RETRIED)).toEqual([
      spend,
    ]);

    const chunks: ChatGenerationChunk[] = [];
    for await (const chunk of chat._streamResponseChunks([], {})) chunks.push(chunk);
    expect(Reflect.get(chunks[0]?.message.response_metadata ?? {}, RETRIED)).toEqual([spend]);
    expect(Reflect.get(chunks[1]?.message.response_metadata ?? {}, RETRIED)).toBeUndefined();

    class EmptyRetryingChat extends ScriptedChat {
      override _generate(_messages?: unknown, _options?: unknown) {
        tellRetried(withPartialSpend(new Error("429"), spend));
        return Promise.resolve({ generations: [] });
      }
    }
    const empty = meteredChat(new EmptyRetryingChat({ clock, steps: [] }), ABOUT, () => meters);
    await expect(empty._generate([], {})).resolves.toEqual({ generations: [] });

    const clean = meteredChat(new ScriptedChat({ clock, steps: [] }), ABOUT, () => meters);
    const cleanGen = await clean._generate([], {});
    expect(
      Reflect.get(cleanGen.generations[0]?.message.response_metadata ?? {}, RETRIED),
    ).toBeUndefined();
  });
});

/** A meter that keeps what its instruments are told and the options they are made with. */
function recordingMeter() {
  const added: { name: string; value: number; attributes: unknown }[] = [];
  const recorded: { name: string; value: number; attributes: unknown }[] = [];
  const options = new Map<string, unknown>();
  const meter = {
    createCounter: (name: string) => ({
      add: (value: number, attributes: unknown) => added.push({ name, value, attributes }),
    }),
    createHistogram: (name: string, given: unknown) => {
      options.set(name, given);
      return {
        record: (value: number, attributes: unknown) => recorded.push({ name, value, attributes }),
      };
    },
  };
  return { meter: meter as never, added, recorded, options };
}

describe("#1612 AC1: the labels and the instruments of the model meters", () => {
  const known = new Set(["m", "fallback-m"]);

  it("a call is a count by provider, model, operation, workflow and outcome, and a duration by the first three", () => {
    const { meter, added, recorded } = recordingMeter();
    const models = modelMetersOn(meter, log, known);

    models.call({
      provider: "p",
      model: "m",
      operation: "judge",
      outcome: "timed-out",
      seconds: 2.5,
      ttftSeconds: undefined,
    });

    expect(added).toEqual([
      {
        name: METRICS.modelCalls.name,
        value: 1,
        attributes: {
          provider: "p",
          model: "m",
          operation: "judge",
          workflow: "",
          outcome: "timed-out",
        },
      },
    ]);
    expect(recorded).toEqual([
      {
        name: METRICS.modelCallDuration.name,
        value: 2.5,
        attributes: { provider: "p", model: "m", operation: "judge" },
      },
    ]);
  });

  it("a first-content time is a ttft sample by provider and model; a model that is not declared is `other`", () => {
    const { meter, recorded } = recordingMeter();
    const models = modelMetersOn(meter, log, known);

    models.call({
      provider: "p",
      model: "made-up",
      operation: "agent",
      outcome: "succeeded",
      seconds: 3,
      ttftSeconds: 0,
    });

    expect(recorded.map((sample) => [sample.name, sample.value, sample.attributes])).toEqual([
      [METRICS.modelCallDuration.name, 3, { provider: "p", model: "other", operation: "agent" }],
      [METRICS.modelTtft.name, 0, { provider: "p", model: "other" }],
    ]);
  });

  it("the queue's wait, a throttle, a transition and a fallback carry their labels and nothing else", () => {
    const { meter, added, recorded } = recordingMeter();
    const models = modelMetersOn(meter, log, known);

    models.queueWait("p", 1.5);
    models.throttled("p");
    models.transition("p", "closed", "open");
    models.fallback({
      fromProvider: "p",
      toProvider: "q",
      fromModel: "m",
      toModel: "unknown-model",
      reason: "rate-limited",
    });

    expect(recorded).toEqual([
      { name: METRICS.modelQueueWait.name, value: 1.5, attributes: { provider: "p" } },
    ]);
    expect(added.map((point) => [point.name, point.value, point.attributes])).toEqual([
      [METRICS.modelRateLimitThrottles.name, 1, { provider: "p" }],
      [METRICS.modelCircuitTransitions.name, 1, { provider: "p", from: "closed", to: "open" }],
      [
        METRICS.modelFallbacks.name,
        1,
        {
          from_provider: "p",
          to_provider: "q",
          from_model: "m",
          to_model: "other",
          reason: "rate-limited",
        },
      ],
    ]);
  });

  it("a histogram with no buckets of its own has no advice; one with buckets has them, copied", () => {
    const { meter, options } = recordingMeter();
    const plain = {
      name: "x.plain",
      kind: METRICS.modelQueueWait.kind,
      unit: "s",
      description: "d",
      labels: [],
    };

    histogramOf(meter, plain);
    histogramOf(meter, METRICS.modelCallDuration);

    expect(options.get("x.plain")).toEqual({ unit: "s", description: "d" });
    expect(options.get(METRICS.modelCallDuration.name)).toEqual({
      unit: METRICS.modelCallDuration.unit,
      description: METRICS.modelCallDuration.description,
      advice: { explicitBucketBoundaries: [...(METRICS.modelCallDuration.buckets ?? [])] },
    });
  });

  it("a usage record is counted only in a step whose instance has meters", async () => {
    const told: UsageRecord[] = [];
    const meters = { models: { usage: (record: UsageRecord) => told.push(record) } };
    const record: UsageRecord = {
      provider: "p",
      model: "m",
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: usd(0.01),
      costSource: CostSource.Api,
      caller: "agent",
    };
    countUsageOfCurrentStep();

    expect(() => tellUsage(record)).not.toThrow();
    await runInFrame(frameOf(ComponentKind.Agent), async () => tellUsage(record));
    await runInFrame(frameOf(ComponentKind.Agent, NO_METERS), async () => tellUsage(record));
    expect(told).toEqual([]);
    await runInFrame(frameOf(ComponentKind.Agent, meters), async () => tellUsage(record));
    expect(told).toEqual([record]);
  });
});

describe("#1612 AC1: the gauges say what they are, and the warnings say why", () => {
  it("the queue gauge and the breaker's state gauge carry the catalog's unit and description", async () => {
    const meter = instanceMeter();
    const target = meter.provider.getMeter("t");
    const gauges = modelGaugesOf(target, {
      waiting: () => new Map([["p", 1]]),
      breakers: [{ provider: "p", state: () => Promise.resolve("closed" as const) }],
      log,
    });
    for (const gauge of gauges)
      target.addBatchObservableCallback(gauge.callback, gauge.observables);

    const collected = await collect(meter);
    for (const spec of [METRICS.modelQueueWaiting, METRICS.modelCircuitState]) {
      const descriptor = collected.get(spec.name)?.data.descriptor;
      expect(descriptor?.unit).toBe(spec.unit);
      expect(descriptor?.description).toBe(spec.description);
    }
  });

  it("an unreadable breaker is one warning with its code and the cause, then none until it reads again", async () => {
    const meter = instanceMeter();
    let reads = 0;
    const target = meter.provider.getMeter("t");
    const gauges = modelGaugesOf(target, {
      waiting: () => new Map(),
      breakers: [
        {
          provider: "p",
          state: () => {
            reads += 1;
            return Promise.reject(new Error("store down"));
          },
        },
      ],
      log,
    });
    for (const gauge of gauges)
      target.addBatchObservableCallback(gauge.callback, gauge.observables);

    await collect(meter);
    await collect(meter);

    expect(reads).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "metrics.circuit-breaker-unreadable",
      "a circuit breaker could not be read for the metrics: Error: store down",
    );
  });

  it("a recording that throws is one warning per domain, named by it, with the cause's text", () => {
    const guarded = guardedOf(log, "model");

    guarded(() => {
      throw new Error("exporter down");
    });
    guarded(() => {
      throw new Error("again");
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "metrics.model-uncounted",
      "a model metric was not recorded: Error: exporter down",
    );
  });

  it("a recording that does not throw says nothing", () => {
    const ran = vi.fn();

    guardedOf(log, "model")(ran);

    expect(ran).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});
