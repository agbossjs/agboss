/**
 * Review 0.1.4 H4: what a provider was billed before it failed is recorded under it when the chain goes on — the call
 * streamed or not, another provider answering after it or none.
 */
import { describe, expect, it } from "vitest";
import { chargedCall } from "../../src/finops/charged-call.js";
import { ZERO_USAGE, recordUsage, type UsageRecord } from "../../src/finops/usage.js";
import { AIMessage, AIMessageChunk, HumanMessage } from "../../src/langchain-adapter/messages.js";
import {
  BaseChatModel,
  ChatGenerationChunk,
  type ChatResult,
} from "../../src/langchain-adapter/models.js";
import { ModelCallError } from "../../src/models/circuit-breaker.js";
import { EventStreamError } from "../../src/models/calls/event-stream-guard.js";
import { STREAM_DISCARD_EVENT } from "../../src/models/stream-discard.js";
import { FallbackChatModel } from "../../src/models/fallback-chat-model.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { withPartialSpend } from "../../src/models/transport/stream-partial.js";
import { usd } from "../../src/units/index.js";

const settings = {
  model: "one/m",
  modelProvider: "one",
  price: { inputPerMillion: usd(1), outputPerMillion: usd(1) },
};
const messages = [new HumanMessage("hi")];

/** A failure of the provider's own, after it was billed `inputTokens`. */
const billedFailure = (inputTokens: number, error?: Error): Error =>
  withPartialSpend(error ?? new ModelProviderFailureError({ failure: ModelFailure.NetworkError }), {
    usage: { ...ZERO_USAGE, inputTokens },
  });

class Provider extends BaseChatModel {
  constructor(private readonly answer: () => AIMessage) {
    super({});
  }
  _llmType() {
    return "fake";
  }
  async _generate(): Promise<ChatResult> {
    await Promise.resolve();
    const message = this.answer();
    return { generations: [{ text: message.text, message }] };
  }
}

/** A provider whose stream tells `text`, then fails with `failure`. */
class CutStream extends Provider {
  asked = 0;
  constructor(
    private readonly text: string,
    private readonly failure: Error,
  ) {
    super(() => new AIMessage("never"));
  }
  override async *_streamResponseChunks(): AsyncGenerator<ChatGenerationChunk> {
    this.asked += 1;
    if (this.text !== "")
      yield new ChatGenerationChunk({
        message: new AIMessageChunk(this.text),
        text: this.text,
      });
    yield await Promise.reject<ChatGenerationChunk>(this.failure);
  }
}

/** A provider whose stream fails before any text of it came. */
class SilentStream extends Provider {
  override async *_streamResponseChunks(): AsyncGenerator<ChatGenerationChunk> {
    const open = new ModelCallError({
      code: "model.circuit-open",
      provider: "one",
      message: "open",
    });
    yield await Promise.reject<ChatGenerationChunk>(billedFailure(900, open));
  }
}

const failing = (inputTokens: number) =>
  new Provider(() => {
    throw billedFailure(inputTokens);
  });
const answering = new Provider(
  () =>
    new AIMessage({
      content: "ok",
      usage_metadata: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    }),
);

async function charged(primary: BaseChatModel, hops: readonly BaseChatModel[], isStreamed = false) {
  const records: UsageRecord[] = [];
  const chain = new FallbackChatModel({
    primary,
    hops: hops.map((model, index) => ({
      chatModel: () => model,
      model: `hop-${String(index)}/m`,
      provider: `hop-${String(index)}`,
      cost: undefined,
    })),
  });
  const sink = (given: readonly UsageRecord[]) => records.push(...given);
  const spec = { caller: "judge:q", settings, sent: "hi", sink };
  const error: unknown = await chargedCall(spec, async (callbacks) => {
    if (!isStreamed) return chain.invoke(messages, { callbacks });
    let whole: AIMessage | undefined;
    for await (const chunk of await chain.stream(messages, { callbacks })) whole = chunk;
    if (whole === undefined) throw new Error("no answer");
    return whole;
  }).then(
    (answer) => {
      records.push(recordUsage("judge:q", settings, answer));
      return undefined;
    },
    (failure: unknown) => failure,
  );
  return {
    error,
    shares: records.map((record) => [record.provider, record.model, record.inputTokens]),
  };
}

describe("review 0.1.4 H4: the shares of a fallback chain", () => {
  it("each provider that was billed and failed is recorded beside the one that answered", async () => {
    const { error, shares } = await charged(failing(900), [failing(50), answering]);

    expect(error).toBeUndefined();
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 50],
      ["hop-1", "hop-1/m", 10],
    ]);
  });

  it("a chain that fails to its end records every share once, the last under its own provider", async () => {
    const { error, shares } = await charged(failing(900), [failing(50), failing(7)]);

    expect(error).toBeInstanceOf(ModelProviderFailureError);
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 50],
      ["hop-1", "hop-1/m", 7],
    ]);
  });

  it("a hop whose failure ends the chain is recorded with those before it", async () => {
    const refused = new Provider(() => {
      throw billedFailure(50, new Error("refused as wrong"));
    });

    const { error, shares } = await charged(failing(900), [refused, answering]);

    expect(String(error)).toContain("refused as wrong");
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 50],
    ]);
  });

  it("a chain where none was billed fails with the last error as it is, and nothing is recorded", async () => {
    const last = new ModelProviderFailureError({ failure: ModelFailure.NetworkError });
    const down = new Provider(() => {
      throw last;
    });

    const { error, shares } = await charged(down, [down]);

    expect(error).toBe(last);
    expect(shares).toEqual([]);
  });

  it("a streamed call whose primary reported usage before any text came keeps its share", async () => {
    const primary = new SilentStream(() => new AIMessage("never"));

    const { error, shares } = await charged(primary, [answering], true);

    expect(error).toBeUndefined();
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 10],
    ]);
  });
});

describe("#1609: a streamed call goes down the whole chain", () => {
  const chainOf = (hops: readonly BaseChatModel[], signal?: AbortSignal) => {
    const told: string[] = [];
    const heard: string[] = [];
    const chain = new FallbackChatModel({
      primary: answering,
      breaker: { isOpen: () => Promise.resolve(true) } as never,
      hops: hops.map((model, index) => ({
        chatModel: () => model,
        model: "m",
        provider: `hop-${String(index)}`,
        cost: undefined,
      })),
      onHop: (hop, after) => {
        told.push(`${hop.provider} after ${after instanceof Error ? after.message : "none"}`);
        return Promise.resolve();
      },
    });
    const callbacks = [
      {
        handleLLMNewToken: (token: string) => {
          heard.push(token);
        },
        handleCustomEvent: (name: string) => {
          heard.push(name);
        },
      },
    ];
    const answered = async (): Promise<string> => {
      let text = "";
      const options = signal === undefined ? { callbacks } : { callbacks, signal };
      for await (const chunk of await chain.stream(messages, options)) text += chunk.text;
      return text;
    };
    return { answered, told, heard };
  };
  const down = (message: string) => Object.assign(new Error(message), { status: 503 });

  it("a hop that is down before any text is followed by the next, each told once with the failure before it", async () => {
    const { answered, told, heard } = chainOf([
      new CutStream("", down("first down")),
      new CutStream("", down("second down")),
      answering,
    ]);

    expect(await answered()).toBe("ok");
    expect(told).toEqual(["hop-0 after none", "hop-1 after first down", "hop-2 after second down"]);
    expect(heard.filter((one) => one === STREAM_DISCARD_EVENT)).toEqual([]);
  });

  it("the text of a hop whose stream was cut is retracted before the next one speaks", async () => {
    const { answered, heard } = chainOf([
      new CutStream("half", new EventStreamError("cut")),
      answering,
    ]);

    expect(await answered()).toBe("ok");
    expect(heard.slice(0, 3)).toEqual(["half", STREAM_DISCARD_EVENT, "ok"]);
  });

  it("the shares of every hop before the one that answered are kept, each under its own provider", async () => {
    const open = new ModelCallError({ code: "model.circuit-open", provider: "one", message: "x" });
    const { error, shares } = await charged(
      new CutStream("", billedFailure(900, open)),
      [new CutStream("half", billedFailure(50)), new CutStream("", billedFailure(7)), answering],
      true,
    );

    expect(error).toBeUndefined();
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 50],
      ["hop-1", "hop-1/m", 7],
      ["hop-2", "hop-2/m", 10],
    ]);
  });

  it("when no hop answers the last failure is the call's, with every share recorded once", async () => {
    const open = new ModelCallError({ code: "model.circuit-open", provider: "one", message: "x" });
    const { error, shares } = await charged(
      new CutStream("", billedFailure(900, open)),
      [
        new CutStream("", billedFailure(50)),
        new CutStream("", billedFailure(7, new Error("last"))),
      ],
      true,
    );

    expect(String(error)).toContain("last");
    expect(shares).toEqual([
      ["one", "one/m", 900],
      ["hop-0", "hop-0/m", 50],
      ["hop-1", "hop-1/m", 7],
    ]);
  });

  it("a request a hop refused as wrong ends the call: the next hop is not asked", async () => {
    const next = new CutStream("", down("never"));
    const wrong = Object.assign(new Error("bad request"), { status: 400 });
    const { answered, told } = chainOf([new CutStream("", wrong), next]);

    await expect(answered()).rejects.toThrow("bad request");
    expect(told).toEqual(["hop-0 after none"]);
    expect(next.asked).toBe(0);
  });

  it("a caller that left while a hop's stream broke is not answered by the next", async () => {
    const caller = new AbortController();
    const next = new CutStream("", down("never"));
    const leaving = new CutStream("", new EventStreamError("cut"));
    const { answered } = chainOf([leaving, next], caller.signal);
    const asked = leaving._streamResponseChunks.bind(leaving);
    leaving._streamResponseChunks = async function* () {
      caller.abort();
      yield* asked();
    };

    await expect(answered()).rejects.toThrow();
    expect(next.asked).toBe(0);
  });
});
