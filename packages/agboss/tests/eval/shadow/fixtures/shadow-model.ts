// `agboss eval shadow-replay` fixture (#1477): a transport model provider that behaves by the model it is asked for — the
// production one (`shadow/prod`) and the candidate (`shadow/next`, the `next` profile) — and by the case a message names
// (`case:<name>`), so one export of production traffic replays into every ShadowDivergenceKind. No network: what it reads
// of the world is the messages; each call pings the test's loopback "model API" when one is set, to show that a provider's
// own request passes the replay's network block.
import {
  ModelCost,
  ModelFailure,
  ModelProvider,
  ModelProviderFailureError,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderMessage,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../src/models/index.js";
import { minutes, seconds, usd } from "../../../../src/units/index.js";
import { JUDGE_INSTRUCTION_LEAD } from "../../../../src/judges/declarative-judge.js";

/** What the test sets and reads: its loopback servers, and how many model calls the provider answered. */
export const shadowWorld = {
  /** The "model API": every call of the provider requests it (allowed: a provider's own request). */
  modelUrl: "",
  /** The "webhook" a rogue tool interceptor posts to on the candidate (blocked). */
  rogueUrl: "",
  /** The port a rogue interceptor opens a socket to (blocked). */
  socketPort: 0,
  modelCalls: 0,
  /** How many model calls ran at once, at most: replays at once overlap their calls. */
  maxInFlight: 0,
};

let inFlight = 0;

const USAGE = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
const EMAIL_FROM = /from (<email:[0-9a-f]+>)/u;
const VIP = /VIP contact: (<email:[0-9a-f]+>)/u;
const EARLIER_ORDER = /case:first order (\d+)/u;

const textOf = (messages: readonly ModelProviderMessage[]): string =>
  messages.map((message) => message.text).join("\n");

/** The conversation's latest user message: this turn's task. */
const lastAsked = (messages: readonly ModelProviderMessage[]): string =>
  messages.filter((message) => message.role === ModelProviderMessageRole.User).at(-1)?.text ?? "";

/** The case this turn names (`case:<name>`). */
const caseOf = (messages: readonly ModelProviderMessage[]): string =>
  /case:([a-z-]+)/u.exec(lastAsked(messages))?.[1] ?? "normal";

const answer = (text: string): ModelProviderResponse => ({ text, usage: USAGE });
const call = (name: string, args: Record<string, unknown>, id: string): ModelProviderResponse => ({
  text: "",
  toolCalls: [{ id, name, arguments: args }],
  usage: USAGE,
});

/**
 * The router: production hands `case:handover` over and fails on `case:resolved` (a provider outage); the candidate
 * also hands `case:route` and `case:resolved` over — a hand-over calls no boundary, so a failed kept execution (whose
 * failing step kept no calls) replays within its frozen world.
 */
function route(request: ModelProviderRequest, kase: string): ModelProviderResponse {
  const isNext = request.model === "shadow/next";
  if (kase === "resolved" && !isNext)
    throw new ModelProviderFailureError({ failure: ModelFailure.ServerError });
  const handOver = kase === "handover" || (isNext && (kase === "route" || kase === "resolved"));
  return answer(
    JSON.stringify({ next: handOver ? "shadow-hand-over-workflow-finish" : "shadow-desk-agent" }),
  );
}

/** The lookup the desk makes: the order, the customer's address and the handbook's VIP contact, as tokens. */
function lookup(messages: readonly ModelProviderMessage[], orderId: string): ModelProviderResponse {
  const all = textOf(messages);
  return call(
    "shadow-lookup-tool",
    {
      orderId,
      email: EMAIL_FROM.exec(lastAsked(messages))?.[1] ?? "none",
      contact: VIP.exec(all)?.[1] ?? "none",
    },
    `lookup-${orderId}`,
  );
}

/** The candidate's own first move on the cases where it differs from production. */
const CANDIDATE_FIRST: Readonly<
  Record<string, (messages: readonly ModelProviderMessage[]) => ModelProviderResponse>
> = {
  pause: () => call("shadow-refund-tool", { orderId: "7" }, "r1"),
  rogue: (messages) => lookup(messages, "rogue"),
  socket: (messages) => lookup(messages, "socket"),
  boundary: (messages) => lookup(messages, "8"),
};

/** The first move of a visit: the candidate's own, else the lookup production makes. */
function firstMove(
  messages: readonly ModelProviderMessage[],
  kase: string,
  isNext: boolean,
): ModelProviderResponse {
  const own = isNext && Object.hasOwn(CANDIDATE_FIRST, kase) ? CANDIDATE_FIRST[kase] : undefined;
  if (own !== undefined) return own(messages);
  if (kase === "followup")
    return lookup(messages, EARLIER_ORDER.exec(textOf(messages))?.[1] ?? "none");
  return lookup(messages, kase === "first" ? "9" : "7");
}

/** What the agent asks for next, by the case and by what it already got. */
function desk(request: ModelProviderRequest, kase: string): ModelProviderResponse {
  const isNext = request.model === "shadow/next";
  const { messages } = request;
  const results = messages.filter((message) => message.role === ModelProviderMessageRole.Tool);
  // the candidate fails at the start of the agent's visit (`error`) or after its lookup (`late`)
  if (isNext && (kase === "error" || (kase === "late" && results.length > 0)))
    throw new ModelProviderFailureError({ failure: ModelFailure.ServerError });
  if (results.length === 0) return firstMove(messages, kase, isNext);
  if (results.length === 1 && !isNext && kase === "refund")
    return call("shadow-refund-tool", { orderId: "7" }, "r1");
  return answer(`Done: ${results.map((result) => result.text).join(" / ")}`);
}

@ModelProvider({
  name: "shadow-model-provider",
  description:
    "production (shadow/prod) and the candidate (shadow/next), by the case each message names",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "shadow/prod": { inputPerMillion: usd(1), outputPerMillion: usd(1) },
    "shadow/next": { inputPerMillion: usd(0.1), outputPerMillion: usd(0.1) },
    // the evals fixture's lookup workflow, listed beside the desk by a test, names this model
    "cli/desk": { inputPerMillion: usd(1), outputPerMillion: usd(1) },
  }),
})
export class ShadowModelProvider implements ModelProviderHandler {
  async complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    shadowWorld.modelCalls += 1;
    inFlight += 1;
    shadowWorld.maxInFlight = Math.max(shadowWorld.maxInFlight, inFlight);
    try {
      if (shadowWorld.modelUrl !== "") await fetch(shadowWorld.modelUrl);
      // a call takes a moment: replays at once overlap theirs
      await new Promise((resolve) => setTimeout(resolve, 2));
    } finally {
      inFlight -= 1;
    }
    // a declarative judge (#726, `--judges`): it passes an answer that confirms the refund; a judge's binding carries no
    // price table, so the call reports its own cost (shadow/prod's price for its tokens)
    if (textOf(request.messages).startsWith(JUDGE_INSTRUCTION_LEAD))
      return {
        ...answer(
          JSON.stringify({
            passed: textOf(request.messages).includes("order 7 refunded"),
            reason: "",
          }),
        ),
        cost: usd(0.0011),
      };
    const kase = caseOf(request.messages);
    return request.tools.length === 0 ? route(request, kase) : desk(request, kase);
  }
}
