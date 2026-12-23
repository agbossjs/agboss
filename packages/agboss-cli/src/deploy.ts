import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkDeployment,
  defaultImageOf,
  deployFactsOf,
  DeploySeverity,
  DeployTarget,
  generateDeployment,
  readDeployment,
  type DeployFacts,
  type DeployProblem,
  type GeneratedFile,
} from "@agboss/core/internal";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import {
  flagOption,
  requiredText,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";

/**
 * `agboss deploy generate | check` (#1617): the application assembled as `agboss describe` assembles it — no instance,
 * no store, no key — its shutdown, probes and pool made into manifests, or the manifests proved against them.
 */

async function factsOfApplication(context: CommandContext): Promise<DeployFacts> {
  const loaded = await loadCliApplication(context);
  const profile = textOption(context.values, "profile");
  return deployFactsOf(
    await assembleApplication(context, loaded, profile, { withoutSecrets: true }),
  );
}

function countOption(
  context: CommandContext,
  name: string,
  fallback: number,
  least: number,
): number {
  const given = textOption(context.values, name);
  if (given === undefined) return fallback;
  const count = Number(given);
  if (Number.isInteger(count) && count >= least) return count;
  throw usageError(
    context.command,
    "usage.option-value",
    `option --${name} needs a whole number of at least ${String(least)}, not "${given}"`,
  );
}

const lineOf = (problem: DeployProblem): string => `[${problem.code}] ${problem.message}`;

const failureOf = (problems: readonly DeployProblem[], where: string): CliError => {
  const [first] = problems;
  return new CliError("language", first?.code ?? "deploy.failed", first?.message ?? where, {
    details: { problems: problems.map(({ code, file }) => ({ code, file })) },
  });
};

/** What the generator refuses to write: every rule but the Cloud Run grace, which a manifest cannot satisfy for the application. */
function refusedOf(files: readonly GeneratedFile[], facts: DeployFacts): readonly DeployProblem[] {
  const read = readDeployment(files.map(({ path, content }) => ({ path, text: content })));
  return [...read.problems, ...checkDeployment(read.units, facts)].filter(
    (problem) => problem.code !== "deploy.cloud-run-grace-exceeded",
  );
}

function write(context: CommandContext, dir: string, files: readonly GeneratedFile[]): string[] {
  const root = resolve(context.io.cwd, dir);
  const differing = files.filter(
    ({ path, content }) =>
      existsSync(join(root, path)) && readFileSync(join(root, path), "utf8") !== content,
  );
  if (differing.length > 0 && !flagOption(context.values, "force"))
    throw new CliError(
      "conflict",
      "deploy.output-exists",
      `${differing.map(({ path }) => path).join(", ")} exist in ${dir} and differ from what is generated`,
      { hint: "--force overwrites them" },
    );
  mkdirSync(root, { recursive: true });
  const written = files.filter(
    ({ path }) => !existsSync(join(root, path)) || differing.some((one) => one.path === path),
  );
  for (const { path, content } of written) writeFileSync(join(root, path), content);
  return written.map(({ path }) => path);
}

async function generate(context: CommandContext): Promise<CommandOutcome> {
  const facts = await factsOfApplication(context);
  const target = requiredText(context.values, "target") as DeployTarget;
  const min = countOption(context, "min-replicas", 1, 0);
  const max = countOption(context, "max-replicas", facts.backend === "sqlite" ? 1 : 4, 1);
  if (min > max)
    throw usageError(
      context.command,
      "usage.option-value",
      `--min-replicas ${String(min)} is above --max-replicas ${String(max)}`,
    );
  const request = {
    target,
    topology:
      textOption(context.values, "topology") === "split"
        ? ("split" as const)
        : ("unified" as const),
    minReplicas: min,
    maxReplicas: max,
    image: textOption(context.values, "image") ?? defaultImageOf(facts),
  };
  const generated = generateDeployment(facts, request);
  const refused = refusedOf(generated.files, facts);
  if (refused.length > 0) {
    refused.forEach((problem) => context.say(lineOf(problem)));
    throw failureOf(refused, "the manifests break a rule");
  }
  const warnings = [...generated.warnings];
  if (target === DeployTarget.Kubernetes && min === 0)
    warnings.push(
      "--min-replicas 0 on Kubernetes needs a KEDA trigger that wakes the worker from the store: agboss does not write it yet (a follow-up of #786)",
    );
  const output = textOption(context.values, "output");
  const written = output === undefined ? [] : write(context, output, generated.files);
  for (const { path, content } of generated.files) {
    if (output === undefined) context.say(`# ${path}\n${content}`);
    else context.say(`${written.includes(path) ? "wrote" : "unchanged"} ${join(output, path)}`);
  }
  return {
    result: {
      target,
      topology: request.topology,
      files: generated.files.map(({ path }) => path),
      written,
    },
    warnings,
    ...(written.length === 0 ? {} : { created: written.map((path) => join(output ?? "", path)) }),
  };
}

const MANIFEST = /\.(ya?ml|json)$/;

function manifestsAt(context: CommandContext, given: string) {
  const path = resolve(context.io.cwd, given);
  if (!existsSync(path))
    throw usageError(context.command, "deploy.path-not-found", `${given} does not exist`);
  const names = statSync(path).isDirectory()
    ? readdirSync(path)
        .filter((name) => MANIFEST.test(name))
        .sort()
    : [""];
  return names.map((name) => ({
    path: name === "" ? given : join(given, name),
    text: readFileSync(name === "" ? path : join(path, name), "utf8"),
  }));
}

/** The verdict on the manifests at `given`, printed: what `agboss deploy check` and `agboss check --deployment` answer. */
export async function deploymentVerdict(
  context: CommandContext,
  given: string,
): Promise<CommandOutcome> {
  const facts = await factsOfApplication(context);
  const limit = textOption(context.values, "max-db-connections");
  const read = readDeployment(manifestsAt(context, given));
  const problems = [
    ...read.problems,
    ...checkDeployment(read.units, facts, {
      maxDbConnections:
        limit === undefined ? undefined : countOption(context, "max-db-connections", 1, 1),
    }),
  ];
  problems.forEach((problem) => context.say(lineOf(problem)));
  const errors = problems.filter(({ severity }) => severity === DeploySeverity.Error);
  const result = {
    path: given,
    workloads: read.units.map(({ name, role }) => ({ name, role })),
    problems,
  };
  if (errors.length === 0) {
    context.say(`the manifests in ${given} agree with the application`);
    return { result };
  }
  return { result, failure: failureOf(errors, given) };
}

export const handle: CommandHandler = async (context) => {
  const [sub, path] = context.positionals;
  if (sub === "generate") return generate(context);
  if (path === undefined)
    throw usageError(
      context.command,
      "usage.missing-argument",
      "pass the manifests: a file or a folder",
    );
  return deploymentVerdict(context, path);
};
