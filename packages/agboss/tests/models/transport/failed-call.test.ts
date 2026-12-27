/** Review 0.1.4 B2, H3: what a failed call spent travels on an error of that call alone, which reads as the failure. */
import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { MAX_ERROR_WALK } from "../../../src/core/error-causes.js";
import { ZERO_USAGE } from "../../../src/finops/usage.js";
import { outcomeOfFailure } from "../../../src/models/calls/call-outcome.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { isFailoverError } from "../../../src/models/failover-error.js";
import { completionFetch, keepingClientSpend } from "../../../src/models/answered-fetch.js";
import {
  answeredChat,
  estimatedTokensOfJson,
  requestSpendOf,
} from "../../../src/models/transport/answered-chat.js";
import {
  billedAnswer,
  hearingRetries,
  hearingStreamRetries,
  isPage,
  retriedOf,
  steppedIn,
  tellRetried,
} from "../../../src/models/transport/billed-answer.js";
import {
  factOf,
  failedCallWith,
  originalErrorOf,
} from "../../../src/models/transport/failed-call.js";
import {
  failoverTraceOf,
  partialSpendOf,
  withFailoverTrace,
  withPartialSpend,
} from "../../../src/models/transport/stream-partial.js";

const spendOf = (inputTokens: number) => ({ usage: { ...ZERO_USAGE, inputTokens } });

describe("an error of one failed call", () => {
  it("two calls that failed with one object each carry their own spend; the object carries none", () => {
    const reason = new Error("the app is stopping");
    const [first, second] = [
      withPartialSpend(reason, spendOf(1)),
      withPartialSpend(reason, spendOf(2)),
    ];

    expect(partialSpendOf(first)?.usage.inputTokens).toBe(1);
    expect(partialSpendOf(second)?.usage.inputTokens).toBe(2);
    expect(partialSpendOf(reason)).toBeUndefined();
    expect([first.cause, originalErrorOf(first)]).toEqual([reason, reason]);
    expect(originalErrorOf(reason)).toBe(reason);
  });

  it("an abort still reads as an abort: its class, name, code and message", () => {
    const stop = new AbortController();
    stop.abort();
    const carried = withPartialSpend(stop.signal.reason, spendOf(1));

    expect(carried).toBeInstanceOf(DOMException);
    expect([carried.name, carried.message, Reflect.get(carried, "code")]).toEqual([
      "AbortError",
      "This operation was aborted",
      20,
    ]);
    expect(outcomeOfFailure(carried, undefined)).toBe("cancelled");
    expect(isFailoverError(carried, stop.signal)).toBe(false);
  });

  it("a provider's typed error keeps its class and fields, a frozen one too", () => {
    const refused = Object.freeze(new BedrockError(503, "ServiceUnavailableException", "busy"));
    const carried = withPartialSpend(refused, spendOf(1));

    expect(carried).toBeInstanceOf(BedrockError);
    expect((carried as BedrockError).status).toBe(503);
    expect(isFailoverError(carried, undefined)).toBe(true);
  });

  it("a spend and a trace put on one failure are both carried, over the one original", () => {
    const own = new Error("cut");
    const trace = { server: { provider: "b", model: "m", cost: undefined }, earlier: [] };
    const carried = withFailoverTrace(withPartialSpend(own, spendOf(3)), trace);

    expect(partialSpendOf(carried)?.usage.inputTokens).toBe(3);
    expect(failoverTraceOf(carried)).toBe(trace);
    expect(carried.cause).toBe(own);
  });
});

describe("billedAnswer: what is thrown once the provider billed carries the spend", () => {
  it("a result is given as it is; a failure carries what was spent by then, or nothing when nothing was", async () => {
    let spent: ReturnType<typeof spendOf> | undefined;
    const failure = new Error("no JSON");
    const read = (after: number | undefined) => () => {
      if (after !== undefined) spent = spendOf(after);
      throw failure;
    };

    await expect(
      billedAnswer(
        () => spendOf(1),
        () => "text",
      ),
    ).resolves.toBe("text");
    await expect(billedAnswer(() => spent, read(undefined))).rejects.toBe(failure);
    const thrown = await billedAnswer(() => spent, read(8)).catch((error: unknown) => error);
    expect(partialSpendOf(thrown)?.usage.inputTokens).toBe(8);
    expect(originalErrorOf(thrown)).toBe(failure);
  });
});

describe("failed-call carrier descriptors and unbounded cause walks", () => {
  it("copies stack, omits missing keys, keeps descriptors configurable, and walks past MAX_ERROR_WALK", () => {
    const plain = new Error("plain");
    const carried = withPartialSpend(plain, spendOf(1));

    expect(carried.stack).toBe(plain.stack);
    expect("code" in carried).toBe(false);
    expect(Object.getOwnPropertyDescriptor(carried, "message")?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(carried, "cause")?.configurable).toBe(true);

    let deep: Error = failedCallWith(new Error("root"), { spend: spendOf(9) });
    for (let i = 0; i < MAX_ERROR_WALK + 5; i += 1)
      deep = new Error(`wrap-${String(i)}`, { cause: deep });
    expect(factOf(deep, "spend")?.usage.inputTokens).toBe(9);
  });
});

describe("answered-chat: media stripping and request estimates", () => {
  it("strips long base64 runs with or without a data: prefix, keeps short and non-base64 strings", () => {
    const b64 = "A".repeat(256);
    expect(estimatedTokensOfJson(`"${b64}"`)).toBe(1); // replaced with '""' (len 2 -> ceil(2/3) = 1)
    expect(estimatedTokensOfJson(`"data:image/png;base64,${b64}"`)).toBe(1);
    expect(estimatedTokensOfJson(`"data:,${b64}"`)).toBe(1);
    expect(estimatedTokensOfJson(`"${"A".repeat(255)}"`)).toBe(Math.ceil(257 / 3));
    expect(estimatedTokensOfJson(`"${"!".repeat(256)}"`)).toBe(Math.ceil(258 / 3));
  });

  it("requestSpendOf only estimates string bodies", () => {
    expect(requestSpendOf(undefined)).toBeUndefined();
    expect(requestSpendOf({ body: new Uint8Array([1, 2]) })).toBeUndefined();
    expect(requestSpendOf({ body: "abcdef" })?.usage.inputTokens).toBe(2);
  });

  it("answeredChat estimates outputTokens as 0 if reading text fails", async () => {
    const err = await answeredChat({
      response: new Response("", { headers: { "content-type": "application/json" } }),
      input: 5,
      text: () => Promise.reject(new Error("read failed")),
      spentOf: () => undefined,
      read: () => "ok",
    }).catch((e: unknown) => e);
    expect(partialSpendOf(err)?.usage).toMatchObject({ inputTokens: 5, outputTokens: 0 });
  });
});

describe("billed-answer: pages, retries, and stepped generators", () => {
  it("isPage anchors at the start and allows leading whitespace", () => {
    expect(isPage(new Response("", { headers: { "content-type": "  text/html" } }))).toBe(true);
    expect(
      isPage(new Response("", { headers: { "content-type": "application/json; note=text/html" } })),
    ).toBe(false);
    expect(isPage(new Response("", { headers: { "content-type": "x-text/html" } }))).toBe(false);
    expect(isPage(new Response(""))).toBe(false);
  });

  it("tellRetried ignores errors without spend; hearingRetries returns raw error when nothing retried and wraps when retried", async () => {
    const boom = new Error("boom");
    await expect(
      hearingRetries(() => {
        tellRetried(new Error("no spend"));
        throw boom;
      }),
    ).rejects.toBe(boom);

    const wrapped = await hearingRetries(() => {
      tellRetried(withPartialSpend(new Error("r1"), spendOf(4)));
      throw boom;
    }).catch((e: unknown) => e);
    expect(retriedOf(wrapped).map((s) => s.usage.inputTokens)).toEqual([4]);
  });

  it("steppedIn calls chunks.return inside run on early break", async () => {
    const onReturn = vi.fn();
    const inRun: string[] = [];
    async function* gen() {
      try {
        yield 1;
        yield 2;
      } finally {
        onReturn();
      }
    }
    const run = async <T>(work: () => Promise<IteratorResult<T, unknown>>) => {
      inRun.push("step");
      return await work();
    };
    for await (const item of steppedIn(run, gen())) {
      expect(item).toBe(1);
      break;
    }
    expect(onReturn).toHaveBeenCalledOnce();
    expect(inRun).toHaveLength(2); // next + return
  });

  it("hearingStreamRetries delegates when nested, skips mark with 0 retries, and wraps failure only when retried", async () => {
    const mark = vi.fn();
    async function* one() {
      await Promise.resolve();
      yield "a";
    }
    const nested: string[] = [];
    const nestedRetry = spendOf(5);
    async function* oneWithRetry() {
      await Promise.resolve();
      tellRetried(withPartialSpend(new Error("inner"), nestedRetry));
      yield "a";
    }
    const outer = await hearingRetries(async () => {
      for await (const x of hearingStreamRetries(oneWithRetry(), mark)) nested.push(x);
    });
    expect(nested).toEqual(["a"]);
    expect(outer.retried).toEqual([nestedRetry]);
    expect(mark).not.toHaveBeenCalled();

    const plain: string[] = [];
    for await (const x of hearingStreamRetries(one(), mark)) plain.push(x);
    expect(plain).toEqual(["a"]);
    expect(mark).not.toHaveBeenCalled();

    const boom = new Error("stream boom");
    async function* failing(retryFirst: boolean): AsyncGenerator<string> {
      await Promise.resolve();
      if (retryFirst) tellRetried(withPartialSpend(new Error("r"), spendOf(3)));
      yield await Promise.reject<string>(boom);
    }
    const consume = async (gen: AsyncGenerator<string>) => {
      const out: string[] = [];
      for await (const x of gen) out.push(x);
      return out;
    };
    await expect(consume(hearingStreamRetries(failing(false), mark))).rejects.toBe(boom);
    const wrapped = await consume(hearingStreamRetries(failing(true), mark)).catch(
      (e: unknown) => e,
    );
    expect(retriedOf(wrapped).map((s) => s.usage.inputTokens)).toEqual([3]);
  });
});

describe("answered-fetch: completionFetch and keepingClientSpend", () => {
  it("treats missing prompt_tokens or non-record usage as no reported spend", async () => {
    const send = () =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [], usage: "bad" }), {
          headers: { "content-type": "application/json" },
        }),
      );
    const f = completionFetch(send, "prov");
    const err = await f("http://t.test").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError.ModelProvider);
    expect((err as Error).message).toBe("prov: the response is no completion: it holds no choice");
    expect(partialSpendOf(err)?.usage).toMatchObject({ inputTokens: 0, outputTokens: 10 });
  });

  it("handles missing init, non-string body, and non-choice object body", async () => {
    const send = () =>
      Promise.resolve(
        new Response(JSON.stringify({ usage: { prompt_tokens: "no" } }), {
          headers: { "content-type": "application/json" },
        }),
      );
    const f = completionFetch(send, "p");
    const err = await f("http://t.test", { body: new Uint8Array([1]) }).catch((e: unknown) => e);
    expect(partialSpendOf(err)?.usage.inputTokens).toBe(0);
    expect(err).toBeInstanceOf(ConfigError.ModelProvider);
  });

  it("passes through streamed requests/responses only when matching stream: true or event-stream header", async () => {
    const badJson = (type = "application/json") =>
      new Response('{"choices":[]}', { headers: { "content-type": type } });
    const fJson = completionFetch(() => Promise.resolve(badJson()), "p");
    await expect(fJson("http://t.test", { body: '{"stream":   true}' })).resolves.toBeInstanceOf(
      Response,
    );
    await expect(fJson("http://t.test", { body: '{"stream":true}' })).resolves.toBeInstanceOf(
      Response,
    );

    const fSse = completionFetch(() => Promise.resolve(badJson("text/event-stream")), "p");
    await expect(fSse("http://t.test", { body: "{}" })).resolves.toBeInstanceOf(Response);

    // Neither stream:true nor text/event-stream -> checked as completion and rejected
    await expect(fJson("http://t.test", { body: "{}" })).rejects.toBeInstanceOf(
      ConfigError.ModelProvider,
    );
  });

  it("keepingClientSpend preserves an error's own spend, handles no fetch, and leaves resolved fetches unwrapped", async () => {
    const own = withPartialSpend(new Error("own"), spendOf(11));
    const fFail = completionFetch(
      () => Promise.reject(withPartialSpend(new Error("wire"), spendOf(22))),
      "p",
    );
    const e1 = await keepingClientSpend(async () => {
      await fFail("http://t.test").catch(() => undefined);
      throw own;
    }).catch((e: unknown) => e);
    expect(e1).toBe(own);
    expect(partialSpendOf(e1)?.usage.inputTokens).toBe(11);

    const noFetch = new Error("before fetch");
    await expect(keepingClientSpend(() => Promise.reject(noFetch))).rejects.toBe(noFetch);

    const afterOk = new Error("after ok");
    const fOk = completionFetch(
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), {
            headers: { "content-type": "application/json" },
          }),
        ),
      "p",
    );
    const e3 = await keepingClientSpend(async () => {
      await fOk("http://t.test");
      throw afterOk;
    }).catch((e: unknown) => e);
    expect(e3).toBe(afterOk);
  });
});
