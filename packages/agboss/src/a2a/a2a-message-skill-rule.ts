import { ComponentKind } from "../flow/runtime/records.js";
import type { ApplicationOptions } from "../application/application.js";
import { isExternalTask, pauseTargetOf } from "../channels/pause-targets.js";
import { tokenName, type Class } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { flowClassesOf, withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { violation, type RuleCode, type RuleViolation } from "../graph/rule-error.js";
import { boundClassesOf, effectOf } from "./a2a-effect-reach.js";
import { skillMapOf, startsOfEndpoint, type A2AEndpointMeta } from "./a2a-endpoint.decorator.js";

/**
 * A skill that answers with a direct message (#860, `A2AReply.Message`) is stateless, checked at
 * assembly on its workflow's every node (fail closed: a node another start reaches counts too),
 * each problem once: no pause — a question step, a question role or a channel tool —
 * (`[a2a.message-skill-pause]`); no idempotent effect (`Idempotency`, `FencedEffectRepository`), outbound call or A2A call in any `deps` a node or a
 * tool reaches (`[a2a.message-skill-effect]`); only `@Tool({ effect: "read-only" })` tools
 * (`[a2a.message-skill-tool]`), none reaching an MCP server (`[a2a.message-skill-effect]`); no `compensateWith` / `committedBy` (`[a2a.message-skill-compensation]`);
 * no child workflow, no recursion (`[a2a.message-skill-child]`). Reading a `@Rag` and the message's
 * files (`Files`) is allowed. A `defaultSkill` that is no export is
 * `[a2a.unknown-skill-option]`.
 */

/**
 * How a skill answers a message (#860): a durable task (the default) or a direct, stateless message —
 * no task, the reply kept only to answer a resend of its `messageId` (`retention.a2aMessages`).
 */
export enum A2AReply {
  /** One A2A task, one root execution: it may pause, it outlives its connection. */
  Task = "task",
  /**
   * A direct `Message`: the skill's workflow is stateless — no pause, no fenced effect, no outbound
   * call, no undo, no child, only read-only tools (`[a2a.message-skill-*]`) — and its reply is kept
   * in the `A2ADirectMessageRepository` for a resend.
   */
  Message = "message",
}

/** One problem of a direct-reply skill: its code and what is wrong. */
interface SkillProblem {
  readonly code: RuleCode;
  readonly text: string;
}

/** The problems of one tool of an agent. */
function toolProblems(agent: string, tool: Class): SkillProblem[] {
  const target = pauseTargetOf(tool)?.options;
  if (target !== undefined && isExternalTask(target))
    return [
      { code: "a2a.message-skill-pause", text: `${agent} asks ${tool.name} (an external task)` },
    ];
  const component = componentOf(tool);
  if (component?.kind !== "tool") return [];
  const found: SkillProblem[] = [];
  if (component.meta.approval !== undefined)
    found.push({ code: "a2a.message-skill-pause", text: `${tool.name} asks for approval` });
  if (component.meta.effect !== "read-only")
    found.push({
      code: "a2a.message-skill-tool",
      text: `${agent} calls ${tool.name}, which is not @Tool({ effect: "read-only" })`,
    });
  return found;
}

/** What a node is, by its kind: a child, a question, an undo; none for any other. */
function kindProblem(node: Class, name: string): SkillProblem | undefined {
  const declared = declarationOf(node);
  if (declared?.kind === ComponentKind.Workflow)
    return { code: "a2a.message-skill-child", text: `it launches ${name}` };
  if (declared?.kind === ComponentKind.ExternalTask)
    return { code: "a2a.message-skill-pause", text: `${name} asks its caller` };
  if (declared?.kind !== ComponentKind.Action) return undefined;
  const { compensateWith, committedBy } = declared.options;
  return compensateWith === undefined && committedBy === undefined
    ? undefined
    : { code: "a2a.message-skill-compensation", text: `${name} declares its undo` };
}

/** The effect a class's services reach, as a problem; none for none. */
function effectProblem(cls: Class, bound: readonly Class[]): SkillProblem | undefined {
  const effect = effectOf(cls, bound);
  return effect === undefined
    ? undefined
    : {
        code: "a2a.message-skill-effect",
        text: `${cls.name} injects ${tokenName(effect)}, which changes things outside the run`,
      };
}

/** The problems of one node of the skill's workflow. */
function nodeProblems(node: Class, bound: readonly Class[]): SkillProblem[] {
  const declared = declarationOf(node);
  const name = declared?.options.name ?? node.name;
  const agentTools = declared?.kind === ComponentKind.Agent ? declared.options.tools : undefined;
  // Stryker disable next-line ArrayDeclaration: a text in place of no tools is no tool, no problem
  const tools = agentTools ?? [];
  return [
    ...[kindProblem(node, name)].flatMap((problem) => problem ?? []),
    ...tools.flatMap((tool) => toolProblems(name, tool)),
    ...[node, ...tools].flatMap((cls) => effectProblem(cls, bound) ?? []),
  ];
}

/** The nodes of the application's workflow whose flow starts at `start`; `undefined` for none. */
function flowOf(workflows: readonly Class[], start: Class): readonly Class[] | undefined {
  for (const workflow of withChildWorkflows(workflows)) {
    const declared = declarationOf(workflow);
    if (declared?.kind !== ComponentKind.Workflow) continue;
    const nodes = flowClassesOf(declared.options.flow);
    if (nodes.includes(start)) return nodes;
  }
  return undefined;
}

/** The problems of one direct-reply skill: its workflow's nodes (none: no workflow), each once. */
function skillProblems(
  nodes: readonly Class[] | undefined,
  bound: readonly Class[],
): SkillProblem[] {
  const problems = [...new Set(nodes)].flatMap((node) => nodeProblems(node, bound));
  const seen = new Set<string>();
  return problems.filter(
    ({ code, text }) => !seen.has(`${code} ${text}`) && seen.add(`${code} ${text}`),
  );
}

/** The skills of an `@A2AEndpoint` that answer with a direct message, each with its skill's name. */
function messageSkillEntriesOf(expose: A2AEndpointMeta): (readonly [string, Class])[] {
  const options = skillMapOf(expose);
  return startsOfEndpoint(expose).flatMap((start) => {
    // Stryker disable next-line StringLiteral: equivalent: no skill is named by the empty text or by Stryker's own, so either finds no options
    const name = declarationOf(start)?.options.name ?? "";
    return options[name]?.reply === A2AReply.Message ? [[name, start] as const] : [];
  });
}

/** The starts of an `@A2AEndpoint` that answer with a direct message (#860). */
export const messageSkillsOf = (expose: A2AEndpointMeta): readonly Class[] =>
  messageSkillEntriesOf(expose).map(([, start]) => start);

/** What an `@A2AEndpoint`'s own options get wrong: a default skill of none. */
function optionProblems(expose: A2AEndpointMeta, where: string): RuleViolation[] {
  const starts = startsOfEndpoint(expose);
  const found: RuleViolation[] = [];
  const fallback = expose.defaultSkill;
  if (fallback !== undefined && !starts.includes(fallback))
    found.push(
      violation(
        "a2a.unknown-skill-option",
        `${expose.name}'s defaultSkill ${fallback.name} is not one of its exports`,
        [where],
      ),
    );
  return found;
}

/** `[a2a.message-skill-*]` and `[a2a.unknown-skill-option]` of an application. */
export function messageSkillViolations(options: ApplicationOptions): RuleViolation[] {
  const where = options.name;
  const bound = boundClassesOf(options);
  // Stryker disable next-line ArrayDeclaration: no endpoints, no skills either way
  return (options.endpoints ?? []).flatMap((cls) => {
    const meta = componentOf(cls);
    if (meta?.kind !== "a2a-endpoint") return [];
    const expose = meta.meta;
    const skills = messageSkillEntriesOf(expose).flatMap(([skill, start]) => {
      const nodes = flowOf(options.workflows, start);
      return skillProblems(nodes, bound).map(({ code, text }) =>
        violation(
          code,
          `${skill} answers with a direct message (A2AReply.Message) and must be stateless, but ${text} — answer with a task (A2AReply.Task) or drop it`,
          [where],
        ),
      );
    });
    return [...optionProblems(expose, where), ...skills];
  });
}
