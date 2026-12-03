/** `agboss signers init | add | retire | revoke | list | pin` (#1467, ADR-0038): the registry of who may approve. */
import { flag, text, type CommandSpec, type OptionSpec } from "./options.js";

const KEY = text(
  "key",
  "<path>",
  "the signing approver's key file (its .pub beside it); a FIDO2 key is touched",
);
const FILES: readonly OptionSpec[] = [
  text("signers", "<file>", "the registry (default signers.jsonl at the project root)"),
  text("ledger", "<file>", "the approval ledger (default eval/approvals.jsonl)"),
];

export const SIGNERS_COMMAND: CommandSpec = {
  summary:
    "who may approve: the signers' registry, an append-only chain in the repository with its first record pinned outside it — start it (init), add, retire or revoke a signer, list them, show the pin",
  usage: "agboss signers <init|add|retire|revoke|list|pin> [options]",
  positionals: "init | add | retire | revoke | list | pin",
  options: [],
  subcommands: {
    init: {
      summary:
        "start the registry with the first approver, pin it locally and print the root to pin in CI; an existing gates.yaml is signed at once so the gate is green on Day 1",
      usage: "agboss signers init --key <path> [--id <name>]",
      options: [KEY, text("id", "<name>", "the approver's name (default approver)"), ...FILES],
    },
    add: {
      summary: "append a signer: a record signed by an approver the registry already holds",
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
        ),
        ...FILES,
      ],
    },
    retire: {
      summary:
        "a rotation: what the key signed stays valid, a line it signs after this record is refused",
      usage: "agboss signers retire --key <approver key> --id <name>",
      options: [KEY, text("id", "<name>", "the signer to retire", { required: true }), ...FILES],
    },
    revoke: {
      summary:
        "for a compromised key: what it signed that is still in force turns stale; the record co-revokes or reaffirms every signer the key added",
      usage:
        "agboss signers revoke --key <approver key> --id <name> [--co-revoke <ids>] [--reaffirm <ids>]",
      options: [
        KEY,
        text("id", "<name>", "the signer to revoke", { required: true }),
        text("co-revoke", "<ids>", "signers it added that are revoked too (comma-separated)"),
        text("reaffirm", "<ids>", "signers it added that stay"),
        ...FILES,
      ],
    },
    list: {
      summary:
        "the signers, their roles and status, and what the registry says about itself — nothing is signed",
      usage: "agboss signers list [--json]",
      options: FILES,
    },
    pin: {
      summary:
        "the first record's fingerprint and the sequence to pin outside the repository; --save-local writes the local pin",
      usage: "agboss signers pin [--save-local]",
      options: [
        flag("save-local", "write the pin to the operating system's config directory"),
        ...FILES,
      ],
    },
  },
};
