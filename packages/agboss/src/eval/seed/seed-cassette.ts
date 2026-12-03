import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { componentOfKey } from "../../testing/vcr-hashes.js";
import type { Interaction } from "../../testing/vcr-file.js";
import {
  EvalDraftSource,
  type EvalDraft,
  type EvalDraftObserved,
  type ObservedToolCall,
} from "./draft.js";

/**
 * `$0` seeding from a VCR cassette (#870): what a recorded run of the node did — its tool calls, its
 * answer, the route a router took — as `observed`, with no expectation: a cassette is history, and a
 * run that answered wrongly is a draft that shows the wrong answer and expects nothing from it. The
 * cassette keeps a hash of each request, not the request, so a draft has no `input`.
 */

const componentOf = (interaction: Interaction): string =>
  interaction.component ?? componentOfKey(interaction.key);

/** The tool calls and the text of one recorded chat reply. */
function replyOf(reply: Extract<Interaction, { kind: "chat" }>["reply"]) {
  const calls = reply.tool_calls ?? [];
  const text = typeof reply.content === "string" ? reply.content : undefined;
  return { calls, text };
}

/** The drafts of an agent: one per visit — the calls before an answer, then the answer. */
function agentDrafts(
  interactions: readonly Interaction[],
  tools: ReadonlySet<string>,
): readonly EvalDraftObserved[] {
  const visits: EvalDraftObserved[] = [];
  let toolCalls: ObservedToolCall[] = [];
  for (const interaction of interactions) {
    if (interaction.kind !== "chat") continue;
    const { calls, text } = replyOf(interaction.reply);
    const own = calls.filter((call) => tools.has(call.name));
    toolCalls = [...toolCalls, ...own.map((call) => ({ tool: call.name, input: call.args }))];
    if (own.length > 0) continue;
    const answered = calls.find((call) => call.name.startsWith("answer-"));
    visits.push({
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      answer: answered === undefined ? text : answered.args,
    });
    toolCalls = [];
  }
  return visits;
}

/** The routes a router's recorded decisions chose. */
function routerDrafts(interactions: readonly Interaction[]): readonly EvalDraftObserved[] {
  return interactions.flatMap((interaction) => {
    if (interaction.kind !== "decision") return [];
    const { outcome } = interaction;
    return outcome.kind === "decided" ? [{ route: outcome.decision.next }] : [];
  });
}

/** The drafts a cassette gives for the node `target`: one per recorded visit or decision. */
export function draftsFromCassette(
  interactions: readonly Interaction[],
  target: { readonly node: Class; readonly isRouter: boolean; readonly tools: readonly string[] },
): readonly EvalDraft[] {
  const name = nameOf(target.node);
  const own = interactions.filter((interaction) => componentOf(interaction) === name);
  const observed = target.isRouter ? routerDrafts(own) : agentDrafts(own, new Set(target.tools));
  return observed.map((found, index) => ({
    name: `${name}-from-cassette-${String(index + 1)}`,
    source: EvalDraftSource.Cassette,
    observed: found,
    needs: ["input"],
  }));
}
