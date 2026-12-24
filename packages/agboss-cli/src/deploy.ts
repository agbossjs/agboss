import { join } from "node:path";
import {
  checkDeployment,
  deployFactsOf,
  DeploySeverity,
  DeployTarget,
  generateDeployment,
  manifestsOf,
  readDeployment,
  type DeployFacts,
  type DeployProblem,
  type DeployRequest,
  type GeneratedFile,
} from "@agboss/core/internal";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import {
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { delivered, manifestsAt } from "./cli/deploy-files.js";
import {
  countOption,
  deployRequestOf,
  drainTimeoutOption,
  workloadsOption,
} from "./cli/deploy-options.js";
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
    { drainTimeout: drainTimeoutOption(context) },
  );
}

const lineOf = (problem: DeployProblem): string => `[${problem.code}] ${problem.message}`;

const isError = ({ severity }: DeployProblem): boolean => severity === DeploySeverity.Error;
const isUnverified = ({ severity }: DeployProblem): boolean =>
  severity === DeploySeverity.Unverified;
const isWarning = ({ severity }: DeployProblem): boolean => severity === DeploySeverity.Warning;

/** Why the manifests are no pass: a rule that is broken (exit 3) before a point that is not established (exit 10); `undefined` for a pass. */
function failureOf(problems: readonly DeployProblem[]): CliError | undefined {
  const broken = problems.filter(isError);
  const open = problems.filter(isUnverified);
  const [first] = [...broken, ...open];
  if (first === undefined) return undefined;
  const advice = {
    details: { problems: [...broken, ...open].map(({ code, file }) => ({ code, file })) },
  };
  return broken.length > 0
    ? new CliError("language", first.code, first.message, advice)
    : new CliError(
        "unverified",
        first.code,
        `no rule is broken, but ${String(open.length)} point(s) are not verified: ${first.message}`,
        advice,
      );
}

const verdictOf = (problems: readonly DeployProblem[]): "agrees" | "unverified" | "broken" => {
  if (problems.some(isError)) return "broken";
  return problems.some(isUnverified) ? "unverified" : "agrees";
};

/** Prints what keeps the manifests from a pass, a line for each, with its file when that is not established. */
function sayProblems(context: CommandContext, problems: readonly DeployProblem[]): void {
  for (const problem of problems.filter(isError)) context.say(lineOf(problem));
  for (const problem of problems.filter(isUnverified))
    context.say(`not verified: ${problem.file}: ${lineOf(problem)}`);
}

/** What the generated manifests break, or leave unchecked: every rule but the Cloud Run grace, which a manifest cannot satisfy for the application. */
function problemsOf(files: readonly GeneratedFile[], facts: DeployFacts): readonly DeployProblem[] {
  const read = readDeployment(manifestsOf(files));
  return [...read.problems, ...checkDeployment(read.units, facts)].filter(
    (problem) => problem.code !== "deploy.cloud-run-grace-exceeded",
  );
}

const KEDA_WARNING =
  "--min-replicas 0 on Kubernetes needs a KEDA trigger that wakes the worker from the store: agboss does not write it yet (a follow-up of #786)";

const needsKeda = ({ target, minReplicas }: DeployRequest): boolean =>
  target === DeployTarget.Kubernetes && minReplicas === 0;

async function generate(context: CommandContext): Promise<CommandOutcome> {
  const facts = await factsOfApplication(context);
  const request = deployRequestOf(context, facts);
  const { files, warnings, problems: unusable } = generateDeployment(facts, request);
  const problems = unusable.length > 0 ? unusable : problemsOf(files, facts);
  const refused = failureOf(problems);
  if (refused !== undefined) {
    sayProblems(context, problems);
    throw refused;
  }
  const written = delivered(context, files);
  const output = textOption(context.values, "output") ?? "";
  return {
    result: {
      target: request.target,
      topology: request.topology,
      files: files.map(({ path }) => path),
      written,
    },
    warnings: [...warnings, ...problems.map(lineOf), ...(needsKeda(request) ? [KEDA_WARNING] : [])],
    ...(written.length === 0 ? {} : { created: written.map((path) => join(output, path)) }),
  };
}

const folderProblem =
  (given: string) =>
  (folder: string): DeployProblem => ({
    code: "deploy.workload-not-checked",
    severity: DeploySeverity.Unverified,
    file: join(given, folder),
    message: `${join(given, folder)} is a folder of its own, whose manifests are not read: check it by its path`,
  });

/** What became of the connection budget: with no limit given a pass does not say that the pools fit. */
function budgetOf(
  { backend }: DeployFacts,
  limit: number | undefined,
): "checked" | "not-checked" | "not-needed" {
  if (backend === undefined || backend === "sqlite") return "not-needed";
  return limit === undefined ? "not-checked" : "checked";
}

/** The verdict on the manifests at `given`, printed: what `agboss deploy check` and `agboss check --deployment` answer. */
export async function deploymentVerdict(
  context: CommandContext,
  given: string,
): Promise<CommandOutcome> {
  const facts = await factsOfApplication(context);
  const maxDbConnections =
    textOption(context.values, "max-db-connections") === undefined
      ? undefined
      : countOption(context, "max-db-connections", 1, 1);
  const { files, folders } = manifestsAt(context, given);
  const read = readDeployment(files, { workloads: workloadsOption(context) });
  const problems = [
    ...read.problems,
    ...folders.map(folderProblem(given)),
    ...checkDeployment(read.units, facts, { maxDbConnections }),
  ];
  const failure = failureOf(problems);
  const warnings = problems.filter(isWarning).map(lineOf);
  sayProblems(context, problems);
  const result = {
    path: given,
    verdict: verdictOf(problems),
    connectionBudget: budgetOf(facts, maxDbConnections),
    workloads: read.units.map(({ name, role }) => ({ name, role })),
    problems,
  };
  if (failure !== undefined) return { result, warnings, failure };
  const said = [
    `the manifests in ${given} agree with the application`,
    ...(warnings.length === 0 ? [] : [`${String(warnings.length)} warning(s)`]),
    ...(result.connectionBudget === "not-checked"
      ? ["the connection budget was not checked: give --max-db-connections"]
      : []),
  ];
  context.say(said.join("; "));
  return { result, warnings };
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
