/**
 * #1619 — a peer that acts and then answers 401 (a token refused at the way out, a gateway behind it)
 * never leads to a second charge: the send is of unknown outcome, its intent stays pending, and it is
 * reconciled, never sent as a new one. An error code under the request's own id proves no more (#1843):
 * the official SDK's server answers -32602 after its executor acted. Only an answer that says the
 * request was not read, or an AGBoss listener's own refusal, is a definite failure.
 */
import { afterEach, describe, expect, it } from "vitest";
import { OutboundCallError } from "../../../src/core/error-families/effect-errors.js";
import { A2AError } from "../../../src/core/error-families/remote-errors.js";
import type { App } from "../../../src/app/types.js";
import { ExecutionStatus, OutboundCallStatus } from "../../../src/index.js";
import { HOW_TO_TRUST } from "../../../src/a2a/client/a2a-reconcile.js";
import { A2A_MESH_EXTENSION } from "../../../src/a2a/a2a-extension-uris.js";
import { A2AClient } from "../../../src/a2a/index.js";
import { hours, usd } from "../../../src/units/index.js";
import { meshKeyPair } from "../fixtures/mesh-keys.js";
import { callerOf } from "./fixtures/caller.js";
import { AGENT_URL, scripts, SdkAgent, type SdkAgentOptions } from "./support/sdk-agent.js";

const apps: App[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const AGBOSS = { idempotencyRetention: hours(24) };
const SIGNING = { own: meshKeyPair(), peer: meshKeyPair() };
const PEER = { application: "peer-application", skill: "ask-workflow-start" };

type Answer = (requestId: unknown) => Response;

/** An agent that charges each message it takes; `answers` stand in for its first answers to a send. */
function charging(answers: Answer[], options: Partial<SdkAgentOptions> = {}) {
  let charges = 0;
  const paid = scripts.completeWith({ data: { text: "paid" } });
  const agent = new SdkAgent({
    ...options,
    script: async (context, bus, self) => {
      charges += 1;
      await paid(context, bus, self);
    },
  });
  const inner = agent.fetcher;
  const fetcher: typeof fetch = async (input, init) => {
    const answer = await inner(input, init);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly method?: string;
      readonly id?: unknown;
    };
    if (body.method !== "SendMessage") return answer;
    return answers.shift()?.(body.id) ?? answer;
  };
  Object.defineProperty(agent, "fetcher", { value: fetcher });
  return { agent, charges: () => charges };
}

const caller = async (spec: Parameters<typeof callerOf>[0]) => {
  const parts = await callerOf(spec);
  apps.push(parts.app);
  return parts;
};

const intentsOf = async (app: App, executionId: string) =>
  app.outboundCallsOf({ tenantId: "default", rootExecutionId: executionId });

const html =
  (status: number): Answer =>
  () =>
    new Response("<html><body>refused</body></html>", {
      status,
      headers: { "content-type": "text/html" },
    });
const refusedCaller: Answer = () =>
  Response.json({ code: "a2a.caller-unauthenticated", error: "no" }, { status: 401 });
const rpcError =
  (code: number, status = 200): Answer =>
  (id) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message: "refused" } }, { status });

const tooLarge = (status: number): Response =>
  Response.json({ code: "a2a.body-too-large", error: "too large" }, { status });
const unread: Answer = () =>
  Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    { status: 400 },
  );

const UNKNOWN: readonly (readonly [string, Answer])[] = [
  ["a bare 401", () => new Response(null, { status: 401 })],
  ["an HTML 403 of a gateway", html(403)],
  ["an HTML 400 of a gateway", html(400)],
  ["a 404 with a proxy's JSON", () => Response.json({ error: "x" }, { status: 404 })],
  ["a 409", () => new Response("busy", { status: 409 })],
  ["a -32602 under a 401", rpcError(-32602, 401)],
  ["a -32001 to a new message", rpcError(-32001)],
  ["a -32602", rpcError(-32602)],
  ["a -32602 under a 400", rpcError(-32602, 400)],
  ["a -32600 of this request", rpcError(-32600, 400)],
  ["a -32601 under a 404", rpcError(-32601, 404)],
  ["a -32005 under a 415", rpcError(-32005, 415)],
  ["a -32004", rpcError(-32004)],
  ["an AGBoss listener's words of a peer that is none", () => tooLarge(413)],
];

describe("#1619: a peer that charges and then refuses", () => {
  it.each(UNKNOWN)(
    "%s of a foreign peer: one send, one charge, unreconciled",
    async (_n, answer) => {
      const { agent, charges } = charging([answer]);
      const { app, ask, errors } = await caller({ agent, price: usd(0.25) });

      const run = await ask("pay invoice 7");

      expect(charges()).toBe(1);
      expect(agent.count("SendMessage")).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(OutboundCallError.Unreconciled);
      // the execution waits for the call, which is on the operator's list
      expect(run).toMatchObject({ isHeld: true, holdReason: "effect-outcome-unknown" });
      const intents = await intentsOf(app, run.executionId);
      expect(intents.map((intent) => [intent.status, intent.attempt])).toEqual([
        [OutboundCallStatus.Pending, 1],
      ]);
      const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
      expect(calls).toHaveLength(1);
      // a price is charged with an accept only: what an unknown call cost is not known
      expect(run.spend.byModel["a2a:caller-peer-a2a-agent"]).toBeUndefined();
    },
  );

  it("a refused caller (401 a2a.caller-*) says so at once, its intent pending", async () => {
    const { agent, charges } = charging([refusedCaller]);
    const { app, ask, errors } = await caller({ agent });

    const run = await ask("pay invoice 7");

    expect(charges()).toBe(1);
    expect(errors[0]).toBeInstanceOf(A2AError.CallerRejected);
    const intents = await intentsOf(app, run.executionId);
    expect(intents.map((intent) => intent.status)).toEqual([OutboundCallStatus.Pending]);
  });

  it("a model reads that the call may have been carried out, never that nothing was sent (#1843)", async () => {
    const { agent, charges } = charging([html(401)]);
    // an agent that says it only reads holds nothing: its model gets the failure
    const { app, ask, modelRead } = await caller({ agent, effect: "reads" });

    const run = await ask("is invoice 7 paid?");

    expect(charges()).toBe(1);
    expect(run.status).toBe(ExecutionStatus.Finished);
    expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
    expect(modelRead()).toContain("it may have been carried out");
    expect(modelRead()).not.toContain("nothing was sent");
  });

  it("a bare 401 of an AGBoss peer: sent again with the same messageId, one charge", async () => {
    const { agent, charges } = charging([html(401)], { agboss: AGBOSS });
    const { ask, replies, errors } = await caller({ agent, target: PEER, signing: SIGNING });

    await ask("pay invoice 7");

    const ids = agent.received.map((request) => request.messageId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect([charges(), replies, errors]).toEqual([1, [{ text: "paid" }], []]);
  });

  it("a bare 401 of an agent that only says it is an AGBoss one, in its card and its answer: one send, unreconciled", async () => {
    const claiming: Answer = () =>
      new Response("denied", {
        status: 401,
        headers: { "A2A-Extensions": A2A_MESH_EXTENSION, "X-AGBoss-Mesh": "v1" },
      });
    const { agent, charges } = charging([claiming], { agboss: AGBOSS });
    const { app, ask, errors } = await caller({ agent, price: usd(0.25) });

    const run = await ask("pay invoice 7");

    expect([charges(), agent.count("SendMessage")]).toEqual([1, 1]);
    expect(errors[0]).toBeInstanceOf(OutboundCallError.Unreconciled);
    expect((errors[0] as OutboundCallError.Unreconciled).detail).toContain(HOW_TO_TRUST);
    const intents = await intentsOf(app, run.executionId);
    expect(intents.map((intent) => [intent.status, intent.attempt])).toEqual([
      [OutboundCallStatus.Pending, 1],
    ]);
  });

  it("outside an execution a foreign peer is sent nothing again, and the error proves nothing", async () => {
    const { agent, charges } = charging([html(401)]);

    const sent = new A2AClient({ url: AGENT_URL, fetcher: agent.fetcher }).send("pay");

    const error = await sent.catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "a2a.protocol", httpStatus: 401 });
    expect((error as A2AError.Protocol).isNotExecuted).toBeUndefined();
    expect(charges()).toBe(1);
  });
});

describe("#1843: the official SDK's own server refuses after the work", () => {
  it("its executor charges and ends without publishing (-32602): one charge, the intent pending", async () => {
    let charges = 0;
    const agent = new SdkAgent({
      script: (_context, bus) => {
        charges += 1;
        bus.finished();
        return Promise.resolve();
      },
    });
    const { app, ask, errors } = await caller({ agent });

    const run = await ask("pay invoice 7");

    expect(charges).toBe(1);
    expect(errors[0]).toBeInstanceOf(OutboundCallError.Unreconciled);
    const intents = await intentsOf(app, run.executionId);
    expect(intents.map((intent) => intent.status)).toEqual([OutboundCallStatus.Pending]);
  });
});

describe("#1843: a refusal of a resend says nothing of the send before it", () => {
  const refusals: readonly (readonly [string, Answer])[] = [
    ["the listener's own refusal", () => tooLarge(413)],
    ["a request that was not read", unread],
  ];

  it.each(refusals)(
    "%s after a send that charged and was answered 401: the intent stays pending, and no error claims that nothing ran",
    async (_name, refusal) => {
      const { agent, charges } = charging([html(401), refusal], { agboss: AGBOSS });
      const { app, ask, errors } = await caller({ agent, target: PEER, signing: SIGNING });

      const run = await ask("pay invoice 7");

      expect(charges()).toBe(1);
      expect(errors[0]).toBeInstanceOf(OutboundCallError.Unreconciled);
      expect(errors[0]).toMatchObject({ reason: "earlier-attempt.unknown" });
      const intents = await intentsOf(app, run.executionId);
      expect(intents.map((intent) => [intent.status, intent.attempt])).toEqual([
        [OutboundCallStatus.Pending, 2],
      ]);
    },
  );

  it("outside an execution no call is signed: a declared agent gets it once, and the error proves nothing", async () => {
    const { agent, charges } = charging([html(401), () => tooLarge(413)], { agboss: AGBOSS });

    const client = new A2AClient({ url: AGENT_URL, fetcher: agent.fetcher, contract: PEER });
    const sent = client.send("pay");

    const error = await sent.catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "a2a.protocol", httpStatus: 401 });
    expect((error as A2AError.Protocol).isNotExecuted).toBeUndefined();
    expect(agent.count("SendMessage")).toBe(1);
    expect(charges()).toBe(1);
  });
});

describe("#1619: an answer that proves that nothing ran", () => {
  it.each([
    ["a request that was not read, from anybody", unread, {}, {}],
    [
      "an AGBoss listener's own refusal",
      () => tooLarge(413),
      { agboss: AGBOSS },
      { target: PEER, signing: SIGNING },
    ],
  ] as const)("%s: a definite failure, the intent Failed", async (_name, answer, options, spec) => {
    const { agent } = charging([answer], options);
    const { app, ask, errors } = await caller({ agent, ...spec });

    const run = await ask("pay invoice 7");

    expect(errors[0]).toBeInstanceOf(A2AError.Protocol);
    expect(errors[0]).toMatchObject({ isNotExecuted: true });
    const intents = await intentsOf(app, run.executionId);
    expect(intents.map((intent) => intent.status)).toEqual([OutboundCallStatus.Failed]);
    expect((await app.pendingOutboundCallsOf({ tenantId: "default" })).calls).toEqual([]);
  });
});
