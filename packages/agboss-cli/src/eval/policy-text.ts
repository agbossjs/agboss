import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JudgeGateTrigger, judgeGateTtlOf, policyOfYaml } from "@agboss/core/internal";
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

interface Lines {
  readonly replayCacheTtl?: unknown;
  readonly eval?: { readonly replayCacheTtl?: unknown };
  readonly gates?: Record<
    string,
    { readonly eval?: { readonly replayCacheTtl?: unknown; readonly replayCache?: unknown } } | null
  >;
}

const sectionOf = (policy: Lines | null, section: string | undefined) =>
  section === undefined ? undefined : policy?.gates?.[section]?.eval;

/**
 * The replay window a `gates.yaml` text names, in milliseconds; `undefined` when it names none. With `section` (a trigger) its
 * own `eval` lines count too — `replayCache: false` is `0`, and of every line given the stricter stands.
 */
export function replayWindowOf(text: string | undefined, section?: string): number | undefined {
  if (text === undefined) return undefined;
  const policy = policyOfYaml(text) as Lines | null;
  const line = sectionOf(policy, section);
  if (line?.replayCache === false) return 0;
  const given = [line?.replayCacheTtl, policy?.eval?.replayCacheTtl, policy?.replayCacheTtl]
    .filter((one) => one !== undefined)
    .map((one) => judgeGateTtlOf(one) ?? 0);
  return given.length === 0 ? undefined : Math.min(...given);
}
