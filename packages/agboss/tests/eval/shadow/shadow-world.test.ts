/**
 * #1477 — the frozen world of a shadow replay, piece by piece: the verdict's order, both sides as structure, each
 * boundary as it is put on an instance (in a replay's scope and outside every one), the MCP callers, the network block
 * (inside a scope, outside, inside a model call, nested), and what a replay's model calls are heard to spend.
 */
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import http, { request } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import http2 from "node:http2";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ShadowCassette, type ShadowCall } from "../../../src/eval/shadow/shadow-cassette.js";
import { ShadowTripwire } from "../../../src/eval/shadow/shadow-tripwire.js";
import { ShadowBoundaryError } from "../../../src/eval/shadow/shadow-boundary-error.js";
import { inShadowScope, currentShadowScope } from "../../../src/eval/shadow/shadow-scope.js";
import { freezeBoundaries, frozenMcpConnect } from "../../../src/eval/shadow/shadow-boundaries.js";
import { withShadowNetworkBlock } from "../../../src/eval/shadow/shadow-network.js";
import { classifyShadow } from "../../../src/eval/shadow/shadow-classify.js";
import {
  endedSideOf,
  failedSideOf,
  failureCodeOf,
  keptSideOf,
} from "../../../src/eval/shadow/shadow-sides.js";
import { ShadowSpend } from "../../../src/eval/shadow/shadow-spend.js";
import {
  ShadowBoundary,
  ShadowDivergenceKind,
  ShadowEnd,
  type ShadowSide,
} from "../../../src/eval/shadow/shadow-kinds.js";
import { isInsideModelCall, runModelCall } from "../../../src/models/calls/attempt-runner.js";
import { ExecutionStatus, type ExecutionOutput } from "../../../src/app/types.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { routeSignatureOf } from "../../../src/stores/index.js";
import { ChannelOutcomeKind } from "../../../src/channels/channel-outcome.js";
import { isToolRefusal } from "../../../src/tools/index.js";
import type { ModelEndEvent } from "../../../src/core/observability.js";
import type { McpConnect } from "../../../src/app/app-deps.js";
import type { ErrorRecord } from "../../../src/core/error-record.js";
import { CostReport } from "../../../src/finops/usage.js";
import { bareRecordOf, ComponentKind } from "../../../src/flow/runtime/records.js";
import { seconds, minutes } from "../../../src/units/index.js";
import { historyRecordOf } from "../fixtures/history-records.js";
import { asFixture } from "../../helpers/as-fixture.js";
import {
  ShadowAuditAction,
  ShadowHandbookRag,
  ShadowLookupTool,
} from "./fixtures/shadow.application.js";
import { DeskPayoutApprovalChannel, replyDesk } from "../../flow/fixtures/replies.fixture.js";
import { JobBoardServer } from "../../tool-interceptors/components.fixture.js";
import { PeerBillingAgent } from "../../config/fixtures/peers-app/peers.application.js";
import { RagScope } from "../../../src/rag/index.js";
import { inSearch, type RagSearchIdentity } from "../../../src/rag/search-identity.js";
import type { KnowledgeRetrieval } from "../../../src/rag/types.js";
import { countingHttp, type Counted } from "./world.js";

const side = (end: ShadowEnd, extra: Partial<ShadowSide> = {}): ShadowSide => ({
  end,
  finish: "f",
  routeSignature: "r",
  usd: 0,
  tokens: 0,
  ...extra,
});
const finished = side(ShadowEnd.Finished);

describe("the verdict", () => {
  it("is diverged-boundary first, whatever else the replay did", () => {
    const miss = { boundary: ShadowBoundary.Tool, name: "t" };
    expect(
      classifyShadow(finished, side(ShadowEnd.Failed), { miss, restingAt: "p", untaken: "q" }),
    ).toEqual({
      kind: ShadowDivergenceKind.DivergedBoundary,
    });
  });

  it("is new-pause for a pause production was not resting at; a resting one compares its route", () => {
    const paused = side(ShadowEnd.Paused);
    expect(classifyShadow(finished, paused, { restingAt: "approval" })).toEqual({
      kind: ShadowDivergenceKind.NewPause,
      pauseTarget: "approval",
    });
    expect(classifyShadow(paused, paused, { restingAt: "approval" })).toEqual({
      kind: ShadowDivergenceKind.Matched,
    });
    expect(
      classifyShadow(paused, side(ShadowEnd.Paused, { routeSignature: "x" }), {
        restingAt: "approval",
      }),
    ).toEqual({
      kind: ShadowDivergenceKind.RouteChanged,
    });
  });

  it("is new-error for a failure, a stop or a cancel, unless production failed with the same code", () => {
    const failed = (code: string) => side(ShadowEnd.Failed, { errorCode: code });
    expect(classifyShadow(finished, failed("a"), {}).kind).toBe(ShadowDivergenceKind.NewError);
    expect(classifyShadow(failed("a"), failed("a"), {}).kind).toBe(ShadowDivergenceKind.Matched);
    expect(classifyShadow(failed("a"), failed("b"), {}).kind).toBe(ShadowDivergenceKind.NewError);
    expect(classifyShadow(failed("a"), side(ShadowEnd.Stopped, { errorCode: "a" }), {}).kind).toBe(
      ShadowDivergenceKind.Matched,
    );
    expect(classifyShadow(finished, side(ShadowEnd.Stopped), {}).kind).toBe(
      ShadowDivergenceKind.NewError,
    );
    expect(classifyShadow(finished, side(ShadowEnd.Cancelled), {}).kind).toBe(
      ShadowDivergenceKind.NewError,
    );
  });

  it("is resolved-error, then missing-pause, then the route, then matched", () => {
    expect(classifyShadow(side(ShadowEnd.Failed), finished, { untaken: "q" }).kind).toBe(
      ShadowDivergenceKind.ResolvedError,
    );
    expect(classifyShadow(finished, finished, { untaken: "q" })).toEqual({
      kind: ShadowDivergenceKind.MissingPause,
      pauseTarget: "q",
    });
    expect(classifyShadow(finished, side(ShadowEnd.Finished, { finish: "g" }), {}).kind).toBe(
      ShadowDivergenceKind.RouteChanged,
    );
    expect(
      classifyShadow(finished, side(ShadowEnd.Finished, { routeSignature: "x" }), {}).kind,
    ).toBe(ShadowDivergenceKind.RouteChanged);
    expect(classifyShadow(side(ShadowEnd.Paused), finished, {}).kind).toBe(
      ShadowDivergenceKind.RouteChanged,
    );
    // a kept answer left over tells a missing pause only of a candidate that finished
    expect(classifyShadow(finished, side(ShadowEnd.Paused), { untaken: "q" }).kind).toBe(
      ShadowDivergenceKind.RouteChanged,
    );
    expect(classifyShadow(finished, finished, {})).toEqual({ kind: ShadowDivergenceKind.Matched });
  });
});

describe("both sides", () => {
  it("read a kept record by its status, finish, path, error code and spend", () => {
    const spend = CostReport.fromUsage([]);
    const record = historyRecordOf("e1", { spend });
    expect(keptSideOf(record)).toEqual({
      end: ShadowEnd.Finished,
      finish: "desk-workflow-finish",
      routeSignature: routeSignatureOf(record.path),
      usd: 0,
      tokens: 0,
      latencyMs: 5000,
    });
    const statuses: [ExecutionHistoryStatus, ShadowEnd][] = [
      [ExecutionHistoryStatus.Running, ShadowEnd.Paused],
      [ExecutionHistoryStatus.Paused, ShadowEnd.Paused],
      [ExecutionHistoryStatus.Failed, ShadowEnd.Failed],
      [ExecutionHistoryStatus.Stopped, ShadowEnd.Stopped],
      [ExecutionHistoryStatus.Cancelled, ShadowEnd.Cancelled],
    ];
    for (const [status, end] of statuses)
      expect(keptSideOf(historyRecordOf("e", { status })).end).toBe(end);
    const failed = keptSideOf(
      historyRecordOf("e", {
        finish: undefined,
        endedAt: undefined,
        error: asFixture<ErrorRecord>({ code: "step.agent" }),
      }),
    );
    expect(failed).toEqual({
      end: ShadowEnd.Finished,
      routeSignature: failed.routeSignature,
      errorCode: "step.agent",
      usd: 0,
      tokens: 0,
    });
  });

  it("read the candidate's last output with the spend it reports, or its failure's code", () => {
    const spend = asFixture<CostReport>({ totalUsd: 0.25, inputTokens: 100, outputTokens: 20 });
    const output = asFixture<ExecutionOutput>({
      status: ExecutionStatus.Finished,
      finish: bareRecordOf("f", ComponentKind.WorkflowFinish),
      path: ["a", "b"],
      spend,
    });
    expect(endedSideOf(output, 7)).toEqual({
      end: ShadowEnd.Finished,
      finish: "f",
      routeSignature: routeSignatureOf(["a", "b"]),
      usd: 0.25,
      tokens: 120,
      latencyMs: 7,
    });
    for (const [status, end] of [
      [ExecutionStatus.Paused, ShadowEnd.Paused],
      [ExecutionStatus.Stopped, ShadowEnd.Stopped],
      [ExecutionStatus.Cancelled, ShadowEnd.Cancelled],
    ] as const)
      expect(
        endedSideOf(asFixture<ExecutionOutput>({ status, path: [], spend }), 0),
      ).not.toHaveProperty("finish", "f");
    expect(
      endedSideOf(
        asFixture<ExecutionOutput>({ status: ExecutionStatus.Paused, path: [], spend }),
        0,
      ).end,
    ).toBe(ShadowEnd.Paused);
    expect(failedSideOf({ code: "step.agent" }, { usd: 1, tokens: 2, latencyMs: 3 })).toEqual({
      end: ShadowEnd.Failed,
      errorCode: "step.agent",
      usd: 1,
      tokens: 2,
      latencyMs: 3,
    });
    expect([
      failureCodeOf("boom"),
      failureCodeOf(null),
      failureCodeOf({ code: 7 }),
      failureCodeOf(new Error("x")),
    ]).toEqual(["internal", "internal", "internal", "internal"]);
  });
});

/** An instance of a decorated class, its constructor never run: only its class is read. */
const instanceOf = (
  cls: abstract new (...args: never[]) => unknown,
): Record<string, (...args: unknown[]) => unknown> =>
  Object.create(cls.prototype as object) as Record<string, (...args: unknown[]) => unknown>;

/** The search production made: what its kept passages answer. */
const SEARCH: RagSearchIdentity = { topK: 1, scope: RagScope.Shared };
const asRetrieval = (given: unknown): Promise<KnowledgeRetrieval> =>
  given as Promise<KnowledgeRetrieval>;

const scopeOf = (calls: readonly ShadowCall[]) => {
  const tripwire = new ShadowTripwire();
  return { cassette: new ShadowCassette(calls, tripwire), tripwire };
};

const kept = (
  boundary: ShadowBoundary,
  name: string,
  input: unknown,
  answer: ShadowCall["answer"],
): ShadowCall => ({
  boundary,
  name,
  input,
  hasInput: true,
  answer,
});

describe("the frozen boundaries", () => {
  it("answer a tool, an action, a knowledge base and an MCP server from the replay's cassette", async () => {
    const lookup = instanceOf(ShadowLookupTool);
    const audit = instanceOf(ShadowAuditAction);
    const handbook = instanceOf(ShadowHandbookRag);
    const board = instanceOf(JobBoardServer);
    [lookup, audit, handbook, board].forEach(freezeBoundaries);
    const scope = scopeOf([
      kept(
        ShadowBoundary.Tool,
        "shadow-lookup-tool",
        { orderId: "7" },
        { kind: "returns", value: { status: "ok" } },
      ),
      kept(
        ShadowBoundary.Tool,
        "shadow-lookup-tool",
        { orderId: "8" },
        { kind: "refuses", reason: "no" },
      ),
      kept(
        ShadowBoundary.Tool,
        "shadow-lookup-tool",
        { orderId: "9" },
        { kind: "fails", code: "tool.down" },
      ),
      {
        boundary: ShadowBoundary.Action,
        name: "shadow-audit-action",
        hasInput: false,
        answer: { kind: "returns", value: { ticket: "T" } },
      },
      {
        ...kept(ShadowBoundary.Rag, "shadow-handbook-rag", "q", {
          kind: "returns",
          value: { results: [] },
        }),
        options: SEARCH,
      },
      kept(
        ShadowBoundary.Mcp,
        "board__lookup",
        { company: "x" },
        { kind: "returns", value: { name: "X" } },
      ),
    ]);

    await inShadowScope(scope, async () => {
      await expect(lookup.execute?.({ orderId: "7" })).resolves.toEqual({ status: "ok" });
      const refusal = await lookup.execute?.({ orderId: "8" });
      expect(isToolRefusal(refusal)).toBe(true);
      await expect(lookup.execute?.({ orderId: "9" })).rejects.toThrow(
        "the kept call failed (tool.down)",
      );
      await expect(audit.execute?.({ message: { text: "anything" } })).resolves.toEqual({
        ticket: "T",
      });
      await expect(inSearch(SEARCH, () => asRetrieval(handbook.retrieve?.("q")))).resolves.toEqual({
        results: [],
      });
      await expect(board.call?.("lookup", { company: "x" })).resolves.toEqual({ name: "X" });
      await expect(lookup.execute?.({ orderId: "0" })).rejects.toThrow(ShadowBoundaryError);
    });
    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.Tool,
      name: "shadow-lookup-tool",
    });
    expect(scope.cassette.served).toBe(6);
  });

  it("give a kept search to both arms of a hybrid knowledge base, and none to a search that says nothing", async () => {
    const handbook = instanceOf(ShadowHandbookRag);
    Object.defineProperty(handbook, "retrieveArms", { value: () => "live", configurable: true });
    freezeBoundaries(handbook);
    const value = { results: [{ text: "kept", source: "handbook.md" }] };
    const scope = scopeOf([
      {
        ...kept(ShadowBoundary.Rag, "shadow-handbook-rag", "q", { kind: "returns", value }),
        options: SEARCH,
      },
    ]);

    await inShadowScope(scope, async () => {
      await expect(
        inSearch(SEARCH, () => asRetrieval(handbook.retrieveArms?.("q"))),
      ).resolves.toEqual({ lexical: value, dense: value });
      await expect(handbook.retrieveArms?.("q")).rejects.toThrow(ShadowBoundaryError);
    });
    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.Rag,
      name: "shadow-handbook-rag",
    });
  });

  it("answer an A2A call in the conversation it was made in only", async () => {
    const billing = instanceOf(PeerBillingAgent);
    freezeBoundaries(billing);
    const inContext = (operation: string, input: unknown): ShadowCall => ({
      ...kept(ShadowBoundary.A2A, `peer-billing.${operation}`, input, {
        kind: "returns",
        value: operation,
      }),
      options: { contextId: "c-1" },
    });
    const scope = scopeOf([
      inContext("execute", { q: 1 }),
      inContext("send", { text: "hi" }),
      inContext("reply", { taskId: "t-1", answer: "yes" }),
    ]);

    await inShadowScope(scope, async () => {
      const named = { contextId: "c-1", key: "another-key" };
      await expect(billing.execute?.({ q: 1 }, { contextId: "c-2" })).rejects.toThrow();
      await expect(billing.send?.({ text: "hi" })).rejects.toThrow();
      await expect(billing.reply?.("t-1", "yes", { contextId: "c-2" })).rejects.toThrow();
      await expect(billing.execute?.({ q: 1 }, named)).resolves.toBe("execute");
      await expect(billing.send?.({ text: "hi" }, named)).resolves.toBe("send");
      await expect(billing.reply?.("t-1", "yes", named)).resolves.toBe("reply");
    });
  });

  it("refuse every call outside a replay, and never let an A2A agent or a knowledge base's writes out", async () => {
    const lookup = instanceOf(ShadowLookupTool);
    const billing = instanceOf(PeerBillingAgent);
    const handbook = instanceOf(ShadowHandbookRag);
    Object.defineProperty(handbook, "index", { value: () => "indexed", configurable: true });
    [lookup, billing, handbook].forEach(freezeBoundaries);

    await expect(lookup.execute?.({ orderId: "7" })).rejects.toMatchObject({
      code: "eval.cassette-miss",
      miss: { boundary: ShadowBoundary.Tool, name: "shadow-lookup-tool" },
    });
    await expect(billing.send?.({})).rejects.toMatchObject({
      miss: { boundary: ShadowBoundary.A2A, name: "peer-billing.send" },
    });
    const scope = scopeOf([]);
    await inShadowScope(scope, async () => {
      for (const method of [
        "execute",
        "send",
        "reply",
        "getTask",
        "cancel",
        "agentCard",
        "downloadFile",
      ])
        await expect(billing[method]?.()).rejects.toThrow(ShadowBoundaryError);
      await expect(handbook.index?.()).rejects.toMatchObject({
        miss: { boundary: ShadowBoundary.Rag, name: "shadow-handbook-rag" },
      });
    });
    // an A2A call is answered from the cassette by `<agent>.<operation>` (#1586): the first one it has no answer for is the miss
    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.A2A,
      name: "peer-billing.execute",
    });
    expect(handbook.deleteScope).toBeUndefined();
  });

  it("answer each call of an A2A agent from the cassette by `<agent>.<operation>` and its arguments (#1586)", async () => {
    const billing = instanceOf(PeerBillingAgent);
    freezeBoundaries(billing);
    const a2a = (operation: string, input: unknown, value: string) =>
      kept(ShadowBoundary.A2A, `peer-billing.${operation}`, input, { kind: "returns", value });
    const scope = scopeOf([
      a2a("execute", { q: 1 }, "executed"),
      a2a("send", { text: "hi" }, "sent"),
      a2a("reply", { taskId: "t-1", answer: { text: "yes" } }, "replied"),
      a2a("getTask", { taskId: "t-2" }, "task"),
      a2a("cancel", { taskId: "t-3" }, "cancelled"),
      a2a("agentCard", {}, "card"),
    ]);

    await inShadowScope(scope, async () => {
      await expect(billing.execute?.({ q: 1 })).resolves.toBe("executed");
      await expect(billing.send?.({ text: "hi" })).resolves.toBe("sent");
      await expect(billing.reply?.("t-1", { text: "yes" })).resolves.toBe("replied");
      await expect(billing.getTask?.("t-2")).resolves.toBe("task");
      await expect(billing.cancel?.("t-3")).resolves.toBe("cancelled");
      await expect(billing.agentCard?.()).resolves.toBe("card");
    });
    expect(scope.cassette.served).toBe(6);
    expect(scope.tripwire.first).toBeUndefined();
  });

  it("never serve an A2A agent's file download: outside a replay a miss, inside one a leak, each named by the agent (#1586)", async () => {
    const billing = instanceOf(PeerBillingAgent);
    freezeBoundaries(billing);

    await expect(billing.downloadFile?.()).rejects.toMatchObject({
      code: "eval.cassette-miss",
      miss: { boundary: ShadowBoundary.A2A, name: "peer-billing.downloadFile" },
    });
    const scope = scopeOf([]);
    await inShadowScope(scope, async () => {
      await expect(billing.downloadFile?.()).rejects.toThrow(ShadowBoundaryError);
    });
    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.A2A,
      name: "peer-billing.downloadFile",
    });
  });

  it("keep a channel from delivering: it awaits a reply, polls to nothing, hears no notice", async () => {
    const channel = instanceOf(DeskPayoutApprovalChannel);
    freezeBoundaries(channel);
    freezeBoundaries(channel);
    const asked = replyDesk.asks.length;

    await expect(channel.send?.({})).resolves.toMatchObject({
      kind: ChannelOutcomeKind.AwaitReply,
    });
    // its own send never ran: it would have kept the ask
    expect(replyDesk.asks.length).toBe(asked);
    await expect(channel.poll?.({})).resolves.toMatchObject({
      kind: ChannelOutcomeKind.AwaitReply,
    });
    for (const notice of [
      "onPauseClosed",
      "onPauseAnswerNotTaken",
      "onPauseTimeoutChanged",
      "onPauseExpiring",
      "onPauseReassigned",
      "onPauseJoinFailed",
    ])
      await expect(channel[notice]?.({})).resolves.toBeUndefined();
  });

  it("leave anything else as it is", () => {
    class Plain {
      execute(): string {
        return "own";
      }
    }
    const plain = new Plain();
    freezeBoundaries(plain);
    freezeBoundaries(undefined);
    freezeBoundaries(null);
    freezeBoundaries("text");
    freezeBoundaries(Object.create(null));

    expect(plain.execute()).toBe("own");
  });

  it("bind every MCP facade to the cassette, and unbind them on close", async () => {
    const bound: unknown[] = [];
    const handle = { name: "board", bind: (caller: unknown) => bound.push(caller) };
    const connected = await frozenMcpConnect(
      asFixture<Parameters<McpConnect>[0]>({ mcpServers: [handle] }),
      asFixture<Parameters<McpConnect>[1]>({}),
      {},
      asFixture<Parameters<McpConnect>[3]>({}),
    );
    const caller = bound[0] as (tool: string, args: unknown) => Promise<unknown>;
    const scope = scopeOf([
      kept(
        ShadowBoundary.Mcp,
        "board__lookup",
        { q: 1 },
        { kind: "returns", value: { hit: true } },
      ),
    ]);

    await inShadowScope(scope, async () => {
      await expect(caller("lookup", { q: 1 })).resolves.toEqual({
        structuredContent: { hit: true },
        content: [],
      });
    });
    await connected.close();
    expect(bound).toEqual([caller, undefined]);
  });
});

describe("the network block", () => {
  let server: Counted;
  beforeAll(async () => {
    server = await countingHttp();
  });
  afterAll(() => server.close());

  it("refuses a request made in a replay's scope, the tripwire told; outside every scope it goes through", async () => {
    const scope = scopeOf([]);

    await withShadowNetworkBlock(async () => {
      expect(currentShadowScope()).toBeUndefined();
      await expect(fetch(server.url)).resolves.toMatchObject({ status: 200 });
      await inShadowScope(scope, async () => {
        expect(currentShadowScope()).toBe(scope);
        await expect(fetch(server.url)).rejects.toMatchObject({
          code: "eval.network-blocked",
          miss: { name: "fetch" },
        });
        expect(() => request(server.url)).toThrow(ShadowBoundaryError);
      });
    });

    expect(scope.tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: "fetch" });
    expect(server.hits()).toBe(1);
  });

  it("lets a model provider's own attempt through, and stays while a nested run lasts", async () => {
    const scope = scopeOf([]);
    const asked: boolean[] = [];
    const carrier = {
      send: async () => {
        asked.push(isInsideModelCall());
        await fetch(server.url);
        return { kind: "answered" as const, answer: "ok" };
      },
      hold: (answer: string) => answer,
      drop: () => Promise.resolve(),
    };
    const hits = server.hits();

    await withShadowNetworkBlock(() =>
      inShadowScope(scope, async () => {
        expect(isInsideModelCall()).toBe(false);
        await expect(
          runModelCall(
            { provider: "p", timeout: seconds(5), maxStreamDuration: minutes(1) },
            carrier,
            undefined,
          ),
        ).resolves.toBe("ok");
        await withShadowNetworkBlock(() => Promise.resolve());
        await expect(fetch(server.url)).rejects.toThrow(ShadowBoundaryError);
      }),
    );
    await inShadowScope(scope, () => fetch(server.url));

    expect(asked).toEqual([true]);
    expect(server.hits()).toBe(hits + 2);
    expect(scope.tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: "fetch" });
  });
});

describe("every way out of the process", () => {
  type Call = () => unknown;
  const exits: readonly (readonly [string, Call])[] = [
    ["http.get", () => http.get("http://127.0.0.1:9/")],
    ["https.request", () => https.request("https://127.0.0.1:9/")],
    ["https.get", () => https.get("https://127.0.0.1:9/")],
    ["net.connect", () => net.connect(9, "127.0.0.1")],
    ["net.createConnection", () => net.createConnection(9, "127.0.0.1")],
    ["socket.connect", () => new net.Socket().connect(9, "127.0.0.1")],
    ["tls.connect", () => tls.connect(9, "127.0.0.1")],
    ["dgram.createSocket", () => dgram.createSocket("udp4")],
    [
      "dns.lookup",
      () => {
        dns.lookup("example.com", () => undefined);
      },
    ],
    [
      "dns.resolve4",
      () => {
        dns.resolve4("example.com", () => undefined);
      },
    ],
    [
      "dns.reverse",
      () => {
        dns.reverse("127.0.0.1", () => undefined);
      },
    ],
    ["child_process.spawn", () => childProcess.spawn(process.execPath, ["-e", ""])],
    ["child_process.execFile", () => childProcess.execFile(process.execPath, ["-e", ""])],
    ["child_process.exec", () => childProcess.exec("true")],
    ["child_process.fork", () => childProcess.fork("-e")],
  ];

  it.each(exits)("refuses %s in a replay's scope before anything leaves", async (via, call) => {
    const scope = scopeOf([]);
    await withShadowNetworkBlock(() =>
      inShadowScope(scope, () => {
        expect(call).toThrow(ShadowBoundaryError);
        return Promise.resolve();
      }),
    );
    expect(scope.tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: via });
  });

  it("refuses a DNS query of the promise form and puts every way out back when the last run ends", async () => {
    const before = [
      globalThis.fetch,
      http.request,
      net.connect,
      dns.lookup,
      dns.promises.resolve,
      childProcess.spawn,
    ];
    const scope = scopeOf([]);

    await withShadowNetworkBlock(() =>
      inShadowScope(scope, async () => {
        await expect(dns.promises.lookup("example.com")).rejects.toThrow(ShadowBoundaryError);
        await expect(dns.promises.resolve("example.com")).rejects.toThrow(ShadowBoundaryError);
        expect(http.request).not.toBe(before[1]);
      }),
    );

    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.Network,
      name: "dns.promises.lookup",
    });
    expect([
      globalThis.fetch,
      http.request,
      net.connect,
      dns.lookup,
      dns.promises.resolve,
      childProcess.spawn,
    ]).toEqual(before);
  });
});

describe("the ways around the block (security review of #1477)", () => {
  const refusedIn = async (work: () => Promise<unknown>): Promise<ShadowTripwire> => {
    const scope = scopeOf([]);
    await withShadowNetworkBlock(() => inShadowScope(scope, work));
    return scope.tripwire;
  };

  it.each([
    ["child_process.exec", () => promisify(childProcess.exec)("true")],
    [
      "child_process.execFile",
      () => promisify(childProcess.execFile)(process.execPath, ["-e", ""]),
    ],
  ])(
    "refuses the promisified %s, whose own promise form skips a plain wrapper",
    async (via, call) => {
      const tripwire = await refusedIn(async () => {
        await expect(call()).rejects.toThrow(ShadowBoundaryError);
      });
      expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: via });
    },
  );

  it("refuses a UDP socket made before the block: its send, bind and connect", async () => {
    const socket = dgram.createSocket("udp4");
    try {
      const tripwire = await refusedIn(() => {
        expect(() => {
          socket.send("x", 9, "127.0.0.1");
        }).toThrow(ShadowBoundaryError);
        expect(() => socket.bind(0)).toThrow(ShadowBoundaryError);
        expect(() => {
          socket.connect(9, "127.0.0.1");
        }).toThrow(ShadowBoundaryError);
        return Promise.resolve();
      });
      expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: "dgram.send" });
    } finally {
      socket.close();
    }
  });

  it("refuses a DNS query through a resolver of its own, callback and promise forms", async () => {
    const tripwire = await refusedIn(async () => {
      expect(() => {
        new dns.Resolver().resolve4("example.com", () => undefined);
      }).toThrow(ShadowBoundaryError);
      await expect(new dns.promises.Resolver().resolve4("example.com")).rejects.toThrow(
        ShadowBoundaryError,
      );
      expect(() => {
        new dns.Resolver().reverse("127.0.0.1", () => undefined);
      }).toThrow(ShadowBoundaryError);
    });
    expect(tripwire.first).toEqual({
      boundary: ShadowBoundary.Network,
      name: "dns.Resolver.resolve4",
    });
  });

  it("refuses a worker thread: it would run outside the replay's scope", async () => {
    const tripwire = await refusedIn(() => {
      expect(() => new Worker("process.exit(0)", { eval: true })).toThrow(ShadowBoundaryError);
      return Promise.resolve();
    });
    expect(tripwire.first).toEqual({
      boundary: ShadowBoundary.Network,
      name: "worker_threads.Worker",
    });
  });

  it("refuses an HTTP/2 session and an agent's own connection", async () => {
    const tripwire = await refusedIn(() => {
      expect(() => http2.connect("http://127.0.0.1:9")).toThrow(ShadowBoundaryError);
      const agent = new http.Agent();
      expect(() => agent.createConnection({ host: "127.0.0.1", port: 9 })).toThrow(
        ShadowBoundaryError,
      );
      agent.destroy();
      return Promise.resolve();
    });
    expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Network, name: "http2.connect" });
  });
});

describe("the block outside a replay", () => {
  it("guards a way out's calls, never its members: reading one in a replay is no leak", async () => {
    const scope = scopeOf([]);

    await withShadowNetworkBlock(() =>
      inShadowScope(scope, () => {
        expect(childProcess.exec.toString()).toBeTypeOf("string");
        expect(childProcess.exec.bind(null)).toBeTypeOf("function");
        return Promise.resolve();
      }),
    );

    expect(scope.tripwire.first).toBeUndefined();
  });

  it("keeps every way out as it was: its own promise form, its name and length, a worker, an ESM binding", async () => {
    const bound = request;
    const { name, length } = childProcess.exec;

    await withShadowNetworkBlock(async () => {
      expect([childProcess.exec.name, childProcess.exec.length]).toEqual([name, length]);
      // the original's promise form: { stdout, stderr }, not the generic one's stdout alone
      await expect(
        promisify(childProcess.exec)(`"${process.execPath}" -e "process.stdout.write('ok')"`),
      ).resolves.toMatchObject({
        stdout: "ok",
      });
      const worker = new Worker("", { eval: true });
      await worker.terminate();
      expect(request).not.toBe(bound);
      // only the promise form is guarded beyond the call: a function's own members are its own
      expect(Reflect.get(childProcess.spawn, promisify.custom)).toBeUndefined();
    });

    expect(request).toBe(bound);
    // put back as they were: still a property anyone may define again
    expect(Object.getOwnPropertyDescriptor(http, "request")?.configurable).toBe(true);
  });

  it("names a promise-form resolver's query apart from a callback one", async () => {
    const scope = scopeOf([]);
    await withShadowNetworkBlock(() =>
      inShadowScope(scope, async () => {
        await expect(new dns.promises.Resolver().resolveMx("example.com")).rejects.toThrow(
          ShadowBoundaryError,
        );
      }),
    );
    expect(scope.tripwire.first).toEqual({
      boundary: ShadowBoundary.Network,
      name: "dns.promises.Resolver.resolveMx",
    });
  });
});

describe("a replay's spend", () => {
  it("adds every model call it hears, input and output tokens", () => {
    const spend = new ShadowSpend();
    const event = (costUsd: number, inputTokens: number, outputTokens: number) =>
      asFixture<ModelEndEvent>({
        costUsd,
        usage: { inputTokens, outputTokens, cacheReadTokens: 5, cacheWriteTokens: 5 },
      });

    spend.onModelEnd(event(0.5, 100, 10));
    spend.onModelEnd(event(0.25, 1, 2));

    expect([spend.usd, spend.tokens]).toEqual([0.75, 113]);
  });
});
