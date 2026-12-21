import { withSpan } from "../tracing/internal-spans.js";
import type { UsageRecord } from "../finops/usage.js";
import type { RouteOutcome } from "../routers/index.js";
import type { DecisionOutcome } from "./decision-response.js";
import type { DecideSpec, DecisionSpec, EmbedSpec, EmbeddingOutcome } from "./gateway.js";

/** What a call spent, as a span says it (#1611). */
const spendOf = (usage: Pick<UsageRecord, "inputTokens" | "outputTokens" | "costUsd">) => ({
  inputTokens: usage.inputTokens,
  outputTokens: usage.outputTokens,
  costUsd: usage.costUsd,
});

/** A decision call as a client span (#1611): its state masked by the workflow chain's policies, never raw. */
export const tracedDecision = (
  spec: DecideSpec,
  decide: () => Promise<DecisionOutcome>,
): Promise<DecisionOutcome> =>
  withSpan(
    {
      name: `decide:${spec.caller}`,
      operation: "decision",
      kind: "client",
      safeAttributes: { "gen_ai.request.model": spec.model },
      input: spec.request.state,
    },
    async (span) => {
      const outcome = await decide();
      span.setUsage(spendOf(outcome.usage));
      return outcome;
    },
  );

/** A router's decision as a client span (#1611). */
export const tracedRoute = (
  spec: DecisionSpec,
  route: () => Promise<RouteOutcome>,
): Promise<RouteOutcome> =>
  withSpan(
    {
      name: `route:${spec.router}`,
      operation: "decision",
      kind: "client",
      safeAttributes: { "agboss.router": spec.router },
      input: spec.request,
    },
    async (span) => {
      const routed = await route();
      if (routed.usage !== undefined) span.setUsage(spendOf(routed.usage));
      return routed;
    },
  );

/** A batch of texts embedded, as a client span (#1611): counts and names only, the texts are never on it. */
export const tracedEmbedding = (
  spec: EmbedSpec,
  embed: () => Promise<EmbeddingOutcome>,
): Promise<EmbeddingOutcome> =>
  withSpan(
    {
      name: `embeddings:${spec.caller}`,
      operation: "embeddings",
      kind: "client",
      safeAttributes: {
        "gen_ai.request.model": spec.model,
        "agboss.embeddings.texts": spec.texts.length,
      },
    },
    async (span) => {
      const outcome = await embed();
      span.setUsage(spendOf(outcome.usage));
      return outcome;
    },
  );
