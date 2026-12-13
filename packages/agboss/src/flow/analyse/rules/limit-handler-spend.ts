import { ComponentKind } from "../../runtime/records.js";
import { DecisionModel } from "../../../components/decision-model.js";
import {
  JudgeChatModel,
  JudgeDecisionModel,
  isCodeJudge,
} from "../../../components/judge-decorators.js";
import type { Class, Token } from "../../../components/injection.js";
import { componentOf } from "../../../components/metadata.js";
import { SpendRecorder } from "../../../components/spend-recorder.js";
import { Embeddings } from "../../../components/embeddings.js";
import { isCodeRerankerClass } from "../../../rag/reranker.decorator.js";
import {
  ArbiterChatModel,
  ArbiterDecisionModel,
  arbiterOf,
  hasArbiterModel,
} from "../../decorators/arbiter.js";
import { declarationOf } from "../../decorators/declaration.js";
import { DecidedBy } from "../../decorators/router.js";

/**
 * What a limit's side path may not spend (#1455, S7, decision 43): an `@Action` on a side path that can
 * catch a `LimitError` runs whatever the budgets say, so it may not reach — through its `deps`, and
 * theirs, to any depth — a dependency that spends: an `@Agent`, a model `@Router`, `@Judge` or
 * `@Arbiter`, an `@A2AAgent`, an `@McpServer` with a price, a `@Rag` whose reranker is a model,
 * `DecisionModel`, the judge and arbiter model tokens, or `SpendRecorder`. A service that injects one
 * of those is a spending service: the walk goes through every service, declared or not.
 */

/** The tokens whose use is a model call or a recorded spend. */
const SPENDING_TOKENS: ReadonlySet<Token> = new Set<Token>([
  DecisionModel,
  Embeddings,
  SpendRecorder,
  JudgeChatModel,
  JudgeDecisionModel,
  ArbiterChatModel,
  ArbiterDecisionModel,
]);

/** The `deps` a class declares, on any kind of component; none for a token that declares none. */
export function declaredDepsOf(token: Token): readonly Token[] {
  const declared =
    declarationOf(token)?.options ?? componentOf(token)?.meta ?? arbiterOf(token as Class)?.options;
  const deps: unknown = declared !== undefined && "deps" in declared ? declared.deps : undefined;
  // Stryker disable next-line ArrayDeclaration: a text in place of no deps is a token of nothing, which spends nothing
  return Array.isArray(deps) ? (deps as readonly Token[]) : [];
}

/** A knowledge base's reranker, walked like a dependency: a code reranker's own `deps` may spend. */
export function rerankerDepsOf(token: Token): readonly Token[] {
  const component = componentOf(token);
  return component?.kind === "rag" && component.meta.reranker !== undefined
    ? [component.meta.reranker]
    : [];
}

/** Whether a declared flow component (an agent, a router, an arbiter) is a model call of its own. */
function declaredSpends(token: Class): boolean | undefined {
  const declaration = declarationOf(token);
  if (declaration?.kind === ComponentKind.Agent) return true;
  if (declaration?.kind === ComponentKind.Router)
    return declaration.options.decidedBy === DecidedBy.Model;
  const arbiter = arbiterOf(token);
  return arbiter === undefined ? undefined : hasArbiterModel(arbiter.options);
}

/** Whether a recorded component (a peer, a server, a judge, a knowledge base) spends by what it declares. */
function componentSpends(token: Class): boolean {
  const component = componentOf(token);
  switch (component?.kind) {
    case "a2a-agent":
      return true;
    case "mcp-server":
      return Number(component.meta.config.costPerCall ?? 0) > 0;
    case "judge":
      return !isCodeJudge(component.meta);
    case "rag":
      return component.meta.reranker !== undefined && !isCodeRerankerClass(component.meta.reranker);
  }
  return false;
}

/** Whether the token, taken alone and not through its `deps`, is a model call or a spend. */
function spendsItself(token: Token): boolean {
  if (SPENDING_TOKENS.has(token)) return true;
  // a value token is no key of the declarations nor of the components: both reads answer as for a class that declares nothing
  return declaredSpends(token as Class) ?? componentSpends(token as Class);
}

/**
 * The first spending dependency `token` reaches through its `deps` (and a `@Rag`'s reranker), or `undefined`. A port nothing here can see an implementation of is not walked: the assembly's
 * effect rules refuse a port nothing binds.
 */
export function spendingBehind(token: Token, seen = new Set<Token>()): Token | undefined {
  for (const dep of [...declaredDepsOf(token), ...rerankerDepsOf(token)]) {
    if (seen.has(dep)) continue;
    seen.add(dep);
    if (spendsItself(dep)) return dep;
    const deeper = spendingBehind(dep, seen);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/** The label of a token in a message: a class's name; a value token has none to show. */
export const tokenLabel = (token: Token): string =>
  typeof token === "function" ? token.name : "a value token";
