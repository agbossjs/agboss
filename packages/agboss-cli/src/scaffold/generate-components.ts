import type { GenerateOptions } from "./generate.js";
import { fullNameOf, type FullName } from "./names.js";
import { draftTestFile } from "./test-drafts.js";
import { srcDirOf, workflowGraph, type WorkflowGraph } from "./workflow-graph.js";
import type { Changes } from "./write.js";

/**
 * The components `agboss generate` writes beside a workflow without wiring them into its flow (#998):
 * an action, a service, a channel, a guardrail, a PII policy, a judge, an eval suite. Each is the
 * smallest class that compiles and passes `agboss check` — a placeholder that says what to write —
 * and each with behaviour comes with a draft test of `todo`s, never a test that passes by itself.
 */

/** The workflow the options name, else the application's only one; none when there is none to read. */
export function graphOf(root: string, o: GenerateOptions): WorkflowGraph | undefined {
  try {
    return workflowGraph(root, o);
  } catch (error) {
    if (o.workflow !== undefined) throw error;
    return undefined;
  }
}

export const srcOf = (graph: WorkflowGraph | undefined): string =>
  graph === undefined ? "src" : srcDirOf(graph);

/** One class in `<src>/<folder>/<name>.<ext>.ts` with its draft test beside it. */
export function withDraft(
  path: string,
  content: string,
  className: string,
  decorator: string,
): Changes {
  return {
    create: [
      { path, content },
      draftTestFile(path.replace(/\.ts$/u, ".test.ts"), path, [{ className, decorator }]),
    ],
    modify: [],
  };
}

export const header = (n: FullName, what: string): string => `/** ${n.title} — ${what} */`;

/** `agboss g action <name>-action`: an action with a placeholder input and output. */
export function planAction(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "action");
  const path = `${srcOf(graphOf(root, o))}/actions/${n.kebab}.action.ts`;
  const content = [
    'import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";',
    'import { PlainTextDto, WorkflowStartTextDto } from "@agboss/core/dto";',
    "",
    header(n, "TODO: say what it does and what it changes."),
    "@Action({",
    `  name: "${n.full}",`,
    `  description: "${n.title} (TODO: say what it does)",`,
    '  effect: "read-only", // TODO: set what a repeat of the real action does',
    "  input: { message: WorkflowStartTextDto },",
    "  output: PlainTextDto,",
    "})",
    `export class ${n.pascal}Action implements ActionHandler<${n.pascal}Action> {`,
    `  execute(input: InputOf<${n.pascal}Action>): Promise<OutputOf<${n.pascal}Action>> {`,
    "    // TODO: the real work",
    "    return Promise.resolve({ text: input.message.text });",
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}Action`, "Action");
}

/** `agboss g service <name>-service`: an injectable that says what it does. */
export function planService(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "service");
  const path = `${srcOf(graphOf(root, o))}/services/${n.kebab}.service.ts`;
  const content = [
    'import { Injectable } from "@agboss/core";',
    "",
    header(n, "a service: the I/O, created once by the container."),
    '@Injectable({ effect: "pure" }) // TODO: "reads", "writes-db", "writes-external", … once it does I/O',
    `export class ${n.pascal}Service {`,
    "  // TODO: its methods; their dependencies come through `deps` and the constructor",
    "  describe(): string {",
    `    return "${n.full}";`,
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}Service`, "Injectable");
}

/** `agboss g guardrail <name>-guardrail`: a code guardrail on the answer. */
export function planGuardrail(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "guardrail");
  const path = `${srcOf(graphOf(root, o))}/guardrails/${n.kebab}.guardrail.ts`;
  const content = [
    'import { GuardrailVerdict, OutputGuardrail, type GuardrailContent } from "@agboss/core";',
    "",
    header(n, "checks an answer by code before it leaves."),
    "@OutputGuardrail({",
    `  name: "${n.full}",`,
    `  description: "${n.title} (TODO: what it blocks)",`,
    '  refusal: "I can\'t give that answer.",',
    "})",
    `export class ${n.pascal}Guardrail {`,
    "  check({ text }: GuardrailContent): GuardrailVerdict {",
    "    // TODO: the rule",
    "    return text.length === 0 ? GuardrailVerdict.blocked() : GuardrailVerdict.passed();",
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}Guardrail`, "OutputGuardrail");
}

/** `agboss g pii-policy <name>-pii-policy`: a detector of the project's own identifiers. */
export function planPiiPolicy(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "pii-policy");
  const path = `${srcOf(graphOf(root, o))}/pii-policies/${n.kebab}.pii-policy.ts`;
  const content = [
    'import { PiiAction, PiiPolicy, type PiiMatch, type PiiPolicyHandler } from "@agboss/core";',
    "",
    "const PATTERN = /\\bTODO-\\d+\\b/gu; // TODO: what the identifier looks like",
    "",
    header(n, "finds what must not reach a model; the framework applies the action."),
    "@PiiPolicy({",
    `  name: "${n.full}",`,
    "  action: PiiAction.tokenize(),",
    "})",
    `export class ${n.pascal}PiiPolicy implements PiiPolicyHandler {`,
    "  findMatches(text: string): readonly PiiMatch[] {",
    "    return [...text.matchAll(PATTERN)].map((match) => ({",
    "      start: match.index,",
    "      end: match.index + match[0].length,",
    "    }));",
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}PiiPolicy`, "PiiPolicy");
}

/** `agboss g judge <name>-judge`: a code judge of an answer's text. */
export function planJudge(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "judge");
  const path = `${srcOf(graphOf(root, o))}/judges/${n.kebab}.judge.ts`;
  const content = [
    'import { Judge, JudgeVerdict, type JudgeInput } from "@agboss/core";',
    'import { PlainTextDto } from "@agboss/core/dto";',
    "",
    header(n, "scores an answer by code. Its fixtures are drafts: unsigned, they gate nothing."),
    "@Judge({",
    `  name: "${n.full}",`,
    `  description: "${n.title} (TODO: what it judges)",`,
    "  output: PlainTextDto,",
    "})",
    `export class ${n.pascal}Judge {`,
    "  judge({ output }: JudgeInput<PlainTextDto>): JudgeVerdict {",
    "    // TODO: the rule",
    '    return output.text.length > 0 ? JudgeVerdict.passed() : JudgeVerdict.failed("the answer is empty");',
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}Judge`, "Judge");
}
