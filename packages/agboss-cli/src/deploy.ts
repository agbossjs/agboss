import { join } from "node:path";
import {
  buildRefusalOf,
  checkBuildAtStart,
  checkDeployment,
  deployFactsOf,
  DeploySeverity,
  DeployTarget,
  generateDeployment,
  generateHelmChart,
  manifestsOf,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
  type DeployProblem,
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

/** How the application starts from here, which names its build; `undefined` when it would not start, as an unattested one where a signer is required. */
async function startedBuildOf(
  { io, warn }: CommandContext,
  assembled: Awaited<ReturnType<typeof assembleApplication>>,
  entry: string,
) {
  try {
    return await checkBuildAtStart({ assembled, env: io.env, cwd: io.cwd, entry });
  } catch (error) {
    const refusal = buildRefusalOf(error);
    if (refusal === undefined) throw error;
    warn(`the build is not known, and the wake query of KEDA names none: ${refusal}`);
    return undefined;
  }
}

async function factsOfApplication(context: CommandContext): Promise<DeployFacts> {
  const loaded = await loadCliApplication(context);
  const profile = textOption(context.values, "profile");
  const assembled = await assembleApplication(context, loaded, profile, { withoutSecrets: true });
  return deployFactsOf(assembled, {
    drainTimeout: drainTimeoutOption(context),
    build: await startedBuildOf(context, assembled, loaded.path.file),
  });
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

/** `--max-db-connections`: the budget is checked when it is given. */
const budgetOf = (context: CommandContext): DeployCheckOptions => ({
  maxDbConnections:
    textOption(context.values, "max-db-connections") === undefined
      ? undefined
      : countOption(context, "max-db-connections", 1, 1),
});

/** What the generated manifests break, or leave unchecked: every rule but the Cloud Run grace, which a manifest cannot satisfy for the application. */
function problemsOf(
  files: readonly GeneratedFile[],
  facts: DeployFacts,
  options: DeployCheckOptions,
): readonly DeployProblem[] {
  const read = readDeployment(manifestsOf(files));
  return [...read.problems, ...checkDeployment(read.units, facts, options)].filter(
    (problem) => problem.code !== "deploy.cloud-run-grace-exceeded",
  );
}

/** Says, when `--drain-timeout` is not given, which drain the grace was counted with: the host may give `serveAppHttp` another. */
function sayDrain(context: CommandContext, facts: DeployFacts) {
  const seconds = facts.drainTimeoutMs / 1000;
  const isAssumed = drainTimeoutOption(context) === undefined;
  if (isAssumed)
    context.say(
      `counted with a drain of ${String(seconds)} s, the default of serveAppHttp: pass --drain-timeout when the application is given another`,
    );
  return { seconds, isAssumed };
}

// Stryker disable next-line BooleanLiteral: equivalent — handle always passes sub === "helm" explicitly
async function generate(context: CommandContext, isHelm = false): Promise<CommandOutcome> {
  const facts = await factsOfApplication(context);
  const request = deployRequestOf(context, facts, isHelm ? DeployTarget.Kubernetes : undefined);
  const base = generateDeployment(facts, request);
  const problems =
    base.problems.length > 0 ? base.problems : problemsOf(base.files, facts, budgetOf(context));
  const refused = failureOf(problems);
  if (refused !== undefined) {
    sayProblems(context, problems);
    throw refused;
  }
  const { files, warnings } = isHelm ? generateHelmChart(facts, request) : base;
  const written = delivered(context, files);
  const drainTimeout = sayDrain(context, facts);
  const output = textOption(context.values, "output") ?? "";
  return {
    result: {
      target: isHelm ? "helm" : request.target,
      topology: request.topology,
      files: files.map(({ path }) => path),
      written,
      drainTimeout,
    },
    warnings: [...warnings, ...problems.map(lineOf)],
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
function budgetStateOf(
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
  const options = budgetOf(context);
  const { files, folders } = manifestsAt(context, given);
  const read = readDeployment(files, { workloads: workloadsOption(context) });
  const problems = [
    ...read.problems,
    ...folders.map(folderProblem(given)),
    ...checkDeployment(read.units, facts, options),
  ];
  const failure = failureOf(problems);
  const warnings = problems.filter(isWarning).map(lineOf);
  sayProblems(context, problems);
  const drainTimeout = sayDrain(context, facts);
  const result = {
    path: given,
    verdict: verdictOf(problems),
    connectionBudget: budgetStateOf(facts, options.maxDbConnections),
    workloads: read.units.map(({ name, role }) => ({ name, role })),
    problems,
    drainTimeout,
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
  if (sub === "generate" || sub === "helm") return generate(context, sub === "helm");
  if (path === undefined)
    throw usageError(
      context.command,
      "usage.missing-argument",
      "pass the manifests: a file or a folder",
    );
  return deploymentVerdict(context, path);
};
