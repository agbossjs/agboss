/** `agboss signers init | reset | add | retire | revoke | require-hardware | list | pin` (#1467, ADR-0038): the registry of who may approve. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text, type OptionSpec } from "./options.js";
import { signersResetSpec } from "./signers-reset-command.js";

const KEY = text(
  "key",
  "<path>",
  "the signing approver's key file (its .pub beside it); a FIDO2 key is touched",
);
const FILES: readonly OptionSpec[] = [
  text("signers", "<file>", "the registry (default signers.jsonl at the project root)"),
  text("ledger", "<file>", "the approval ledger (default eval/approvals.jsonl)"),
];

/** What a command that signs ends with: no touch possible is exit 2, a registry that does not verify is exit 3. */
const SIGNING_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  {
    code: 2,
    meaning:
      "usage, or a hardware key is required and nobody can touch one here (usage.human-touch-required)",
  },
  EXIT.language,
];

export const SIGNERS_COMMAND: CommandSpec = {
  category: "Trust & Governance",
  summary:
    "who may approve: the signers' registry, an append-only chain in the repository with its first record pinned outside it — start (init) or reset it, add, retire or revoke a signer, require hardware keys from a record on, list them, show the pin",
  description:
    "The registry signers.jsonl: every record signed by an approver the registry already holds, the first one pinned outside the repository. In a project that requires a hardware key (signing.mode: hardware) init, reset, add, retire and revoke need a person to touch the key: in a shell with none they stop at once with usage.human-touch-required and the command to hand to a person.",
  usage: "agboss signers <init|reset|add|retire|revoke|require-hardware|list|pin> [options]",
  positionals: "init | reset | add | retire | revoke | require-hardware | list | pin",
  options: [],
  subcommands: {
    init: {
      category: "Trust & Governance",
      summary:
        "start the registry with the first approver, pin it locally and print the root to pin in CI; an existing gates.yaml is signed at once so the gate is green on Day 1",
      description:
        "Writes signers.jsonl with the first approver, saves the local pin and prints registryGenesisHash to pin in CI. Touches the key where the project requires hardware.",
      usage: "agboss signers init --key <path> [--id <name>]",
      options: [KEY, text("id", "<name>", "the approver's name (default approver)"), ...FILES],
      examples: [{ command: "agboss signers init --key ~/.ssh/agboss_sk --id lead" }],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "tty-optional",
      humanOnly: true,
      exitCodes: SIGNING_EXITS,
      seeAlso: ["agboss signers pin", "agboss eval approve"],
    },
    reset: signersResetSpec(KEY, FILES),
    add: {
      category: "Trust & Governance",
      summary: "append a signer: a record signed by an approver the registry already holds",
      description:
        "Appends a record that adds a signer; it is signed by an approver the registry holds. The chain is verified with the record in it before anything is written.",
      usage:
        "agboss signers add --key <approver key> --new-key <path> --id <name> [--role approver|custodian|attester]",
      options: [
        KEY,
        text("new-key", "<path>", "the new signer's public key (.pub) or key file", {
          required: true,
        }),
        text("id", "<name>", "the new signer's name", { required: true }),
        text(
          "role",
          "<role>",
          "approver (default), custodian (holdout) or attester (CI's own key: builds and eval caches only)",
          { choices: ["approver", "custodian", "attester"] },
        ),
        ...FILES,
      ],
      examples: [
        { command: "agboss signers add --key ~/.ssh/lead_sk --new-key ~/.ssh/dev_sk.pub --id dev" },
      ],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "tty-optional",
      humanOnly: true,
      exitCodes: SIGNING_EXITS,
      seeAlso: ["agboss signers list", "agboss signers retire --key <approver key> --id <name>"],
    },
    retire: {
      category: "Trust & Governance",
      summary:
        "a rotation: what the key signed stays valid, a line it signs after this record is refused",
      description:
        "Appends a record that retires a signer: what it signed before stays valid, a line it signs after the record is refused.",
      usage: "agboss signers retire --key <approver key> --id <name>",
      options: [KEY, text("id", "<name>", "the signer to retire", { required: true }), ...FILES],
      examples: [{ command: "agboss signers retire --key ~/.ssh/lead_sk --id dev" }],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "tty-optional",
      humanOnly: true,
      exitCodes: SIGNING_EXITS,
      seeAlso: ["agboss signers revoke --key <approver key> --id <name>"],
    },
    revoke: {
      category: "Trust & Governance",
      summary:
        "for a compromised key: what it signed that is still in force turns stale and what it signs after this record is refused (the record pins a cutoff for it and for each co-revoked key); the record co-revokes or reaffirms every signer the key added",
      description:
        "For a compromised key: what it signed that is still in force turns stale, and a batch it signs after the record is refused. The record pins a ledgerCutoffDigest for the key and one per co-revoked key; it names, for every signer the key added, whether it is revoked too (--co-revoke) or stays (--reaffirm).",
      usage:
        "agboss signers revoke --key <approver key> --id <name> [--co-revoke <ids>] [--reaffirm <ids>]",
      options: [
        KEY,
        text("id", "<name>", "the signer to revoke", { required: true }),
        text("co-revoke", "<ids>", "signers it added that are revoked too (comma-separated)"),
        text("reaffirm", "<ids>", "signers it added that stay"),
        ...FILES,
      ],
      examples: [
        {
          command:
            "agboss signers revoke --key ~/.ssh/lead_sk --id dev --co-revoke ci --reaffirm qa",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "tty-optional",
      humanOnly: true,
      exitCodes: SIGNING_EXITS,
      seeAlso: ["agboss signers list"],
    },
    "require-hardware": {
      category: "Trust & Governance",
      summary:
        "from this record on the registry asks the touch of a hardware key for every record and every approval, whatever gates.yaml says; signed by a hardware approver once no software approver is left",
      description:
        "The hardware ratchet: a record signed with the touch of a hardware approver, once no software approver is active, pinning the ledger's batches as ledgerCutoffDigest. Later records and batches need a hardware key with the touch and no software approver is added; gates.yaml cannot lower it. A registry that starts with a hardware key has it from record 0.",
      usage: "agboss signers require-hardware --key <hardware approver key>",
      options: [KEY, ...FILES],
      examples: [{ command: "agboss signers require-hardware --key ~/.ssh/lead_sk" }],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "tty-optional",
      humanOnly: true,
      exitCodes: SIGNING_EXITS,
      seeAlso: ["agboss signers list", "agboss signers retire --key <approver key> --id <name>"],
    },
    list: {
      category: "Trust & Governance",
      summary:
        "the signers, their roles and status, and what the registry says about itself — nothing is signed",
      description:
        "Reads signers.jsonl, verifies the chain and lists the signers with their roles and status. Signs nothing.",
      usage: "agboss signers list [--json]",
      options: FILES,
      examples: [{ command: "agboss signers list --json" }],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      seeAlso: ["agboss signers pin"],
    },
    pin: {
      category: "Trust & Governance",
      summary:
        "the first record's fingerprint and the sequence to pin outside the repository; --save-local writes the local pin",
      description:
        "Prints the fingerprint of the registry's first record and the sequence to pin outside the repository (AGBOSS_SIGNERS_ROOT in CI). With --save-local it writes the pin to the operating system's config directory.",
      usage: "agboss signers pin [--save-local]",
      options: [
        flag("save-local", "write the pin to the operating system's config directory"),
        ...FILES,
      ],
      examples: [
        { command: "agboss signers pin --json" },
        { command: "agboss signers pin --save-local", description: "after cloning a repository" },
      ],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-state",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      environmentVariables: [
        {
          name: "AGBOSS_SIGNERS_ROOT",
          description: "the pinned registryGenesisHash for offline verification",
        },
      ],
      seeAlso: ["agboss signers init --key <path>"],
    },
  },
};
