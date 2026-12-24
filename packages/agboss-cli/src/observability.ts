import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { observabilityFactsOf } from "@agboss/core/internal";
import { commandLineOf } from "./cli/command-line.js";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import {
  requiredText,
  textOption,
  flagOption,
  type CommandContext,
  type CommandHandler,
} from "./cli/context.js";
import { CliError } from "./cli/errors.js";
import { ARTIFACT_FILES, artifactsOf, type ArtifactFile } from "./observability/artifacts.js";
import { inputsOf, type ObservabilityArtifactInputs } from "./observability/inputs.js";
import { verifyArtifacts } from "./observability/verify-artifacts.js";

/**
 * `agboss observability generate | check` (#1612): the application assembled as `agboss describe` assembles it —
 * no instance, no store, no key — its declared names and the metric catalog made into the Collector config, the
 * Prometheus rules and the Grafana dashboard, or the committed ones compared with them.
 */

async function inputsOfApplication(context: CommandContext): Promise<ObservabilityArtifactInputs> {
  const profile = textOption(context.values, "profile");
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, profile, { withoutSecrets: true });
  return inputsOf(
    observabilityFactsOf(assembled),
    textOption(context.values, "prometheus-datasource"),
  );
}

const generateCommand = (dir: string, input: ObservabilityArtifactInputs): string =>
  commandLineOf("observability generate", [
    ["out-dir", dir],
    ["force", true],
    ["prometheus-datasource", input.prometheusDatasourceUid],
  ]);

function generate(context: CommandContext, input: ObservabilityArtifactInputs) {
  const dir = resolve(context.io.cwd, requiredText(context.values, "out-dir"));
  const given = requiredText(context.values, "out-dir");
  const files = artifactsOf(input);
  const existing = ARTIFACT_FILES.filter((file) => existsSync(join(dir, file)));
  const differing = existing.filter(
    (file) => readFileSync(join(dir, file), "utf8") !== files[file],
  );
  if (differing.length > 0 && !flagOption(context.values, "force"))
    throw new CliError(
      "conflict",
      "observability.output-exists",
      `${differing.join(", ")} exist${differing.length === 1 ? "s" : ""} in ${given} and differ from what is generated`,
      { hint: "--force overwrites them", nextCommand: generateCommand(given, input) },
    );
  mkdirSync(dir, { recursive: true });
  const written = ARTIFACT_FILES.filter(
    (file) => !existing.includes(file) || differing.includes(file),
  );
  for (const file of written) writeFileSync(join(dir, file), files[file]);
  for (const file of ARTIFACT_FILES)
    context.say(`${written.includes(file) ? "wrote" : "unchanged"} ${join(given, file)}`);
  return {
    result: { dir: given, files: [...ARTIFACT_FILES], written },
    created: written.map((file) => join(given, file)),
  };
}

function check(context: CommandContext, input: ObservabilityArtifactInputs) {
  const given = requiredText(context.values, "dir");
  const dir = resolve(context.io.cwd, given);
  const read = (file: ArtifactFile): string | undefined =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : undefined;
  const problems = verifyArtifacts(input, read);
  for (const problem of problems) context.say(`[${problem.code}] ${problem.message}`);
  const first =
    problems.find((problem) => problem.code === "observability.artifact-missing") ??
    problems.find((problem) => problem.code === "observability.invalid-cluster-aggregation") ??
    problems[0];
  if (first === undefined) {
    context.say(`the artifacts in ${given} match the application`);
    return { result: { dir: given, problems: [] } };
  }
  return {
    result: { dir: given, problems },
    failure: new CliError("language", first.code, first.message, {
      nextCommand: generateCommand(given, input),
      details: { problems: problems.map(({ code, file }) => ({ code, file })) },
    }),
  };
}

export const handle: CommandHandler = async (context) => {
  const [sub] = context.positionals;
  const input = await inputsOfApplication(context);
  return sub === "generate" ? generate(context, input) : check(context, input);
};
