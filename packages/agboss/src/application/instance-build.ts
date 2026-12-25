import type { BuildOptions } from "../app/app-deps.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { BuildStatus, type StartedBuild } from "../manifest/build-status.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";

/**
 * The instance's build (#1461, ADR-0042): checked against its manifest before anything starts, loaded only
 * when there is something to check — a project with no manifest and no pinned registry (Day 0, a test) pays
 * one look at the directory. The result is kept by every workflow's deps, the health report and the metrics.
 */

/** A test or a fork says nothing of the build: it is the build of the process that made it. */
export async function buildOf(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
): Promise<StartedBuild> {
  if (seams.build !== undefined) return seams.build;
  const { checkBuildAtStart } = await lazyLoad(import("../manifest/start-check.js"));
  return checkBuildAtStart({
    assembled,
    env: options.processEnv ?? process.env,
    entry: seams.entry ?? process.argv[1],
    hasNoManifest: seams.hasNoManifest,
  });
}

/** What the start log says of the build: nothing for an unattested Day 0, a line for the others. */
export function logBuild(log: FrameworkLog, build: StartedBuild): void {
  if (build.status === BuildStatus.Unattested) return;
  if (build.status === BuildStatus.Attested) {
    log.info("build.attested", `build ${build.buildId ?? ""} is attested`);
    logPackages(log, build);
  } else
    log.warn(
      "build.unattested-start",
      `started UNATTESTED on purpose: ${build.reason ?? ""} — ${(build.problems ?? []).join("; ")}`,
    );
}

/** What the start log says of the framework's packages (#1485): each one's version and commit; an override is a warning. */
function logPackages(log: FrameworkLog, build: StartedBuild): void {
  for (const one of build.packages ?? []) {
    if (one.status === "overridden")
      log.warn(
        "supply-chain.provenance-overridden",
        `${one.name}@${one.version} runs on a signed override: ${one.overrideReason ?? ""}`,
      );
    else
      log.info(
        "supply-chain.provenance-verified",
        `${one.name}@${one.version} was built from commit ${one.commitHash}`,
      );
  }
}
