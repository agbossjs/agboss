import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  checkFederation,
  contractsOf,
  describedDataOf,
  federationMemberOf,
  readResumeSnapshots,
  restingPointsOf,
  restingProblems,
  FederationProblemCode,
  type FederationMember,
  type FederationProblem,
} from "@agboss/core/internal";
import type { AssembledApplication } from "@agboss/core/internal";
import type { CommandContext } from "./context.js";
import type { CheckProblem } from "./check-problems.js";
import { CliError } from "./errors.js";

/**
 * The compatibility layer, `agboss check --against <path>…` (#398 PR 4, #1464; the option repeats), or the `compatibility.against` lines of `gates.yaml`: the application's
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
      const text = readFileSync(file, "utf8");
      const reading = federationMemberOf(text, shown);
      if (reading.kind === "member") members.push(reading.member);
      // a file of resume snapshots (an export of a store) is no federation member: the resume layer reads it
      else if (readResumeSnapshots(text).kind === "none")
        problems.push(unreadable(shown, reading.reason));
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

/** What each file of the paths says of resume snapshots. */
function resumeFilesOf(cwd: string, given: readonly string[]) {
  return given.flatMap((entry) => {
    let files: readonly string[];
    try {
      files = filesOf(path.resolve(cwd, entry));
    } catch {
      return [];
    }
    return files.map((file) => ({
      file: path.relative(cwd, file) || file,
      reading: readResumeSnapshots(readFileSync(file, "utf8")),
    }));
  });
}

type ResumeFile = ReturnType<typeof resumeFilesOf>[number];

/** The files that claim to be resume snapshots and are not readable ones: a newer format is named by its own code, never guessed. */
const unreadableSnapshots = (files: readonly ResumeFile[]): readonly CheckProblem[] =>
  files.flatMap(({ file, reading }): CheckProblem[] =>
    reading.kind === "invalid"
      ? [
          {
            file,
            code:
              reading.isNewer === true ? "resume.newer-snapshot-format" : "resume.snapshot-invalid",
            message: reading.reason,
          },
        ]
      : [],
  );

/** The snapshots of this application the files hold, with the counts of an export. */
const earlierSnapshots = (files: readonly ResumeFile[], application: string) =>
  files.flatMap(({ file, reading }) =>
    reading.kind === "snapshots"
      ? reading.snapshots
          .filter((one) => one.snapshot.application === application)
          .map((one) => ({ file, ...one }))
      : [],
  );

/** `1 execution rests here`, `14 executions rest here`; nothing when the snapshot carries no counts. */
const restsText = (count: number | undefined): string =>
  count === undefined
    ? ""
    : ` — ${String(count)} execution${count === 1 ? " rests" : "s rest"} here`;

/**
 * The resume layer (#1465, ADR-0043): for every point where an execution of an earlier build rests — its snapshot from
 * a `describe --json` file, or from `agboss snapshots export`, which says how many rest at each — the new build must be
 * able to continue it. Each point it cannot is a problem naming the node, the reason and how many executions rest there.
 */
function resumeProblems(
  context: CommandContext,
  file: string,
  assembled: AssembledApplication,
  given: readonly string[],
): readonly CheckProblem[] {
  const own = describedDataOf(assembled, "base");
  const next = {
    snapshotFormatVersion: own.snapshotFormatVersion,
    application: assembled.name,
    workflows: Object.fromEntries(own.workflows.map((one) => [one.name, one.resumeContracts])),
  } as const;
  const files = resumeFilesOf(context.io.cwd, given);
  return [...unreadableSnapshots(files), ...resumeFindings(files, assembled.name, own, next)];
}

/** The points an execution of an earlier build cannot continue under the new one. */
function resumeFindings(
  files: readonly ResumeFile[],
  application: string,
  own: ReturnType<typeof describedDataOf>,
  next: Parameters<typeof restingProblems>[1],
): readonly CheckProblem[] {
  return earlierSnapshots(files, application).flatMap((earlier) => {
    if (earlier.snapshotHash === own.snapshotHash) return [];
    const counts = new Map(
      earlier.resting.map((one) => [`${one.workflow}\u0000${one.node}`, one.count] as const),
    );
    return restingPointsOf(earlier.snapshot).flatMap((point) => {
      const count = counts.get(`${point.workflow}\u0000${point.node}`);
      // an export lists only where executions rest: a point with none is no problem
      if (earlier.resting.length > 0 && count === undefined) return [];
      return restingProblems(earlier.snapshot, next, point).map((found): CheckProblem => ({
        file: earlier.file,
        code: found.code,
        message: `${found.workflow} › ${found.node}: ${found.message}${restsText(count)}`,
      }));
    });
  });
}

/** The application against the snapshots the command line names. */
export function compatibilityFindings(
  context: CommandContext,
  file: string,
  assembled: AssembledApplication,
  given: readonly string[],
): CompatibilityFindings {
  if (given.length === 0)
    throw new CliError(
      "usage",
      "compatibility.no-snapshots",
      "the compatibility layer needs the snapshots to compare with: files or folders of agboss describe --json output (agboss check --against <path>, or compatibility.against in gates.yaml)",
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
  const resume = resumeProblems(context, file, assembled, given);
  return {
    problems: [
      ...problems,
      ...found.filter((one) => !one.warning).map((one) => one.problem),
      ...resume,
    ],
    warnings: found.filter((one) => one.warning).map((one) => one.problem),
  };
}
