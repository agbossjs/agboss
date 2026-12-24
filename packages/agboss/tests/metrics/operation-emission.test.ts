/**
 * #1691 (#1612 review I-3): a model call a component makes beside the agent's own is labelled by what it is for —
 * every `MODEL_OPERATIONS` value is emitted by some caller, and none is a name nothing says.
 */
import { describe, expect, it } from "vitest";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { BaseChatModel, type ChatResult } from "../../src/langchain-adapter/models.js";
import { chargedCall } from "../../src/finops/charged-call.js";
import { replyInterpreterCaller } from "../../src/channels/reply-reader.js";
import { routerCaller } from "../../src/routers/types.js";
import { arbiterCaller } from "../../src/flow/runtime/launch/arbiter-model.js";
import { callerOf as compactionCaller } from "../../src/run/compaction-parts.js";
import { meteredChat } from "../../src/models/calls/metered-chat.js";
import { MODEL_OPERATIONS } from "../../src/metrics/model-metric-specs.js";
import { VirtualClock } from "../../src/testing/clock.js";

class Answering extends BaseChatModel {
  _llmType(): string {
    return "answering";
  }
  _generate(): Promise<ChatResult> {
    const message = new AIMessage("ok");
    return Promise.resolve({ generations: [{ text: "ok", message }] });
  }
}

/** The operation a chat call made through `chargedCall` under `caller` is reported with. */
async function operationOf(caller: string): Promise<string | undefined> {
  const reported: string[] = [];
  const clock = new VirtualClock();
  const meters = {
    models: { call: (report: { operation: string }) => reported.push(report.operation) },
    rag: {},
    clock,
  } as never;
  const model = meteredChat(new Answering({}), { provider: "p", model: "m" }, () => meters);
  const spec = { caller, settings: { model: "m" }, sent: "hi", sink: () => undefined };
  await chargedCall(spec, (callbacks) => model.invoke("hi", { callbacks }));
  return reported[0];
}

/** Every operation, with a caller name the code makes for it (`agent`: the agent's own name). */
const CALLERS: readonly (readonly [(typeof MODEL_OPERATIONS)[number], string])[] = [
  ["agent", "scout"],
  ["router", routerCaller("triage")],
  ["judge", "judge:quality"],
  ["arbiter", arbiterCaller("pick")],
  ["compaction", compactionCaller({ name: "thread" } as Parameters<typeof compactionCaller>[0])],
  ["reranker", "reranker:docs"],
  ["channel-interpreter", replyInterpreterCaller("refund")],
  ["pii-policy", "pii:masks"],
  ["file-transcriber", "files:transcriber"],
  ["file-redactor", "files:redactor"],
];
// `guardrail` is a decision (the gateway's `withOperation`) and `embeddings` an embeddings batch (its own report)
const OTHER_SEAMS = ["guardrail", "embeddings"];

describe("#1691: what a side call of a component is labelled", () => {
  it.each(CALLERS)(
    "the operation `%s`: a charged call of `%s` reports it",
    async (operation, caller) => {
      expect(await operationOf(caller)).toBe(operation);
    },
  );

  it("no operation is a name nothing emits", () => {
    const covered = [...CALLERS.map(([operation]) => operation), ...OTHER_SEAMS].sort();

    expect(covered).toEqual([...MODEL_OPERATIONS].sort());
  });
});
