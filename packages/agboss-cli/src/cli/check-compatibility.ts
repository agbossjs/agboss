import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  checkFederation,
  contractsOf,
  federationMemberOf,
  FederationProblemCode,
  type FederationMember,
  type FederationProblem,
} from "@agboss/core/internal";
import type { AssembledApplication } from "@agboss/core/internal";
import { flagOption, type CommandContext } from "./context.js";
import type { CheckProblem } from "./check-problems.js";
import { CliError } from "./errors.js";

/**
 * The compatibility layer, `agboss check --against <snapshot…>` (#398 PR 4, #1464): the application's
 * declared contracts against the `agboss describe --json` snapshots of other builds — a neighbour's,
 * or the project's own earlier one — files, or folders of `*.json`, read from disk only: the check
 * opens no store and no network. `[federation.incompatible-schema]` and `[federation.missing-target]`
 * name their blast radius, the workflows of the consumer that use the contract; an earlier snapshot
 * of the project itself checks that a changed export has a new version
 * (`[federation.version-not-bumped]`, a warning of this layer: an error only where the gate's
 * policy says `compatibility: { warnings: error }`).
 */

/** The snapshot files a path names: itself, or every `*.json` under a folder, in name order. */
function filesOf(given: string): readonly string[] {
  if (!statSync(given).isDirectory()) return [given];
  return readdirSync(given, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(given, name));
}

/** A snapshot that cannot be read, as a problem of its file. */
const unreadable = (file: string, reason: string): CheckProblem => ({
  file,
  code: FederationProblemCode.SnapshotSchema,
  message: reason,
});

/** Every member the paths name, and the problems of those that are not snapshots. */
function membersOf(
  cwd: string,
  given: readonly string[],
): { readonly members: FederationMember[]; readonly problems: CheckProblem[] } {
  const members: FederationMember[] = [];
  const problems: CheckProblem[] = [];
  for (const entry of given) {
    const absolute = path.resolve(cwd, entry);
    let files: readonly string[];
    try {
      files = filesOf(absolute);
    } catch {
      problems.push(unreadable(entry, "no such file or folder"));
      continue;
    }
    for (const file of files) {
      const shown = path.relative(cwd, file) || file;
      const reading = federationMemberOf(readFileSync(file, "utf8"), shown);
      if (reading.kind === "member") members.push(reading.member);
      else problems.push(unreadable(shown, reading.reason));
    }
  }
  return { members, problems };
}

/** `shop-application › quote-workflow (ask-billing-tool)`, one per use. */
const radiusText = ({ blastRadius }: FederationProblem): string =>
  blastRadius.length === 0
    ? ""
    : ` — affects ${blastRadius
        .map((use) => `${use.application} › ${use.workflow} (${use.tool})`)
        .join(", ")}`;

const problemOf = (problem: FederationProblem): CheckProblem => ({
  file: problem.file,
  code: problem.code,
  message: `${problem.consumer === "" ? problem.producer : `${problem.consumer} → ${problem.producer}`}: ${problem.message}${radiusText(problem)}`,
  blastRadius: problem.blastRadius,
});

const counted = (count: number, noun: string): string =>
  `${String(count)} ${noun}${count === 1 ? "" : "s"}`;

/** What the compatibility layer found: errors fail the layer, warnings only where the policy says. */
export interface CompatibilityFindings {
  readonly problems: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
}

/** The application against the snapshots the command line names. */
export function compatibilityFindings(
  context: CommandContext,
  file: string,
  assembled: AssembledApplication,
): CompatibilityFindings {
  const given = context.positionals;
  if (given.length === 0)
    throw new CliError(
      "usage",
      "compatibility.no-snapshots",
      "agboss check --against needs the snapshots to compare with: files or folders of agboss describe --json output",
    );
  const { members, problems } = membersOf(context.io.cwd, given);
  const current = {
    name: assembled.name,
    version: assembled.version,
    file,
    contracts: contractsOf(assembled),
  };
  const report = checkFederation(current, members);
  context.say(
    `compatibility: ${counted(report.applications.length, "application")}, ${counted(report.contracts, "consumed contract")} compared`,
  );
  const found = report.problems.map((problem) => ({
    warning: problem.isWarning,
    problem: problemOf(problem),
  }));
  return {
    problems: [...problems, ...found.filter((one) => !one.warning).map((one) => one.problem)],
    warnings: found.filter((one) => one.warning).map((one) => one.problem),
  };
}

/** Snapshots given without `--against`: a usage error, never silently ignored. */
export function requireAgainstFlag(context: CommandContext): void {
  if (context.positionals.length === 0 || flagOption(context.values, "against")) return;
  throw new CliError(
    "usage",
    "check.unexpected-argument",
    `agboss check takes no ${context.positionals.join(" ")} — snapshots go with --against`,
  );
}
