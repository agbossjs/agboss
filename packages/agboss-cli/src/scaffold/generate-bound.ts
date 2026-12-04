import { ScaffoldError } from "./errors.js";
import type { GenerateOptions } from "./generate.js";
import { graphOf, srcOf, withDraft, header } from "./generate-components.js";
import { fullNameOf } from "./names.js";
import { importPath, ofKind } from "./workflow-graph.js";
import type { Changes } from "./write.js";

/**
 * The components `agboss generate` writes that name a class of the workflow (#998): a channel serves
 * a `@ToolApproval` or an `@ExternalTask`, an eval suite starts at a `@WorkflowStart`.
 */

/** `agboss g channel <name>-channel --target <ToolApproval or ExternalTask class>`: the transport of a pause. */
export function planChannel(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "channel");
  const graph = graphOf(root, o);
  if (graph === undefined || o.target === undefined)
    throw new ScaffoldError(
      "channel needs --target <class> and a workflow that reaches it (--workflow <name>)",
    );
  const target = [...ofKind(graph, "ToolApproval"), ...ofKind(graph, "ExternalTask")].find(
    (one) => one.className === o.target,
  );
  if (target === undefined)
    throw new ScaffoldError(
      `${graph.module.path}: no @ToolApproval or @ExternalTask class "${o.target}" is imported — a channel serves one of them`,
    );
  const path = `${srcOf(graph)}/channels/${n.kebab}.channel.ts`;
  const content = [
    'import { Channel, ChannelOutcome, type ChannelAsk } from "@agboss/core";',
    'import { days } from "@agboss/core/units";',
    `import { ${target.className} } from "${importPath(path, target.path)}";`,
    "",
    header(n, `asks where ${target.className} pauses.`),
    "@Channel({",
    `  name: "${n.full}",`,
    `  description: "${n.title} (TODO: where it asks)",`,
    `  target: ${target.className},`,
    "  ttl: days(1),",
    "})",
    `export class ${n.pascal}Channel {`,
    `  send(ask: ChannelAsk<${target.className}>): Promise<ChannelOutcome<${target.className}>> {`,
    "    // TODO: tell the person (ask.pauseId is the idempotency key), then wait for app.resume",
    "    void ask;",
    "    return Promise.resolve(ChannelOutcome.awaitReply());",
    "  }",
    "}",
    "",
  ].join("\n");
  return withDraft(path, content, `${n.pascal}Channel`, "Channel");
}

/** `agboss g eval-suite <name>-eval-suite --workflow <name>`: a suite with no case yet (cases are drafted, never signed). */
export function planEvalSuite(root: string, name: string, o: GenerateOptions): Changes {
  const n = fullNameOf(name, "eval-suite");
  const graph = graphOf(root, o);
  const [start] = graph === undefined ? [] : ofKind(graph, "WorkflowStart");
  if (graph === undefined || start === undefined)
    throw new ScaffoldError("eval-suite needs a workflow with a start: pass --workflow <name>");
  const path = `${srcOf(graph)}/eval-suites/${n.kebab}.eval-suite.ts`;
  const content = [
    'import { EvalSuite } from "@agboss/core/eval";',
    `import { ${start.className} } from "${importPath(path, start.path)}";`,
    "",
    header(
      n,
      "add cases with `agboss generate eval-case`; every case starts as a draft nobody signed.",
    ),
    "@EvalSuite({",
    `  name: "${n.full}",`,
    `  description: "${n.title} (TODO: what it measures)",`,
    `  start: ${start.className},`,
    "  cases: [],",
    "})",
    `export class ${n.pascal}EvalSuite {}`,
    "",
  ].join("\n");
  return { create: [{ path, content }], modify: [] };
}
