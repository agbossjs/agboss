/**
 * #1612 AC2 — the seams under the RAG and channel metrics, one unit at a time: where an inbound report goes, the
 * duration it records, how deep a delivery's error chain is read for a timeout, what a retrieval or a rerank does
 * where nothing meters, and the warning of a failing RAG recording.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInFrame } from "../../src/flow/context/frame.js";
import { channelInboundOn } from "../../src/metrics/channel-meters.js";
import {
  attachChannelInbound,
  reportChannelInbound,
  type ChannelInboundReport,
} from "../../src/metrics/channel-metrics.js";
import { timedDelivery } from "../../src/metrics/delivery-timing.js";
import { METRICS } from "../../src/metrics/metric-catalog.js";
import { ragMetersOn } from "../../src/metrics/rag-metrics.js";
import { meteredRerank, meteredRetrieval } from "../../src/rag/metered-retrieval.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { testFrame } from "../helpers/frame.js";

const warn = vi.fn();
const log = { info: vi.fn(), warn, error: vi.fn() };
afterEach(() => {
  warn.mockClear();
});

const REPORT: ChannelInboundReport = {
  channel: "slack",
  transport: "webhook",
  outcome: "accepted",
  durationSeconds: 0.02,
};

describe("#1612 AC2: where an inbound report goes", () => {
  it("the recording attached to an app is told of its reports, once each; another app's is not", () => {
    const mine = {};
    const other = {};
    const recordMine = vi.fn();
    const recordOther = vi.fn();
    attachChannelInbound(mine, recordMine);
    attachChannelInbound(other, recordOther);

    reportChannelInbound(mine, REPORT);

    expect(recordMine).toHaveBeenCalledExactlyOnceWith(REPORT);
    expect(recordOther).not.toHaveBeenCalled();
  });

  it("an app that was attached again reports to the latest recording only", () => {
    const app = {};
    const first = vi.fn();
    const second = vi.fn();
    attachChannelInbound(app, first);
    attachChannelInbound(app, second);

    reportChannelInbound(app, REPORT);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });
});

/** A meter that keeps what its instruments record. */
function recordingMeter() {
  const added: { name: string; value: number }[] = [];
  const recorded: { name: string; value: number; attributes: unknown }[] = [];
  const meter = {
    createCounter: (name: string) => ({
      add: (value: number) => added.push({ name, value }),
    }),
    createHistogram: (name: string) => ({
      record: (value: number, attributes: unknown) => recorded.push({ name, value, attributes }),
    }),
  };
  return { meter: meter as never, added, recorded };
}

describe("#1612 AC2: the duration of an inbound event", () => {
  it("is recorded as it was, by channel and transport; one that ran backwards is zero", () => {
    const { meter, recorded } = recordingMeter();
    const inbound = channelInboundOn(meter, log, new Set(["slack"]));

    inbound(REPORT);
    inbound({ ...REPORT, durationSeconds: -3 });

    expect(recorded).toEqual([
      {
        name: METRICS.channelInboundDuration.name,
        value: 0.02,
        attributes: { channel: "slack", transport: "webhook" },
      },
      {
        name: METRICS.channelInboundDuration.name,
        value: 0,
        attributes: { channel: "slack", transport: "webhook" },
      },
    ]);
  });
});

describe("#1612 AC2: how deep a delivery's error is read for a timeout", () => {
  const about = { channel: "slack", kind: "notice" } as const;
  const timeout = (): Error => Object.assign(new Error("slow"), { name: "NoticeTimeoutError" });

  /** An error whose chain of causes is `length` long; the timeout is the one at `at` (0 = the error itself). */
  function chainOf(length: number, at: number): Error {
    let error: Error | undefined;
    for (let index = length - 1; index >= 0; index--)
      error = index === at ? timeout() : new Error(`e${String(index)}`, { cause: error });
    return error ?? new Error("empty");
  }

  async function outcomeOfThrowing(error: Error): Promise<string> {
    const delivered = vi.fn();
    await expect(
      timedDelivery(
        { delivered } as never,
        new VirtualClock(),
        about,
        () => Promise.reject(error),
        () => "delivered",
      ),
    ).rejects.toBe(error);
    return (delivered.mock.calls[0]?.[0] as { outcome: string }).outcome;
  }

  it.each([0, 1, 4])("a timeout at depth %i of the chain is `timed-out`", async (at) => {
    expect(await outcomeOfThrowing(chainOf(8, at))).toBe("timed-out");
  });

  it.each([5, 6])("a timeout at depth %i is too deep to be read: `failed`", async (at) => {
    expect(await outcomeOfThrowing(chainOf(8, at))).toBe("failed");
  });

  it("a cause that is no error ends the chain", async () => {
    expect(await outcomeOfThrowing(new Error("x", { cause: "NoticeTimeoutError" }))).toBe("failed");
  });
});

describe("#1612 AC2: a failing RAG recording", () => {
  it("is one warning `metrics.rag-uncounted`, never the retrieval's failure", () => {
    const failing = {
      createCounter: () => ({
        add: () => {
          throw new Error("exporter down");
        },
      }),
      createHistogram: () => ({ record: () => undefined }),
    };
    const rag = ragMetersOn(failing as never, log);

    expect(() => {
      rag.retrieval({ rag: "docs", mode: "dense", results: 1, failed: false, seconds: 1 });
      rag.rerank({ rag: "docs", reranker: "r", outcome: "reranked", seconds: 1 });
    }).not.toThrow();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "metrics.rag-uncounted",
      "a rag metric was not recorded: Error: exporter down",
    );
  });
});

describe("#1612 AC2: where nothing meters, a retrieval and a rerank just run", () => {
  const about = { rag: "docs", mode: "dense" } as const;

  it("outside any step", async () => {
    const retrieval = { results: [1, 2] };

    expect(await meteredRetrieval(about, () => Promise.resolve(retrieval))).toBe(retrieval);
    expect(
      await meteredRerank(
        { rag: "docs", reranker: "r" },
        () => Promise.resolve("v"),
        () => "reranked",
      ),
    ).toBe("v");
  });

  it("in a step whose instance has no meter provider (no observer)", async () => {
    const retrieval = { results: [] };

    const [read, reranked] = await runInFrame(testFrame(), async () => [
      await meteredRetrieval(about, () => Promise.resolve(retrieval)),
      await meteredRerank(
        { rag: "docs", reranker: "r" },
        () => Promise.resolve(3),
        () => "reranked",
      ),
    ]);

    expect(read).toBe(retrieval);
    expect(reranked).toBe(3);
  });

  it("an error of the call is still the caller's", async () => {
    const error = new Error("down");

    await expect(
      runInFrame(testFrame(), () => meteredRetrieval(about, () => Promise.reject(error))),
    ).rejects.toBe(error);
  });
});
