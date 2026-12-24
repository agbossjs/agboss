/** Review 0.1.4 B2, H3: what a failed call spent travels on an error of that call alone, which reads as the failure. */
import { describe, expect, it } from "vitest";
import { ZERO_USAGE } from "../../../src/finops/usage.js";
import { outcomeOfFailure } from "../../../src/models/calls/call-outcome.js";
import { BedrockError } from "../../../src/models/bedrock/bedrock-errors.js";
import { isFailoverError } from "../../../src/models/failover-error.js";
import { billedAnswer } from "../../../src/models/transport/billed-answer.js";
import { originalErrorOf } from "../../../src/models/transport/failed-call.js";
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
