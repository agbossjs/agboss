/** Review 0.1.4 H3: streamed calls stopped by one reason object, as `close()` stops them: each is charged its own. */
import { expect, it } from "vitest";
import { chargedCall } from "../../src/finops/charged-call.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { HumanMessage } from "../../src/langchain-adapter/messages.js";
import { BaseCallbackHandler } from "../../src/langchain-adapter/runnables.js";
import { usd } from "../../src/units/index.js";
import { chatOn, delta, fakeConnection } from "../models/azure/azure.fixture.js";

/** Makes `invoke` stream, as the agent's answer handler does, and says when a call's text came. */
class Listener extends BaseCallbackHandler {
  name = "Listener";
  readonly lc_prefer_streaming = true;
  constructor(private readonly heard: () => void) {
    super();
  }
  override handleLLMNewToken(): void {
    this.heard();
  }
}

it("each call's partial spend is its own, and each fails with the reason itself", async () => {
  const stop = new AbortController();
  const reason = new Error("the app is stopping");
  const settings = {
    model: "gpt-4.1",
    modelProvider: "p",
    price: { inputPerMillion: usd(2), outputPerMillion: usd(8) },
  };
  const records: UsageRecord[] = [];
  let heard = 0;
  const call = (caller: string, text: string): Promise<unknown> => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta(text))}\n\n`));
        stop.signal.addEventListener("abort", () => {
          controller.error(reason);
        });
      },
    });
    const reply = new Response(body, { headers: { "content-type": "text/event-stream" } });
    const listener = new Listener(() => {
      heard += 1;
      // once both calls wait for more of their streams
      if (heard === 2)
        setImmediate(() => {
          stop.abort(reason);
        });
    });
    const messages = [new HumanMessage("hi")];
    return chargedCall(
      { caller, settings, sent: messages, sink: (made) => records.push(...made) },
      (callbacks) =>
        chatOn(fakeConnection([reply]).connection).invoke(messages, {
          callbacks,
          signal: stop.signal,
        }),
      [listener],
    ).catch((error: unknown) => error);
  };

  const failures = await Promise.all([
    call("tenant-a", "x".repeat(4000)),
    call("tenant-b", "y".repeat(40)),
  ]);

  expect(failures[0]).toBe(reason);
  expect(failures[1]).toBe(reason);
  expect(records.map((record) => [record.caller, record.outputTokens]).sort()).toEqual([
    ["tenant-a", 1000],
    ["tenant-b", 10],
  ]);
});
