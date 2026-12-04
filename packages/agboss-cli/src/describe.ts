import {
  applicationDataOf,
  childSourcesIn,
  describeAssembledApplication,
  workflowDataOf,
} from "@agboss/core/internal";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import { textOption, type CommandHandler } from "./cli/context.js";

/**
 * `agboss describe [--output <file>] [--profile <p>] [--json]` — the whole application (#268 AC4): its
 * tree of workflows, starts and children, implementations, model providers, channels and budgets,
 * then every workflow in the order it runs them (the listed ones, then their child
 * workflows); no API key or network needed. `--output` writes the description (JSON) to a file and
 * says only where (#1494: a large output never floods an agent's context).
 */
export const handle: CommandHandler = async (context) => {
  const profile = textOption(context.values, "profile");
  const output = textOption(context.values, "output");
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, profile);
  const data = () => ({
    application: applicationDataOf(assembled),
    workflows: assembled.workflows.map((workflow) =>
      workflowDataOf(workflow, profile ?? "base", childSourcesIn(assembled.workflows)),
    ),
  });
  if (output !== undefined) {
    const file = resolve(context.io.cwd, output);
    const text = `${JSON.stringify(data(), null, 2)}\n`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    context.say(
      `described ${loaded.path.shown}: ${output} (${String(Buffer.byteLength(text))} bytes)`,
    );
    return { result: { output, bytes: Buffer.byteLength(text) } };
  }
  if (!context.json) {
    describeAssembledApplication(assembled, {
      source: loaded.path.shown,
      profile: profile ?? "base",
    }).forEach(context.say);
    return {};
  }
  return { result: data() };
};
