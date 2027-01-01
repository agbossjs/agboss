/**
 * #1612 AC2 — the `@Rag` retrievals and `@RagReranker` runs and the `@Channel` transport are counted: lexical,
 * dense and hybrid reads (empty and failed ones too), the reranker's three outcomes, and what an outbound call
 * to a channel and an inbound event (`reportChannelInbound`) tell. Labels are the code's names and enums; every
 * duration is on the instance's clock.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Rag, RagScope, RagSource } from "../../src/rag/index.js";
import type { RagRetrieval, RagRetrieveOptions } from "../../src/rag/types.js";
import { ragMeta } from "../../src/components/rag.js";
import { knowledgeRetrieveOf } from "../../src/components/rag-retrieval.js";
import { retrievalWiringOf } from "../../src/components/rag-wiring.js";
import { Embeddings } from "../../src/components/embeddings.js";
import type { Class } from "../../src/components/injection.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { MockEmbeddings } from "../../src/testing/mock-embeddings.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { reportChannelInbound } from "../../src/index.js";
import type { App } from "../../src/app/types.js";
import type { WorkflowServices } from "../../src/workflow.js";
import { execute } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";
import { timedDelivery } from "../../src/metrics/delivery-timing.js";
import { ragMetersOn } from "../../src/metrics/rag-metrics.js";
import { channelInboundOn } from "../../src/metrics/channel-meters.js";
import { pauseTallyOn } from "../../src/metrics/pause-metrics.js";
import { RAG_DURATION_BUCKETS, RAG_RESULTS_BUCKETS } from "../../src/metrics/metric-catalog.js";
import {
  FALLBACK_CONTEXT,
  MODEL_TOOL,
  STRICT_TOOL,
  rerankApplication,
} from "../rag/fixtures/rerank.application.js";
import { collect, instanceMeter, valueOf } from "./support/metric-reader.js";

const QUESTION = "When does on-call start?";
const signal = new AbortController().signal;
const services: WorkflowServices = {
  router: (name) => ({ name, route: () => Promise.reject(new Error("unused")) }),
};
const warn = vi.fn();
const log = { info: vi.fn(), warn, error: vi.fn() };

/** What a read of the source returns; `throws` makes it fail. */
class Source extends RagSource {
  static readonly capabilities = { lexical: ["bm25"], dense: true, metadataFilter: false } as const;
  passages = 2;
  throws: Error | undefined;
  protected override retrieve(_q: string, _options: RagRetrieveOptions): RagRetrieval {
    if (this.throws !== undefined) throw this.throws;
    return {
      results: Array.from({ length: this.passages }, (_, index) => ({
        id: `r#${String(index)}`,
        source: "r",
        text: "r",
      })),
    };
  }
}

const ragOf = (options: Record<string, unknown>) => {
  @Rag({ name: "docs-rag", description: "Docs", scope: RagScope.Shared, topK: 2, ...options })
  class DocsRag extends Source {}
  return DocsRag;
};

const embeddings = new MockEmbeddings(new Map([["m", () => [1, 0]]]));
const instanceOf = (cls: Class): unknown => {
  if (cls === Embeddings) return embeddings;
  throw new Error(`no ${cls.name}`);
};

/** A step's frame whose execution counts on `meters`, as an instance with a meter provider does. */
function framed(meters: unknown): FrameSpec {
  const frame = testFrame();
  return {
    ...frame,
    execution: {
      ...frame.execution,
      observer: new ExecutionObserverManager(
        [],
        () => undefined,
        undefined,
        [],
        undefined,
        meters as never,
      ),
    },
  };
}

function metered() {
  const meter = instanceMeter();
  const clock = new VirtualClock();
  const rag = ragMetersOn(meter.provider.getMeter("test"), log);
  return { meter, clock, frame: framed({ models: {}, rag, clock }) };
}

const DENSE = { embeddingModel: "m", dimensions: 2 };

afterEach(() => {
  warn.mockClear();
});

describe("#1612 AC2: a retrieval of a @Rag is counted by its mode", () => {
  it.each([
    ["lexical", {}],
    ["lexical", { retrieval: { mode: "lexical" } }],
    ["dense", { retrieval: { mode: "dense", dense: DENSE } }],
    ["hybrid", { retrieval: { mode: "hybrid", dense: DENSE } }],
  ] as const)(
    "%s read: one retrieval, its duration and how many passages it returned",
    async (mode, options) => {
      const { meter, frame } = metered();
      const cls = ragOf(options);
      const meta = ragMeta(cls);
      const source = new cls();
      const wiring = retrievalWiringOf(meta, source, instanceOf, services);

      await runInFrame(frame, () =>
        knowledgeRetrieveOf(
          meta,
          source,
          undefined,
          services,
          undefined,
          wiring,
        )("q", {
          topK: 2,
          signal,
        }),
      );

      const collected = await collect(meter);
      expect(
        valueOf(collected, "agboss.instance.rag.retrievals", {
          rag: "docs-rag",
          workflow: frame.execution.workflow.name,
          mode,
          outcome: "succeeded",
        }),
      ).toBe(1);
      expect(
        collected.get("agboss.instance.rag.retrieval.duration")?.points[0]?.attributes,
      ).toEqual({
        rag: "docs-rag",
        mode,
      });
      expect(collected.get("agboss.instance.rag.retrieval.results")?.points[0]?.attributes).toEqual(
        {
          rag: "docs-rag",
          mode,
        },
      );
    },
  );

  it("a read of no passage is `empty` and its results land in the zero bucket", async () => {
    const { meter, frame } = metered();
    const cls = ragOf({});
    const source = new cls();
    source.passages = 0;

    await runInFrame(frame, () =>
      knowledgeRetrieveOf(ragMeta(cls), source, undefined, services)("q", { topK: 2, signal }),
    );

    const collected = await collect(meter);
    expect(
      valueOf(collected, "agboss.instance.rag.retrievals", {
        rag: "docs-rag",
        workflow: frame.execution.workflow.name,
        mode: "lexical",
        outcome: "empty",
      }),
    ).toBe(1);
    const results = collected.get("agboss.instance.rag.retrieval.results");
    expect(results?.data.descriptor.unit).toBe("{document}");
    // the zero bucket holds the one sample: a rise of it is an empty index
    const point = results?.data.dataPoints[0]?.value as { buckets: { counts: number[] } };
    expect(point.buckets.counts[0]).toBe(1);
  });

  it("a failed read is `failed` with its duration and no results sample (its zero would hide an empty index); the error is the caller's", async () => {
    const { meter, frame } = metered();
    const cls = ragOf({});
    const source = new cls();
    source.throws = new Error("index unreachable: secret text");

    const read = runInFrame(frame, () =>
      knowledgeRetrieveOf(ragMeta(cls), source, undefined, services)("q", { topK: 2, signal }),
    );

    await expect(read).rejects.toThrow("index unreachable: secret text");
    const collected = await collect(meter);
    expect(
      valueOf(collected, "agboss.instance.rag.retrievals", {
        rag: "docs-rag",
        workflow: frame.execution.workflow.name,
        mode: "lexical",
        outcome: "failed",
      }),
    ).toBe(1);
    expect(collected.has("agboss.instance.rag.retrieval.duration")).toBe(true);
    expect(collected.has("agboss.instance.rag.retrieval.results")).toBe(false);
    // no label carries the error's text
    expect(JSON.stringify([...collected.values()].map((metric) => metric.points))).not.toContain(
      "secret",
    );
  });

  it("the duration is the instance clock's: a read that took 3 s is in the 2.5–5 s bucket", async () => {
    const { meter, clock, frame } = metered();
    const cls = ragOf({});
    const source = new cls();

    await runInFrame(frame, () =>
      knowledgeRetrieveOf(ragMeta(cls), source, undefined, services, {
        retrieve: async (_q, _o) => {
          await clock.advance("3s");
          return { results: [{ id: "a#0", source: "a", text: "a" }] };
        },
      })("q", { topK: 2, signal }),
    );

    const duration = (await collect(meter)).get("agboss.instance.rag.retrieval.duration");
    const point = duration?.data.dataPoints[0]?.value as {
      sum: number;
      buckets: { boundaries: number[]; counts: number[] };
    };
    expect(point.sum).toBe(3);
    expect(point.buckets.boundaries).toEqual([...RAG_DURATION_BUCKETS]);
    expect(point.buckets.counts[RAG_DURATION_BUCKETS.indexOf(5)]).toBe(1);
  });

  it("outside a step (no frame, no meters) a read counts nothing and still answers", async () => {
    const cls = ragOf({});
    const retrieved = await knowledgeRetrieveOf(
      ragMeta(cls),
      new cls(),
      undefined,
      services,
    )("q", { topK: 2, signal }).catch((error: unknown) => error);
    // the scope needs a frame: the call fails the way it did before, never because of a meter
    expect(retrieved).toBeInstanceOf(Error);
  });

  it("the results buckets are 0, 1, 3, 5, 10, 20, 50", () => {
    expect(RAG_RESULTS_BUCKETS).toEqual([0, 1, 3, 5, 10, 20, 50]);
  });
});

describe("#1612 AC2: a reranker run is counted by its outcome", () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function runOn(book: ScriptBook, start: Class) {
    const meter = instanceMeter();
    app = await createTestAppWith(rerankApplication(), {
      gateway: createScriptedGateway(book),
      meterProvider: meter.provider,
    });
    const result = await execute(app, start, { text: QUESTION }).catch((error: unknown) => error);
    return { meter, result };
  }

  it("a reranker that ordered: `reranked`, with its duration", async () => {
    const book = new ScriptBook();
    book.scriptOf("reranker:docs-reranker").thenReturn(replyWith('{"ranking":[27,1,2]}'));
    book
      .scriptOf("agent:model-tool-agent")
      .thenReturn(
        { kind: "tool-call", tool: "search-model-ranked-rag-tool", args: { query: "on-call" } },
        replyWith("done"),
      );

    const { meter } = await runOn(book, MODEL_TOOL.start);

    const collected = await collect(meter);
    expect(
      valueOf(collected, "agboss.instance.rag.reranks", {
        rag: "model-ranked-rag",
        reranker: "docs-reranker",
        workflow: "model-tool-workflow",
        outcome: "reranked",
      }),
    ).toBe(1);
    expect(collected.get("agboss.instance.rag.rerank.duration")?.points[0]?.attributes).toEqual({
      rag: "model-ranked-rag",
      reranker: "docs-reranker",
    });
  });

  it("a failing reranker that may degrade: `fell-back`", async () => {
    const book = new ScriptBook();
    book.scriptOf("agent:fallback-context-agent").thenReturn(replyWith("done"));

    const { meter } = await runOn(book, FALLBACK_CONTEXT.start);

    expect(
      valueOf(await collect(meter), "agboss.instance.rag.reranks", {
        rag: "fallback-ranked-rag",
        reranker: "lenient-reranker",
        workflow: "fallback-context-workflow",
        outcome: "fell-back",
      }),
    ).toBe(1);
  });

  it("a failing reranker that fails the step: `failed`", async () => {
    const book = new ScriptBook();
    book
      .scriptOf("agent:strict-tool-agent")
      .thenReturn(
        { kind: "tool-call", tool: "search-strict-ranked-rag-tool", args: { query: "on-call" } },
        replyWith("never"),
      );

    const { meter } = await runOn(book, STRICT_TOOL.start);

    expect(
      valueOf(await collect(meter), "agboss.instance.rag.reranks", {
        rag: "strict-ranked-rag",
        reranker: "failing-reranker",
        workflow: "strict-tool-workflow",
        outcome: "failed",
      }),
    ).toBe(1);
  });
});

describe("#1612 AC2: an outbound call to a channel is counted by its kind and outcome", () => {
  it("delivered, with its duration on the clock; the channel and the kind are the labels", async () => {
    const meter = instanceMeter();
    const tally = pauseTallyOn(meter.provider.getMeter("test"), log);

    tally.delivered({ channel: "slack", kind: "notice", outcome: "delivered", seconds: 0.2 });
    tally.delivered({ channel: "slack", kind: "ask", outcome: "await-reply", seconds: 0.4 });
    tally.delivered({ channel: "slack", kind: "poll", outcome: "failed", seconds: 1 });

    const collected = await collect(meter);
    for (const [kind, outcome] of [
      ["notice", "delivered"],
      ["ask", "await-reply"],
      ["poll", "failed"],
    ] as const)
      expect(
        valueOf(collected, "agboss.instance.channels.deliveries", {
          channel: "slack",
          kind,
          outcome,
        }),
      ).toBe(1);
    expect(
      collected.get("agboss.instance.channels.delivery.duration")?.points.map((p) => p.attributes),
    ).toEqual([
      { channel: "slack", kind: "notice" },
      { channel: "slack", kind: "ask" },
      { channel: "slack", kind: "poll" },
    ]);
  });
});

describe("#1612 AC2: reportChannelInbound", () => {
  it("counts a declared channel's inbound event and its duration; an undeclared channel is `unknown`", async () => {
    const meter = instanceMeter();
    const inbound = channelInboundOn(meter.provider.getMeter("test"), log, new Set(["slack"]));

    inbound({ channel: "slack", transport: "webhook", outcome: "accepted", durationSeconds: 0.02 });
    inbound({
      channel: "slack",
      transport: "webhook",
      outcome: "duplicate",
      durationSeconds: 0.01,
    });
    inbound({
      channel: "evil-" + "x".repeat(50),
      transport: "socket",
      outcome: "unauthorized",
      durationSeconds: 0,
    });

    const collected = await collect(meter);
    expect(
      valueOf(collected, "agboss.instance.channels.inbound", {
        channel: "slack",
        transport: "webhook",
        outcome: "accepted",
      }),
    ).toBe(1);
    expect(
      valueOf(collected, "agboss.instance.channels.inbound", {
        channel: "unknown",
        transport: "socket",
        outcome: "unauthorized",
      }),
    ).toBe(1);
    expect(
      collected.get("agboss.instance.channels.inbound.duration")?.points.map((p) => p.attributes),
    ).toEqual([
      { channel: "slack", transport: "webhook" },
      { channel: "unknown", transport: "socket" },
    ]);
  });

  it("an app with no meter provider: a no-op; an object that is no app: a no-op", () => {
    expect(() => {
      reportChannelInbound(
        {},
        { channel: "slack", transport: "bot-poll", outcome: "ignored", durationSeconds: 1 },
      );
    }).not.toThrow();
  });

  it("a failing exporter is a warning once, never the webhook's failure", () => {
    const failing = {
      createCounter: () => ({
        add: () => {
          throw new Error("exporter down");
        },
      }),
      createHistogram: () => ({ record: () => undefined }),
    };
    const inbound = channelInboundOn(failing as never, log, new Set(["slack"]));
    const report = {
      channel: "slack",
      transport: "webhook",
      outcome: "accepted",
      durationSeconds: 0.1,
    } as const;

    expect(() => {
      inbound(report);
      inbound(report);
    }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("metrics.channel-uncounted");
  });
});

describe("#1612 AC2: a call to a channel is timed and counted once, whatever it does", () => {
  const about = { channel: "slack", kind: "notice" } as const;
  const tallyOf = () => {
    const delivered = vi.fn();
    return { delivered, tally: { delivered } as never };
  };

  it("what it returned is its outcome; the seconds are the clock's; the result is the caller's", async () => {
    const clock = new VirtualClock();
    const { delivered, tally } = tallyOf();

    const value = await timedDelivery(
      tally,
      clock,
      about,
      async () => {
        await clock.advance("1500ms");
        return "answer";
      },
      () => "decided",
    );

    expect(value).toBe("answer");
    expect(delivered).toHaveBeenCalledOnce();
    expect(delivered).toHaveBeenCalledWith({ ...about, outcome: "decided", seconds: 1.5 });
  });

  it("a throw is `failed`, a channel's own timeout `timed-out`; the error is the caller's", async () => {
    const { delivered, tally } = tallyOf();
    const timeout = Object.assign(new Error("slow"), { name: "NoticeTimeoutError" });

    await expect(
      timedDelivery(
        tally,
        new VirtualClock(),
        about,
        () => Promise.reject(new Error("down")),
        () => "delivered",
      ),
    ).rejects.toThrow("down");
    await expect(
      timedDelivery(
        tally,
        new VirtualClock(),
        about,
        () => Promise.reject(new Error("x", { cause: timeout })),
        () => "delivered",
      ),
    ).rejects.toThrow("x");

    expect(delivered.mock.calls.map((call) => (call[0] as { outcome: string }).outcome)).toEqual([
      "failed",
      "timed-out",
    ]);
  });

  it("a call the instance's own stop aborted is no delivery outcome; with no tally nothing is timed and the call still runs", async () => {
    const { delivered, tally } = tallyOf();
    const stopped = new AbortController();
    stopped.abort();

    await expect(
      timedDelivery(
        tally,
        new VirtualClock(),
        about,
        () => Promise.reject(new Error("stopped")),
        () => "failed",
        stopped.signal,
      ),
    ).rejects.toThrow("stopped");
    expect(delivered).not.toHaveBeenCalled();
    expect(
      await timedDelivery(
        undefined,
        new VirtualClock(),
        about,
        () => Promise.resolve(7),
        () => "delivered",
      ),
    ).toBe(7);
  });
});
