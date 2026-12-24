/**
 * #1763: what a kept record and an operator's read show of an outbound call's request and result — the `sensitive`
 * fields of the calling workflow's DTOs and of its A2A peer's contract hidden, inside a message's parts too, then the
 * workflow's policies; a workflow or an agent the application does not know hides more, never less.
 */
import { describe, expect, it, vi } from "vitest";
import { keptCallOf, operatorCallOf } from "../../src/app/outbound-call-masks.js";
import { maskedRecordOf } from "../../src/app/history-masked.js";
import { HIDDEN_TEXT } from "../../src/pii/sensitive-names.js";
import type { TreeDeps } from "../../src/app/record-masks.js";
import { File, FileDto, Integer, Nested, Text } from "../../src/dto/index.js";
import type { DtoClass } from "../../src/dto/types.js";
import { OutboundCallStatus, PiiAction, Tool } from "../../src/index.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import type { Class } from "../../src/components/injection.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import { rememberPeerDtos, type PeerContract } from "../../src/pii/record-dtos.js";
import { asFixture } from "../helpers/as-fixture.js";

const CARD = "4111-1111-1111-1111";
const PIN = "pin-9731";
const HIDDEN = "<hidden: no contract of this A2A agent>";
const HIDDEN_FAILURE = "<hidden: it may quote a sensitive field>";

class CardAskDto {
  @Text({ prompt: "what to charge" })
  text!: string;

  @Text({ prompt: "the card number", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

class PlainDto {
  @Text({ prompt: "a note" })
  note!: string;
}

class CardReplyDto {
  @Text({ prompt: "the card's pin", sensitive: PiiAction.mask() })
  pin!: string;
}

/** A message whose very text is sensitive: sent as a text part. */
class SecretTextDto {
  @Text({ prompt: "a secret text", sensitive: PiiAction.mask() })
  text!: string;
}

/** An order whose amount a policy may have rewritten into a text. */
class PaidOrderDto {
  @Integer({ prompt: "the amount" })
  amount!: number;

  @Nested(CardReplyDto, { prompt: "the card's secret" })
  secret!: CardReplyDto;

  @Text({ prompt: "the iban", sensitive: PiiAction.mask({ keepLast: 4 }) })
  iban!: string;
}

/** The same field name as `PaidOrderDto`'s, hidden whole. */
class RefundDto {
  @Text({ prompt: "the iban", sensitive: PiiAction.mask() })
  iban!: string;
}

class PhotoDto {
  @File({ prompt: "a photo" })
  photo!: FileDto;
}

@Tool({
  name: "look-up-tool",
  description: "Looks a card up",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: CardAskDto,
  output: CardReplyDto,
})
class LookUpTool {
  execute(): Promise<CardReplyDto> {
    return Promise.resolve({ pin: PIN });
  }
}

/** A mask of one word, as a policy's would be. */
const wordMask = (word: string): ObservabilityMask => {
  const masked = (value: unknown): unknown =>
    typeof value === "string" ? value.replaceAll(word, "<word>") : value;
  return {
    value: (value) => Promise.resolve(masked(value)),
    text: (text) => String(masked(text)),
    traceData: (data) => Promise.resolve(masked(data)),
  };
};

const workflowOf = (
  name: string,
  parts: {
    readonly dtos?: readonly DtoClass[];
    readonly peers?: readonly PeerContract[];
    readonly word?: string;
    readonly tools?: readonly Class[];
    readonly contexts?: readonly [DtoClass];
  } = {},
): TreeDeps => {
  const graph = {
    type: Object,
    nodes: new Map(
      parts.tools === undefined
        ? []
        : [
            [
              "agent",
              { declaration: { kind: ComponentKind.Agent, options: { tools: parts.tools } } },
            ],
          ],
    ),
    dtos: new Map((parts.dtos ?? []).map((dto) => [dto.name, dto])),
  };
  if (parts.peers !== undefined) rememberPeerDtos(graph, parts.peers);
  return asFixture<TreeDeps>({
    config: { name },
    graph,
    ...(parts.contexts === undefined
      ? {}
      : { contexts: { tenantContext: parts.contexts[0], executionContext: PhotoDto } }),
    ...(parts.word === undefined
      ? {}
      : { pii: { observability: wordMask(parts.word), fieldKey: "field-key" } }),
  });
};

const PEER = { agent: "desk-agent", input: CardAskDto, output: CardReplyDto };

const callOf = (overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord => ({
  tenantId: "default",
  name: "charge",
  rootExecutionId: "execution-1",
  executionId: "execution-1",
  workflow: "desk-workflow",
  target: "payments",
  operation: "charge",
  idempotencyKey: "wire-key",
  request: "{}",
  attempt: 1,
  attemptOwner: "owner-1",
  step: { nodeId: "charge-action", visitNumber: 1 },
  status: OutboundCallStatus.Pending,
  token: 1,
  leaseExecutionId: "execution-1",
  recordedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const accept = (parts: readonly unknown[], result?: object): OutboundCallRecord =>
  callOf({
    name: "a2a.desk-agent.charge",
    target: "desk-agent",
    operation: "SendMessage",
    request: JSON.stringify({ agent: "desk-agent", taskId: null, parts: JSON.stringify(parts) }),
    ...(result === undefined ? {} : { result: JSON.stringify(result) }),
  });

const partsShown = (call: OutboundCallRecord): unknown =>
  JSON.parse((JSON.parse(call.request) as { parts: string }).parts);

describe("#1763: an A2A call as it is kept", () => {
  const kept = keptCallOf([workflowOf("desk-workflow", { peers: [PEER] })]);

  it("hides its agent's sensitive fields in the request's data part and in the answer's message", () => {
    const shown = kept(
      accept([{ data: { text: "charge", cardNumber: CARD }, mediaType: "application/json" }], {
        kind: "message",
        mesh: false,
        message: JSON.stringify({ messageId: "m", parts: [{ data: { pin: PIN } }] }),
      }),
    );

    expect(partsShown(shown)).toEqual([
      { data: { text: "charge", cardNumber: "<card-number>" }, mediaType: "application/json" },
    ]);
    expect(JSON.parse(shown.request)).toMatchObject({ agent: "desk-agent", taskId: null });
    const result = JSON.parse(shown.result ?? "") as { message: string };
    expect(result).toMatchObject({ kind: "message", mesh: false });
    expect(JSON.parse(result.message)).toEqual({
      messageId: "m",
      parts: [{ data: { pin: "<pin>" } }],
    });
  });

  it("hides a field by its name in a part that is not the whole DTO (its files are parts of their own)", () => {
    const shown = kept(accept([{ data: { cardNumber: CARD } }, { raw: { sha256: "ab" } }, "odd"]));

    expect(partsShown(shown)).toEqual([
      { data: { cardNumber: "<card-number>" } },
      { raw: { sha256: "ab" } },
      "odd",
    ]);
  });

  it("hides a text part whose DTO marks its text", () => {
    const peers = [{ agent: "desk-agent", input: SecretTextDto }];
    const of = keptCallOf([workflowOf("desk-workflow", { peers })]);

    expect(partsShown(of(accept([{ text: CARD, mediaType: "text/plain" }])))).toEqual([
      // the name is in the media type too: hidden with it, like any text that has the name in it
      { text: "<text>", mediaType: HIDDEN_TEXT },
    ]);
    expect(partsShown(kept(accept([{ text: "hello" }])))).toEqual([{ text: "hello" }]);
  });

  it("keeps a task's ids as they are", () => {
    const result = { kind: "task", taskId: "task-1", contextId: "context-1", mesh: false };

    expect(JSON.parse(kept(accept([], result)).result ?? "")).toEqual(result);
  });

  it("hides the message whole for an agent no contract names, and for a message it cannot read", () => {
    const stranger = keptCallOf([workflowOf("desk-workflow", { peers: [] })]);
    const result = {
      kind: "message",
      message: JSON.stringify({ parts: [{ data: { pin: PIN } }] }),
    };
    const shown = stranger(accept([{ data: { cardNumber: CARD } }], result));

    expect(JSON.parse(shown.request)).toMatchObject({ agent: "desk-agent", parts: HIDDEN });
    expect(JSON.parse(shown.result ?? "")).toEqual({ kind: "message", message: HIDDEN });
    for (const message of [`{"pin":"${PIN}"}`, PIN, 7])
      expect(JSON.parse(kept(accept([], { kind: "message", message })).result ?? "")).toEqual({
        kind: "message",
        message: HIDDEN,
      });
  });
});

describe("#1763: any other call as it is kept", () => {
  const kept = keptCallOf([workflowOf("desk-workflow", { dtos: [CardAskDto] })]);

  it("hides the sensitive fields of the workflow's DTOs at any depth, and leaves the rest", () => {
    const payer = { text: "charge", cardNumber: CARD };
    const shown = kept(
      callOf({ request: JSON.stringify({ id: 7, items: [payer] }), result: JSON.stringify(payer) }),
    );

    expect(JSON.parse(shown.request)).toEqual({
      id: 7,
      items: [{ text: "charge", cardNumber: "<card-number>" }],
    });
    expect(JSON.parse(shown.result ?? "")).toEqual({ text: "charge", cardNumber: "<card-number>" });
  });

  it("an erased call's empty request stays, a pending call has no result, a business key only its handle", () => {
    const shown = kept(
      callOf({ request: "", businessKey: "digest", fingerprint: "print", businessKeyHash: "abc" }),
    );

    expect(shown.request).toBe("");
    expect(shown).not.toHaveProperty("result");
    expect(shown).not.toHaveProperty("businessKey");
    expect(shown).not.toHaveProperty("fingerprint");
    expect(shown.businessKeyHash).toBe("abc");
  });

  it("a call named like an agent's but sent elsewhere is no A2A call", () => {
    const request = JSON.stringify({ parts: "[]" });

    expect(kept(callOf({ name: "a2a.desk-agents", target: "desk-agent", request })).request).toBe(
      request,
    );
  });
});

describe("#1763: a value that is not, strictly, one of the DTOs", () => {
  const kept = keptCallOf([workflowOf("desk-workflow", { dtos: [PaidOrderDto] })]);
  const shownOf = (request: unknown, by = kept): unknown =>
    JSON.parse(by(callOf({ request: JSON.stringify(request) })).request);

  it.each([
    [
      "a field a policy has already rewritten",
      { amount: "<amount>", secret: { pin: PIN }, iban: "IL62-0108-0000-1234" },
      { amount: "<amount>", secret: { pin: "<pin>" }, iban: "•••• 1234" },
    ],
    ["a missing field", { iban: "IL62-0108-0000-1234" }, { iban: "•••• 1234" }],
    ["a field of its own", { id: 7, pin: PIN }, { id: 7, pin: "<pin>" }],
    ["a sensitive field that holds an object", { pin: { digits: PIN } }, { pin: "<pin>" }],
    ["no value", { pin: null, id: 7 }, { pin: null, id: 7 }],
  ])("%s: its sensitive fields are hidden by their names", (_, request, shown) => {
    expect(shownOf({ orders: [request] })).toEqual({ orders: [shown] });
  });

  it("a name two DTOs hide differently is hidden by the stronger, whichever is first", () => {
    for (const dtos of [
      [PaidOrderDto, RefundDto],
      [RefundDto, PaidOrderDto],
    ])
      expect(
        shownOf({ iban: "1234" }, keptCallOf([workflowOf("desk-workflow", { dtos })])),
      ).toEqual({ iban: "<iban>" });
  });

  it("the fields of its agents' tools and of its contexts count too", () => {
    const workflow = workflowOf("desk-workflow", { tools: [LookUpTool], contexts: [RefundDto] });

    expect(
      shownOf({ cardNumber: CARD, pin: PIN, iban: "1234", id: 7 }, keptCallOf([workflow])),
    ).toEqual({ cardNumber: "<card-number>", pin: "<pin>", iban: "<iban>", id: 7 });
  });

  it("an A2A message's other members and a part that does not fit its contract too", () => {
    const of = keptCallOf([workflowOf("desk-workflow", { peers: [PEER], dtos: [PaidOrderDto] })]);
    const message = { metadata: { pin: PIN }, parts: [{ data: { card: { cardNumber: CARD } } }] };
    const shown = of(accept([{ data: { pin: PIN } }], { message: JSON.stringify(message) }));

    expect(partsShown(shown)).toEqual([{ data: { pin: "<pin>" } }]);
    expect(JSON.parse((JSON.parse(shown.result ?? "") as { message: string }).message)).toEqual({
      metadata: { pin: "<pin>" },
      parts: [{ data: { card: { cardNumber: "<card-number>" } } }],
    });
  });
});

describe("#1763: the text of a failed call's error", () => {
  const failure = { name: "PaymentError", code: "payments.refused", message: `no such ${CARD}` };
  const failed = (parts: Partial<OutboundCallRecord> = {}) =>
    callOf({ status: OutboundCallStatus.Failed, failure, ...parts });
  const hidden = { ...failure, message: HIDDEN_FAILURE };

  it("is hidden where the request holds a sensitive field, at any depth, its name and code kept", async () => {
    const roots = [workflowOf("desk-workflow", { dtos: [CardAskDto] })];

    for (const asked of [{ cardNumber: CARD }, { order: [{ payer: { cardNumber: 7 } }] }]) {
      const call = failed({ request: JSON.stringify(asked) });
      expect(keptCallOf(roots)(call).failure).toEqual(hidden);
      expect((await operatorCallOf(roots)(call)).failure).toEqual(hidden);
    }
  });

  it("of an A2A call is hidden where its message holds such a field, or its contract declares one", () => {
    const given = failed(accept([{ data: { cardNumber: CARD } }]));
    const asked = failed(accept([{ data: { note: "x" } }]));
    const plain = [{ agent: "desk-agent", input: PlainDto }];
    const typed = [{ agent: "desk-agent", input: PlainDto, output: CardReplyDto }];
    const shownBy = (peers: readonly PeerContract[], call: OutboundCallRecord) =>
      keptCallOf([workflowOf("desk-workflow", { dtos: [CardAskDto], peers })])(call).failure;

    expect(shownBy(plain, given)).toEqual(hidden);
    expect(shownBy(plain, asked)).toEqual(failure);
    expect(shownBy(typed, asked)).toEqual(hidden);
  });

  it("is hidden for an A2A agent no contract names", () => {
    const of = keptCallOf([workflowOf("desk-workflow", { peers: [] })]);

    expect(
      of({ ...accept([]), ...failed({ target: "desk-agent" }), name: "a2a.desk-agent" }),
    ).toMatchObject({
      failure: hidden,
    });
  });

  it("is hidden where it names a sensitive field itself, or the call's result holds one", async () => {
    const roots = [workflowOf("desk-workflow", { dtos: [CardAskDto, CardReplyDto] })];
    const naming = { ...failure, message: `bad cardNumber: ${CARD}` };
    const quoting = { ...failure, message: `answered ${PIN}` };

    for (const call of [
      failed({ failure: naming }),
      failed({ failure: { ...failure, message: JSON.stringify({ card_number: CARD }) } }),
      failed({ failure: quoting, result: JSON.stringify({ order: [{ pin: PIN }] }) }),
    ]) {
      expect(keptCallOf(roots)(call).failure).toEqual(hidden);
      expect((await operatorCallOf(roots)(call)).failure).toEqual(hidden);
    }
    expect(keptCallOf(roots)(failed({ result: '{"id":7}' })).failure).toEqual(failure);
  });

  it("is masked by the policies where the request holds no sensitive field; a file is none", async () => {
    const roots = [workflowOf("desk-workflow", { dtos: [PhotoDto], word: "such" })];

    expect(keptCallOf(roots)(failed()).failure).toEqual(failure);
    expect((await operatorCallOf(roots)(failed())).failure).toEqual({
      ...failure,
      message: `no <word> ${CARD}`,
    });
  });

  it("an erased one stays empty, a call that did not fail has none", async () => {
    const roots = [workflowOf("desk-workflow", { dtos: [CardAskDto] })];
    const erased = { ...failure, message: "" };
    const call = failed({ failure: erased, request: JSON.stringify({ cardNumber: CARD }) });

    expect((await operatorCallOf(roots)(call)).failure).toEqual(erased);
    expect(await operatorCallOf(roots)(callOf())).not.toHaveProperty("failure");
  });
});

describe("#1763: whose DTOs and policies an operator's read goes by", () => {
  const roots = [
    workflowOf("desk-workflow", { peers: [PEER], word: "alpha" }),
    workflowOf("other-workflow", { dtos: [CardReplyDto], word: "beta" }),
  ];

  it("the calling workflow's, over its request and its result; its ids stay", async () => {
    const shown = await operatorCallOf(roots)(
      callOf({ request: '"alpha beta"', result: '"beta alpha"', target: "alpha" }),
    );

    expect(shown).toMatchObject({
      request: '"<word> beta"',
      result: '"beta <word>"',
      target: "alpha",
    });
  });

  it("every workflow's for one the application does not list any more", async () => {
    const gone = callOf({
      workflow: "gone-workflow",
      request: JSON.stringify({ note: "alpha beta", reply: { pin: PIN } }),
    });
    const shown = await operatorCallOf(roots)(gone);

    expect(JSON.parse(shown.request)).toEqual({ note: "<word> <word>", reply: { pin: "<pin>" } });
    expect(shown).not.toHaveProperty("result");
    // its A2A call by the one contract that names its agent, not hidden whole for the others
    const accepted = { ...accept([{ data: { cardNumber: CARD } }]), workflow: "gone-workflow" };
    expect(partsShown(await operatorCallOf(roots)(accepted))).toEqual([
      { data: { cardNumber: "<card-number>" } },
    ]);
  });

  it("a workflow with no policy at all still hides its fields", async () => {
    const plain = workflowOf("desk-workflow", { dtos: [CardReplyDto] });
    const shown = await operatorCallOf([plain])(callOf({ request: JSON.stringify({ pin: PIN }) }));

    expect(JSON.parse(shown.request)).toEqual({ pin: "<pin>" });
  });
});

describe("#1763: a history record whose calls no key opens", () => {
  const recordWith = (read: () => Promise<unknown>) => {
    const warn = vi.fn();
    const deps = { ...workflowOf("desk-workflow"), log: { warn } };
    const keeper = {
      answers: { findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
      outboundCalls: { findAllByTenantIdAndRootExecutionId: read },
    };
    const record = { tenantId: "default", executionId: "execution-1", children: [], pauses: [] };
    return { warn, saved: maskedRecordOf(deps as never, keeper as never, record as never) };
  };

  it("is kept without them, marked so, said in the log", async () => {
    const { warn, saved } = recordWith(() =>
      Promise.resolve([callOf(), callOf({ unreadable: true })]),
    );

    expect(await saved).toMatchObject({
      executionId: "execution-1",
      outboundCallsUnreadable: true,
    });
    expect(await saved).not.toHaveProperty("outboundCalls");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "execution-history.failed",
      expect.stringContaining("kept without its outbound calls"),
      { executionId: "execution-1", tenantId: "default" },
    );
  });

  it("any other failure of the store is the record's own", async () => {
    const { warn, saved } = recordWith(() => Promise.reject(new Error("the store is down")));

    await expect(saved).rejects.toThrow("the store is down");
    expect(warn).not.toHaveBeenCalled();
  });
});
