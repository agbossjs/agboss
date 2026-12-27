import { unreconciledError } from "../../../src/app/outbound-call-errors.js";
import { A2AError } from "../../../src/core/error-families/remote-errors.js";
/**
 * #809 — the accept round trip piece by piece (the `a2a-client` mutation shard): the message and
 * request it sends, what it stores of the answer, its resends of unknown outcome by peer, and how it
 * drives `Idempotency.sendOnce` (a fake here: the protocol itself has its own suites).
 */
import { Message, Role, TaskState, type SendMessageRequest, type Task } from "@a2a-js/sdk";
import type { RequestOptions } from "@a2a-js/sdk/client";
import { describe, expect, it } from "vitest";
import { A2AAgent, A2AClient } from "../../../src/a2a/index.js";
import { Tool } from "../../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { testUnit } from "../../../src/testing/index.js";
import { AGENT_URL, scripts, SdkAgent } from "./support/sdk-agent.js";

class PlainReplyDto {
  @Text()
  text!: string;
}
import {
  accept,
  acceptedDirectly,
  acceptedThrough,
  claimCallName,
  MAX_ACCEPT_ATTEMPTS,
  type AcceptRuntime,
} from "../../../src/a2a/client/a2a-accept.js";
import {
  acceptedOf,
  messageIdOf,
  sentOf,
  type AcceptCall,
  type AcceptResult,
} from "../../../src/a2a/client/a2a-message.js";
import { acceptRequestOf, type AcceptRequest } from "../../../src/a2a/client/a2a-reconcile.js";
import { A2APeerKind, type A2ARemotePeer } from "../../../src/a2a/client/a2a-card.js";
import { A2AContractRule, A2AClientOperation } from "../../../src/a2a/client/a2a-client-errors.js";
import { A2ANetworkError } from "../../../src/a2a/client/a2a-transport.js";
import { isDefiniteSendFailure, isUnconnected } from "../../../src/a2a/client/a2a-wire-errors.js";
import { mayRepeatA2A } from "../../../src/a2a/client/a2a-repeat.js";
import { withAnswerWatch } from "../../../src/mesh/remote-answer-watch.js";
import { originPolicyOf } from "../../../src/a2a/client/a2a-origins.js";
import { A2ANotSentError, wireFetchOf } from "../../../src/a2a/client/a2a-transport.js";
import {
  OutboundCallSendStatus,
  type IdempotencySendOptions,
  type OutboundCall,
  type OutboundCallOutcome,
} from "../../../src/app/outbound-call-types.js";
import type { LookupRecovery } from "../../../src/app/outbound-recovery.js";
import { pricePolicyOf } from "../../../src/app/outbound-call-cost.js";
import { hours, minutes, seconds, usd, type Milliseconds } from "../../../src/units/index.js";

const SKILLS = "https://agboss.dev/a2a/skills/v1";
const MESH = "https://agboss.dev/a2a/mesh/v1";
const AGBOSS: A2ARemotePeer = {
  kind: A2APeerKind.AGBoss,
  idempotencyRetention: hours(24),
  mesh: true,
};
const FOREIGN: A2ARemotePeer = {
  kind: A2APeerKind.Foreign,
  idempotencyRetention: undefined,
  mesh: false,
};

const taskOf = (id = "t-1", contextId = "c-1"): Task => ({
  id,
  contextId,
  status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
  artifacts: [],
  history: [],
  metadata: undefined,
});

const messageAnswer: Message = {
  messageId: "answer-1",
  contextId: "c-9",
  taskId: "",
  role: Role.ROLE_AGENT,
  parts: [
    {
      content: { $case: "text", value: "hi" },
      metadata: undefined,
      filename: "",
      mediaType: "text/plain",
    },
  ],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
};

/** A client whose `sendMessage` answers in turn; what it was sent. */
function clientAnswering(...answers: (Task | Message | Error)[]) {
  const sent: {
    readonly params: SendMessageRequest;
    readonly options: RequestOptions | undefined;
  }[] = [];
  const client: AcceptCall["client"] = {
    sendMessage: (params: SendMessageRequest, options?: RequestOptions) => {
      sent.push({ params, options });
      const next = answers.shift() ?? new Error("no more answers");
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    getTask: () => Promise.reject(new Error("not asked")),
  };
  return { client, sent };
}

/** A clock whose sleeps end at once, each one recorded; `onSleep` runs during it. */
function clockRecording(onSleep: () => void = () => undefined) {
  const slept: number[] = [];
  const clock: AcceptCall["clock"] = {
    now: () => new Date(0),
    sleep: (delay: Milliseconds) => {
      slept.push(delay);
      onSleep();
      return Promise.resolve();
    },
  };
  return { clock, slept };
}

const textPart = {
  content: { $case: "text" as const, value: "where is #7?" },
  metadata: undefined,
  filename: "",
  mediaType: "text/plain",
};

function callOf(changes: Partial<AcceptCall> = {}): AcceptCall {
  return {
    agent: "desk-a2a-agent",
    url: "http://agent.test/a2a",
    peer: FOREIGN,
    client: clientAnswering(taskOf()).client,
    clock: clockRecording().clock,
    parts: [textPart],
    skill: undefined,
    contextId: undefined,
    taskId: undefined,
    key: undefined,
    sign: () => ({ metadata: {}, serviceParameters: {} }),
    signal: undefined,
    ...changes,
  };
}

const network = () =>
  new A2AError.Protocol({ agent: "a", operation: A2AClientOperation.SendMessage, httpStatus: 503 });

/** A send for which no connection could be made: nothing went out (#1843). */
const unconnected = () =>
  new A2AError.Unavailable({
    agent: "desk-a2a-agent",
    operation: A2AClientOperation.SendMessage,
    sent: false,
    cause: new A2ANetworkError(new TypeError("fetch failed")),
  });

describe("the message and the request one SendMessage sends", () => {
  it("returnImmediately, the call's ids or empty, a copy of its parts, no metadata without a skill", async () => {
    const { client, sent } = clientAnswering(taskOf());
    const parts = [textPart];

    await sentOf(callOf({ client, parts }), "m-1");

    expect(sent[0]?.params).toEqual({
      tenant: "",
      message: {
        messageId: "m-1",
        contextId: "",
        taskId: "",
        role: Role.ROLE_USER,
        parts: [textPart],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: undefined,
    });
    expect(sent[0]?.params.message?.parts).not.toBe(parts);
    expect(sent[0]?.options).toStrictEqual({ serviceParameters: {} });
  });

  it("the skill, the context, the task, what the mesh signs and the signal", async () => {
    const { client, sent } = clientAnswering(taskOf());
    const signal = new AbortController().signal;
    const signed: Message[] = [];
    const sign = (message: Message) => {
      signed.push(message);
      return {
        metadata: { [MESH]: { envelope: "e" } },
        serviceParameters: { traceparent: "00-x" },
      };
    };

    await sentOf(
      callOf({ client, skill: "ask", contextId: "c-1", taskId: "t-1", sign, signal }),
      "m-2",
    );

    expect(signed[0]?.metadata).toEqual({ [SKILLS]: { skill: "ask" } }); // signed before the mesh entry
    expect(sent[0]?.params.message).toMatchObject({
      contextId: "c-1",
      taskId: "t-1",
      metadata: { [SKILLS]: { skill: "ask" }, [MESH]: { envelope: "e" } },
    });
    expect(sent[0]?.options).toEqual({ serviceParameters: { traceparent: "00-x" }, signal });
  });

  it("stores a task's ids, or a message's wire JSON, with when it was accepted", async () => {
    const task = await sentOf(
      callOf({ client: clientAnswering(taskOf("t-7", "c-7")).client }),
      "m",
    );
    const message = await sentOf(callOf({ client: clientAnswering(messageAnswer).client }), "m");

    const acceptedAt = new Date(0).toISOString();
    expect(task.result).toEqual({
      kind: "task",
      taskId: "t-7",
      contextId: "c-7",
      mesh: false,
      acceptedAt,
    });
    expect(message.result).toEqual({
      kind: "message",
      message: JSON.stringify(Message.toJSON(messageAnswer)),
      mesh: false,
      acceptedAt,
    });
    expect(message.answer).toBe(messageAnswer);
  });

  it("#810: meshed only when the envelope rode and the agent echoed the extension; its bodyHash kept", async () => {
    const sign = () => ({
      metadata: { [MESH]: { envelope: "e" } },
      serviceParameters: {},
      bodyHash: "sha256:b",
    });
    const sent = (meshEchoOf?: () => boolean | undefined) =>
      sentOf(
        callOf({
          client: clientAnswering(taskOf()).client,
          sign,
          ...(meshEchoOf === undefined ? {} : { meshEchoOf }),
        }),
        "m",
      );

    expect((await sent(() => true)).result).toMatchObject({ mesh: true, bodyHash: "sha256:b" });
    const unechoed = (await sent(() => false)).result;
    expect(unechoed).toMatchObject({ mesh: false });
    expect(unechoed).not.toHaveProperty("bodyHash");
    expect((await sent()).result).toMatchObject({ mesh: false });
    // echoed, but no envelope rode (nothing signed): not meshed
    const bare = await sentOf(
      callOf({ client: clientAnswering(taskOf()).client, meshEchoOf: () => true }),
      "m",
    );
    expect(bare.result).toStrictEqual({
      kind: "task",
      taskId: expect.any(String),
      contextId: expect.any(String),
      mesh: false,
      acceptedAt: new Date(0).toISOString(),
    });
  });

  it("a failure is translated: codes only, the signal's reason when it ended the call", async () => {
    const controller = new AbortController();
    const reason = new Error("lease lost");
    controller.abort(reason);
    const raw = new Error("connection reset by bob@example.com");

    await expect(
      sentOf(callOf({ client: clientAnswering(raw).client }), "m"),
    ).rejects.toMatchObject({
      name: "A2AError.Protocol",
      operation: A2AClientOperation.SendMessage,
      agent: "desk-a2a-agent",
    });
    await expect(
      sentOf(callOf({ client: clientAnswering(raw).client, signal: controller.signal }), "m"),
    ).rejects.toBe(reason);
  });

  it("#859: a raw file is stored as its fingerprint only — SHA-256, size, media type, name", () => {
    const bytes = Buffer.from("hello, files");
    const parts = [
      {
        content: { $case: "raw" as const, value: bytes },
        metadata: undefined,
        filename: "a.txt",
        mediaType: "text/plain",
      },
      { content: undefined, metadata: undefined, filename: "", mediaType: "" },
      {
        content: { $case: "url" as const, value: "https://f.example/a" },
        metadata: undefined,
        filename: "",
        mediaType: "text/plain",
      },
    ];

    const stored: unknown = JSON.parse(acceptRequestOf(callOf({ parts })).parts);

    expect(stored).toEqual([
      {
        raw: {
          sha256: "9cd4f647ecf5ca799777561a61b5b1d54ce927d82473044d0adcde31e4c360e6",
          sizeBytes: bytes.byteLength,
        },
        mediaType: "text/plain",
        filename: "a.txt",
      },
      {},
      { url: "https://f.example/a", mediaType: "text/plain" },
    ]);
  });

  it("what the intent stores of the request: the parts as wire JSON, nulls for what is not set", () => {
    expect(acceptRequestOf(callOf())).toEqual({
      agent: "desk-a2a-agent",
      url: "http://agent.test/a2a",
      skill: null,
      contextId: null,
      taskId: null,
      parts: JSON.stringify([{ text: "where is #7?", mediaType: "text/plain" }]),
      peer: { kind: A2APeerKind.Foreign, idempotencyRetention: null },
    });
    expect(Object.hasOwn(acceptRequestOf(callOf()), "signature")).toBe(false);
    expect(acceptRequestOf(callOf({ peer: AGBOSS })).peer).toEqual({
      kind: A2APeerKind.AGBoss,
      idempotencyRetention: hours(24),
    });
    expect(acceptRequestOf(callOf({ skill: "s", contextId: "c", taskId: "t" }))).toMatchObject({
      skill: "s",
      contextId: "c",
      taskId: "t",
    });
  });
});

describe("what an accepted answer is", () => {
  it("a message: the answer itself, or the stored one read back", () => {
    const stored = {
      kind: "message" as const,
      mesh: true,
      message: JSON.stringify(Message.toJSON(messageAnswer)),
    };

    const live = acceptedOf(stored, messageAnswer, true, "m-1");
    const replayed = acceptedOf(stored, undefined, false, "m-1");
    const fromTask = acceptedOf(stored, taskOf(), false, "m-1");

    expect(live).toEqual({
      taskId: undefined,
      contextId: "c-9",
      task: undefined,
      message: messageAnswer,
      isNew: true,
      messageId: "m-1",
      isMeshed: true,
      isRefused: false,
    });
    expect(live.message).toBe(messageAnswer);
    expect(replayed.message).toEqual(messageAnswer);
    expect(replayed.isNew).toBe(false);
    expect(fromTask.message).toEqual(messageAnswer);
  });

  it("a task: its ids, the task when this call got it", () => {
    const stored = { kind: "task" as const, taskId: "t-1", contextId: "c-1", mesh: false };
    const task = taskOf();

    expect(acceptedOf(stored, task, true, "m")).toEqual({
      taskId: "t-1",
      contextId: "c-1",
      task,
      message: undefined,
      isNew: true,
      messageId: "m",
      isMeshed: false,
      isRefused: false,
    });
    expect(acceptedOf(stored, undefined, false, "m").task).toBeUndefined();
    expect(acceptedOf(stored, messageAnswer, false, "m").task).toBeUndefined();
  });
});

describe("outside an execution: sent directly", () => {
  it("an AGBoss peer is sent again with the same messageId, waiting longer each time", async () => {
    const { client, sent } = clientAnswering(
      network(),
      new A2ANetworkError(new TypeError("x")),
      taskOf(),
    );
    const { clock, slept } = clockRecording();

    const accepted = await acceptedDirectly(callOf({ client, clock, peer: AGBOSS }));

    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(({ params }) => params.message?.messageId)).size).toBe(1);
    expect(accepted.messageId).toBe(sent[0]?.params.message?.messageId);
    expect(accepted.messageId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(accepted).toMatchObject({ taskId: "t-1", isNew: true });
    expect(slept).toEqual([250, 500]);
  });

  it("at most MAX_ACCEPT_ATTEMPTS sends, then the last error", async () => {
    const errors = [network(), network(), network(), network()];
    const { client, sent } = clientAnswering(...errors);

    await expect(acceptedDirectly(callOf({ client, peer: AGBOSS }))).rejects.toBe(errors[2]);
    expect(sent).toHaveLength(MAX_ACCEPT_ATTEMPTS);
  });

  it("a definite failure is never sent again; a foreign peer never sent again at all", async () => {
    const definite = new A2AError.Protocol({
      agent: "a",
      operation: A2AClientOperation.SendMessage,
      rpcCode: -32602,
      isNotExecuted: true,
    });
    const agboss = clientAnswering(definite, taskOf());
    const foreign = clientAnswering(network(), taskOf());

    await expect(acceptedDirectly(callOf({ client: agboss.client, peer: AGBOSS }))).rejects.toBe(
      definite,
    );
    await expect(acceptedDirectly(callOf({ client: foreign.client }))).rejects.toBeInstanceOf(
      A2AError.Protocol,
    );
    expect([agboss.sent.length, foreign.sent.length]).toEqual([1, 1]);
  });

  it("#1843: a peer that cannot be connected to is tried again; nothing went out, so the last failure says so", async () => {
    const back = clientAnswering(unconnected(), taskOf());
    const down = [unconnected(), unconnected(), unconnected()];
    const gone = clientAnswering(...down);

    const accepted = await acceptedDirectly(callOf({ client: back.client, peer: AGBOSS }));

    expect(accepted).toMatchObject({ taskId: "t-1", isNew: true });
    await expect(acceptedDirectly(callOf({ client: gone.client, peer: AGBOSS }))).rejects.toBe(
      down[2],
    );
    expect([back.sent.length, gone.sent.length]).toEqual([2, 3]);
  });

  it("#1843: a send of unknown outcome, then no connection: the call's error is the unknown one", async () => {
    const unknown = network();
    const { client, sent } = clientAnswering(unconnected(), unknown, unconnected());

    await expect(acceptedDirectly(callOf({ client, peer: AGBOSS }))).rejects.toBe(unknown);
    expect(sent).toHaveLength(3);
  });

  it("a signal that aborts during the wait ends the call with its reason, nothing sent again", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const { client, sent } = clientAnswering(network(), taskOf());
    const { clock } = clockRecording(() => {
      controller.abort(reason);
    });

    await expect(
      acceptedDirectly(callOf({ client, clock, peer: AGBOSS, signal: controller.signal })),
    ).rejects.toBe(reason);
    expect(sent).toHaveLength(1);
  });
});

/** A fake `Idempotency.sendOnce`: each `send` gives the next scripted outcome, or runs the call's `send`. */
function outboundCallsScripted(...steps: ("send" | OutboundCallSendStatus | Error)[]) {
  const seen: {
    readonly options: IdempotencySendOptions<AcceptRequest, AcceptResult>;
  }[] = [];
  const replayed: AcceptResult = {
    kind: "task",
    taskId: "t-replayed",
    contextId: "c-replayed",
    mesh: true,
  };
  const outboundCalls: AcceptRuntime["outboundCalls"] = {
    sendOnce: async (options) => {
      seen.push({ options });
      const step = steps.shift() ?? "send";
      if (step instanceof Error) throw step;
      const call: OutboundCall<AcceptRequest> = {
        idempotencyKey: `key-${options.name}`,
        shortKey: (length) => `key-${options.name}`.slice(0, length),
        request: options.request,
        attempt: 1,
        target: options.target,
        operation: options.operation ?? options.name,
        signal: new AbortController().signal,
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        traceHeaders: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      };
      const result = step === "send" ? await options.send(call) : replayed;
      const status = step === "send" ? OutboundCallSendStatus.Sent : step;
      const outcome: OutboundCallOutcome<AcceptResult> = {
        status,
        result,
        attempt: 1,
        idempotencyKey: `key-${options.name}`,
      };
      return outcome;
    },
  };
  return { outboundCalls, seen };
}

const runtimeOf = (
  outboundCalls: AcceptRuntime["outboundCalls"],
  frame: object = {},
): AcceptRuntime => ({
  outboundCalls,
  tenantId: "acme",
  frame,
});

describe("inside an execution: through Idempotency.sendOnce", () => {
  it("one call named by the client, its request, its hooks and its trust", async () => {
    const { outboundCalls, seen } = outboundCallsScripted("send");
    const { client, sent } = clientAnswering(taskOf());

    const accepted = await acceptedThrough(
      callOf({ client, peer: AGBOSS }),
      runtimeOf(outboundCalls),
    );

    expect(seen[0]?.options.name).toBe("a2a.desk-a2a-agent");
    expect(seen[0]?.options.onUnknown).toBe("hold");
    expect("costPerCall" in (seen[0]?.options ?? {})).toBe(false);
    expect(seen[0] === undefined ? undefined : pricePolicyOf(seen[0].options)).toBeUndefined();
    expect(seen[0]?.options).toMatchObject({
      target: "desk-a2a-agent",
      operation: "SendMessage",
      request: acceptRequestOf(callOf({ peer: AGBOSS })),
      recovery: { kind: "lookup-within", keyTtl: hours(24) },
    });
    expect(seen[0]?.options.isDefiniteFailure).toBe(isDefiniteSendFailure);
    expect(sent[0]?.params.message?.messageId).toBe(messageIdOf("acme", "key-a2a.desk-a2a-agent"));
    expect(accepted).toMatchObject({
      taskId: "t-1",
      isNew: true,
      messageId: messageIdOf("acme", "key-a2a.desk-a2a-agent"),
    });
    expect(accepted.task).toEqual(taskOf());
  });

  it("attaches costPerCall and its price policy, marking only { refused: true } objects as uncharged", async () => {
    const { outboundCalls, seen } = outboundCallsScripted("send");
    await acceptedThrough(
      callOf({ client: clientAnswering(taskOf()).client, peer: AGBOSS, costPerCall: usd(0.5) }),
      runtimeOf(outboundCalls),
    );
    const options = seen[0]?.options;
    expect(options?.costPerCall).toBe(usd(0.5));
    const check = (options === undefined ? undefined : pricePolicyOf(options))?.isUncharged;
    expect(
      [{ refused: true }, { refused: false }, {}, null, "refused", undefined].map((v) =>
        check?.(v),
      ),
    ).toEqual([true, false, false, false, false, false]);
  });

  it("an intent is kept for a week, or twice the peer's dedupe window; one attempt is bound by half the window, two minutes at most", async () => {
    const boundsOf = async (peer: A2ARemotePeer) => {
      const { outboundCalls, seen } = outboundCallsScripted("send");
      await acceptedThrough(
        callOf({ client: clientAnswering(taskOf()).client, peer }),
        runtimeOf(outboundCalls),
      );
      return { timeout: seen[0]?.options.timeout, ttl: seen[0]?.options.ttl };
    };

    expect(await boundsOf(AGBOSS)).toEqual({ timeout: minutes(2), ttl: hours(168) });
    expect(await boundsOf({ ...AGBOSS, idempotencyRetention: seconds(30) })).toEqual({
      timeout: seconds(15),
      ttl: hours(168),
    });
    expect(await boundsOf({ ...AGBOSS, idempotencyRetention: hours(24 * 100) })).toEqual({
      timeout: minutes(2),
      ttl: hours(24 * 200),
    });
    expect(await boundsOf(FOREIGN)).toEqual({ timeout: minutes(1), ttl: hours(168) });
  });

  it("a reply is its own call; reconcile asks the agent through the call", async () => {
    const { outboundCalls, seen } = outboundCallsScripted("send");
    const reply = { ...messageAnswer, messageId: messageIdOf("acme", "key-pending") };
    const getTask = () => Promise.resolve({ ...taskOf(), history: [reply] });
    const client: AcceptCall["client"] = { ...clientAnswering(taskOf()).client, getTask };
    const call = callOf({ client, taskId: "t-1" });

    await acceptedThrough(call, runtimeOf(outboundCalls));

    expect(seen[0]?.options).toMatchObject({
      operation: "SendMessage (reply)",
      recovery: { kind: "permanent-lookup", keyTtl: undefined },
    });
    expect(seen[0]?.options.name).toBe("a2a.desk-a2a-agent.reply");
    const lookup = {
      idempotencyKey: "key-pending",
      shortKey: (length: number) => "key-pending".slice(0, length),
      storedRequest: JSON.stringify(acceptRequestOf(call)),
      attempt: 1,
      attemptStartedAt: undefined,
      keyAge: undefined,
      target: "desk-a2a-agent",
      operation: "SendMessage (reply)",
      signal: new AbortController().signal,
    };
    await expect(
      Promise.resolve(
        (seen[0]?.options.recovery as LookupRecovery<AcceptResult>).reconcile(lookup),
      ),
    ).resolves.toMatchObject({
      verdict: "completed",
    });
  });

  it("sent or reconciled is new; replayed or joined is not", async () => {
    for (const [status, isNew] of [
      [OutboundCallSendStatus.Reconciled, true],
      [OutboundCallSendStatus.Replayed, false],
      [OutboundCallSendStatus.Joined, false],
    ] as const) {
      const { outboundCalls } = outboundCallsScripted(status);
      const accepted = await acceptedThrough(callOf(), runtimeOf(outboundCalls));
      expect([accepted.isNew, accepted.taskId, accepted.task]).toEqual([
        isNew,
        "t-replayed",
        undefined,
      ]);
    }
  });

  it("an ambiguous send is asked again: twice more for an AGBoss peer, once for a foreign one", async () => {
    const agboss = outboundCallsScripted(network(), network(), network(), "send");
    const foreign = outboundCallsScripted(network(), network(), "send");
    const definite = outboundCallsScripted(new Error("OutboundCallError.Unreconciled"), "send");

    await expect(
      acceptedThrough(callOf({ peer: AGBOSS }), runtimeOf(agboss.outboundCalls)),
    ).rejects.toBeInstanceOf(A2AError.Protocol);
    await expect(
      acceptedThrough(callOf(), runtimeOf(foreign.outboundCalls)),
    ).rejects.toBeInstanceOf(A2AError.Protocol);
    await expect(acceptedThrough(callOf(), runtimeOf(definite.outboundCalls))).rejects.toThrow(
      "OutboundCallError.Unreconciled",
    );
    expect([agboss.seen.length, foreign.seen.length, definite.seen.length]).toEqual([3, 2, 1]);
    expect(agboss.seen.map(({ options }) => options.name)).toEqual(
      Array(3).fill("a2a.desk-a2a-agent"),
    );
  });

  it("#1843: no connection is tried again, after an earlier unknown send too; a send never made for another reason is not", async () => {
    const afterUnknown = unreconciledError({
      call: "a2a.desk-a2a-agent",
      target: "desk-a2a-agent",
      operation: "SendMessage",
      idempotencyKey: "key-1",
      reason: "earlier-attempt.unknown",
      detail: "an earlier send is unknown",
      cause: unconnected(),
    });
    const refusedAfterUnknown = unreconciledError({
      call: "a2a.desk-a2a-agent",
      target: "desk-a2a-agent",
      operation: "SendMessage",
      idempotencyKey: "key-1",
      reason: "earlier-attempt.unknown",
      detail: "an earlier send is unknown",
      cause: new Error("refused"),
    });
    const noHeaders = new A2AError.Unavailable({
      agent: "desk-a2a-agent",
      operation: A2AClientOperation.SendMessage,
      sent: false,
      cause: new Error("no token"),
    });
    const scripts = [
      outboundCallsScripted(unconnected(), "send"),
      outboundCallsScripted(network(), afterUnknown, "send"),
      outboundCallsScripted(refusedAfterUnknown, "send"),
      outboundCallsScripted(noHeaders, "send"),
    ];

    const ends = await Promise.allSettled(
      scripts.map(({ outboundCalls }) =>
        acceptedThrough(callOf({ peer: AGBOSS }), runtimeOf(outboundCalls)),
      ),
    );

    expect(
      ends.map((end) => (end.status === "rejected" ? (end.reason as unknown) : end.status)),
    ).toEqual(["fulfilled", "fulfilled", refusedAfterUnknown, noHeaders]);
    expect(scripts.map(({ seen }) => seen.length)).toEqual([2, 3, 1, 1]);
  });

  it("a step's second call with another message needs its own key; the same one again is a retry", async () => {
    const frame = {};
    const { outboundCalls } = outboundCallsScripted("send", "send", "send");
    const first = callOf({
      skill: "ask",
      client: clientAnswering(taskOf(), taskOf(), taskOf()).client,
    });

    await acceptedThrough(first, runtimeOf(outboundCalls, frame));
    await acceptedThrough(first, runtimeOf(outboundCalls, frame));
    const other = acceptedThrough({ ...first, parts: [] }, runtimeOf(outboundCalls, frame));
    const keyed = acceptedThrough(
      { ...first, parts: [], key: "second" },
      runtimeOf(outboundCalls, frame),
    );

    await expect(other).rejects.toBeInstanceOf(A2AError.Contract);
    await expect(other).rejects.toMatchObject({
      rule: A2AContractRule.RepeatedCall,
      skill: "ask",
      agent: "desk-a2a-agent",
    });
    await expect(keyed).resolves.toMatchObject({ taskId: "t-1" });
    expect(() => {
      claimCallName({}, "n", callOf(), acceptRequestOf(callOf()));
    }).not.toThrow();
    const noSkill = {};
    claimCallName(noSkill, "n", callOf(), acceptRequestOf(callOf()));
    expect(() => {
      claimCallName(noSkill, "n", callOf(), acceptRequestOf(callOf({ contextId: "x" })));
    }).toThrow(expect.objectContaining({ skill: "", differences: [] }));
  });
});

describe("accept: which way a message goes", () => {
  it("in a frame of no composed application (a unit runner's): refused, nothing sent", async () => {
    const agent = new SdkAgent({ script: scripts.completeWith({ data: { text: "ok" } }) });

    @A2AAgent({
      name: "unit-a2a-agent",
      url: AGENT_URL,
      input: WorkflowStartTextDto,
      output: PlainReplyDto,
    })
    class UnitA2AAgent extends A2AClient<WorkflowStartTextDto, PlainReplyDto> {
      constructor() {
        super({ fetcher: agent.fetcher });
      }
    }

    @Tool({
      name: "unit-ask-tool",
      description: "Asks the agent",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      input: WorkflowStartTextDto,
      output: PlainReplyDto,
      deps: [UnitA2AAgent],
    })
    class UnitAskTool {
      constructor(private readonly peer: UnitA2AAgent) {}

      execute(input: WorkflowStartTextDto): Promise<PlainReplyDto> {
        return this.peer.execute(input);
      }
    }

    const run = testUnit(UnitAskTool)({ text: "hi" });

    // a step of no application has no Idempotency to record into: refused, never sent unrecorded
    await expect(run).rejects.toThrow(/\[a2a\.outside-application\] unit-a2a-agent/u);
    expect(agent.count("SendMessage")).toBe(0);
  });
});

describe("a2a-repeat, a2a-wire-errors, and a2a-transport edge pins", () => {
  it("mayRepeatA2A allows all safe JSON-RPC methods and exact cancel/subscribe paths only", () => {
    for (const method of ["GetExtendedAgentCard", "ListTasks", "SubscribeToTask"]) {
      expect(
        mayRepeatA2A(
          { url: "http://a.test/a2a", method: "POST", body: JSON.stringify({ method }) },
          undefined,
        ),
      ).toBe(true);
    }
    expect(
      mayRepeatA2A(
        { url: "http://a.test/tasks/t1:cancel", method: "POST", body: undefined },
        undefined,
      ),
    ).toBe(true);
    expect(
      mayRepeatA2A(
        { url: "http://a.test/tasks/t1:cancel/extra", method: "POST", body: undefined },
        undefined,
      ),
    ).toBe(false);
    expect(
      mayRepeatA2A(
        { url: "http://a.test/tasks/t1:cancel?a=1", method: "POST", body: undefined },
        undefined,
      ),
    ).toBe(false);
    expect(
      mayRepeatA2A(
        { url: "http://a.test/tasks/t1:cancel#h", method: "POST", body: undefined },
        undefined,
      ),
    ).toBe(false);
    expect(
      mayRepeatA2A(
        { url: "http://a.test/tasks/t1:cancel", method: "POST", body: new Uint8Array([1]) },
        undefined,
      ),
    ).toBe(true);
    expect(
      mayRepeatA2A(
        {
          url: "http://a.test/a2a",
          method: "POST",
          body: Object.assign(new Blob([]), {
            toString: () => '{"method":"GetTask"}',
          }),
        },
        undefined,
      ),
    ).toBe(false);
  });

  it("mayRepeatA2A inside a watched call requires both an AGBoss peer and a mesh signature", async () => {
    const req = { url: "http://a.test/tasks/t1:cancel", method: "POST", body: "{}" };
    await withAnswerWatch(
      true,
      () => {
        expect(mayRepeatA2A(req, "peer")).toBe(false);
        return Promise.resolve();
      },
      (e) => e,
    );
    await withAnswerWatch(
      false,
      () => {
        expect(mayRepeatA2A(req, undefined)).toBe(false);
        return Promise.resolve();
      },
      (e) => e,
    );
  });

  it("isUnconnected returns false when sent is true or error is not Unavailable", () => {
    const sentTrue = new A2AError.Unavailable({
      agent: "a",
      operation: A2AClientOperation.SendMessage,
      sent: true,
      cause: new A2ANetworkError(new TypeError("reset")),
    });
    expect(isUnconnected(sentTrue)).toBe(false);
    expect(isUnconnected(new A2ANetworkError(new TypeError("reset")))).toBe(false);
    expect(isUnconnected(unconnected())).toBe(true);
  });

  it("wireFetchOf throws signal.reason when aborted, A2ANetworkError when not, and refuses unsigned non-safe requests", async () => {
    const reason = new Error("caller aborted");
    const wireAborted = wireFetchOf(
      () => Promise.reject(new Error("wire")),
      () => Promise.resolve({}),
      originPolicyOf("a", "http://a.test/a2a"),
    );
    await expect(
      wireAborted("http://a.test/a2a", {
        method: "POST",
        body: "{}",
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
    await expect(
      wireAborted("http://a.test/a2a", {
        method: "POST",
        body: "{}",
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(A2ANetworkError);

    const caught = await withAnswerWatch(
      true,
      () => wireAborted("http://a.test/a2a", { method: "POST", body: '{"method":"SendMessage"}' }),
      (e) => e,
    ).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(A2ANotSentError);
    expect(((caught as A2ANotSentError).cause as Error).message).toBe(
      "it leaves only signed, and it could not be signed",
    );
  });
});
