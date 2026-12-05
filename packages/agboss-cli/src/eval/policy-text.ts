import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JudgeGateTrigger } from "@agboss/core/internal";
import type { CommandContext } from "../cli/context.js";
import { baseRefOf, textAtRef } from "./baseline-presence.js";

/**
 * The text of the project's `gates.yaml` a ttl is read from (#863 part C). A pull request's own working tree is the change
 * under review, which could raise its own replay window: a pull request reads the policy of the BASE branch (`--base <ref>`,
 * through git), and none without one; every other trigger reads the working tree's.
 */
export function policyTextOf(
  context: CommandContext,
  root: string,
  trigger: JudgeGateTrigger,
): string | undefined {
  const names = ["gates.yaml", "gates.yml"].map((name) => join(root, name));
  if (trigger === JudgeGateTrigger.PullRequest) {
    const ref = baseRefOf(context, "eval run");
    if (ref === undefined) return undefined;
    for (const name of names) {
      const text = textAtRef(context.io.cwd, ref, name);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  const file = names.find(existsSync);
  return file === undefined ? undefined : readFileSync(file, "utf8");
}
