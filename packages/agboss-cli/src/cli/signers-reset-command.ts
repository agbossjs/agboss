/** `agboss signers reset` (#1467, ADR-0038, decision 146): replace the registry with a fresh genesis and clear old approvals. */
import type { LeafCommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text, type OptionSpec } from "./options.js";

export function signersResetSpec(key: OptionSpec, files: readonly OptionSpec[]): LeafCommandSpec {
  return {
    category: "Trust & Governance",
    summary:
      "replace the registry with a fresh genesis record, clear eval/approvals.jsonl, re-sign an existing gates.yaml, overwrite the local pin and print the new CI root and checkpoint",
    description:
      "Replaces signers.jsonl with a fresh genesis record signed by --key, clears eval/approvals.jsonl (whose approvals belong to the previous root), re-signs an existing gates.yaml so gate check stays green, overwrites the local pin and prints the new AGBOSS_SIGNERS_ROOT and AGBOSS_SIGNERS_CHECKPOINT for CI. Needs --yes when signers.jsonl or eval/approvals.jsonl exists; touches the key where the project requires hardware.",
    usage: "agboss signers reset --key <path> [--id <name>] [--yes]",
    options: [
      key,
      text("id", "<name>", "the approver's name (default approver)"),
      flag("yes", "confirm replacing an existing registry or approval ledger"),
      ...files,
    ],
    examples: [{ command: "agboss signers reset --key ~/.ssh/agboss_sk --id lead --yes" }],
    layer: "operations",
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    interactive: "tty-optional",
    humanOnly: true,
    exitCodes: [
      EXIT.ok,
      {
        code: 2,
        meaning:
          "usage, a hardware key is required and nobody can touch one here (usage.human-touch-required), or an existing registry or ledger needs --yes (usage.confirmation-required)",
      },
      EXIT.language,
    ],
    seeAlso: ["agboss signers pin", "agboss eval approve"],
  };
}
