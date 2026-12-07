import type { PackageProvenance } from "@agboss/core/internal";
import { networkPorts } from "../supply-chain/network-ports.js";
import { supplyChainOf } from "../supply-chain/stage.js";
import { DEFAULT_REGISTRY } from "../supply-chain/verify-package.js";
import { applicationPathOf } from "./application-path.js";
import { trustedEnvOf, type CommandContext } from "./context.js";
import { CliError, EXIT_CODES } from "./errors.js";
import { gateFailure } from "./gate-check.js";
import type { Stop } from "./gate-stop.js";
import type { GatesPolicy } from "./gates-policy.js";
import { rootOf } from "../eval/surfaces-cli.js";

/**
 * The `supply-chain` stage of `gate run protected|release` (#1485, decision 66): after `gate check` and before
 * the tests, the eval and the build, so a compromised `@agboss/*` package never runs with the project's secrets.
 * Every package of the scope the lockfile resolves is verified against npm's Sigstore provenance, and what is
 * found goes to the manifest as `packageProvenance`. A failure is exit 7, `failedStage: "supply-chain"`.
 */

/** What the stage reports. */
export interface SupplyChainStage {
  readonly report: {
    readonly stage: string;
    readonly status: "passed" | "failed";
    readonly exitCode: number;
  };
  readonly provenance?: PackageProvenance;
  readonly stop?: Stop;
  readonly said?: string;
}

/** Whether `text` is an https URL (parsed, not matched by its first characters). */
function isHttps(text: string | undefined): boolean {
  try {
    // no text is the text "undefined", which is no URL
    return new URL(String(text)).protocol === "https:";
  } catch {
    // no URL: not https
  }
  return false;
}

/** The registry the attestations are asked of: npm's, or the one `npm_config_registry` names (https only). */
function registryOf(context: CommandContext): string {
  const named = trustedEnvOf(context.io).npm_config_registry;
  return isHttps(named) ? (named ?? DEFAULT_REGISTRY) : DEFAULT_REGISTRY;
}

/** Runs the stage; the ports are the injected ones of a test, else the network's. */
export async function supplyChainStage(
  context: CommandContext,
  policy: GatesPolicy,
): Promise<SupplyChainStage> {
  const root = rootOf(context, applicationPathOf(context).file);
  const result = await supplyChainOf({
    root,
    allowed: policy.supplyChain?.allowUnverifiedPackages ?? [],
    registry: registryOf(context),
    ports: context.io.supplyChain ?? networkPorts(root),
  });
  for (const problem of result.problems) context.say(`[${problem.code}] ${problem.message}`);
  const names = Object.entries(result.provenance.packages);
  for (const [name, one] of names)
    if (one.status === "overridden")
      context.say(
        `[supply-chain.provenance-overridden] ${name}@${one.version} is not verified: ${one.overrideReason ?? ""}`,
      );
  if (result.problems.length === 0)
    return {
      report: { stage: "supply-chain", status: "passed", exitCode: 0 },
      provenance: result.provenance,
      said: `supply-chain ${String(names.length)} package(s)`,
    };
  const failure: CliError = gateFailure(result.problems.length, "supply-chain");
  return {
    report: { stage: "supply-chain", status: "failed", exitCode: EXIT_CODES.gate },
    stop: { failure, failedStage: "supply-chain" },
  };
}
