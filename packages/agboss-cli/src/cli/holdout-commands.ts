/** `agboss holdout status | verify | burn | rotate` (#1468, decision 127): the custody of the hidden cases. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, text, type OptionSpec } from "./options.js";

const STORE = text(
  "holdout-store",
  "<dir>",
  "the holdout store, a directory outside the working tree (default AGBOSS_HOLDOUT_STORE)",
);
const SUITE = text("suite", "<name>", "the @EvalSuite the holdout belongs to", { required: true });
const KEY = text(
  "key",
  "<path>",
  "the custodian's key file (its .pub beside it); a FIDO2 key is touched",
  { required: true },
);

const READ_OPTIONS: readonly OptionSpec[] = [
  APPLICATION,
  STORE,
  text("suite", "<name>", "only this suite (default: every suite that pins a holdoutReference)"),
];

/** The refusal every verb of the group ends with when the holdout cannot be read or does not verify. */
const UNAVAILABLE: ExitCodeDoc = {
  code: 8,
  meaning:
    "eval.holdout-unavailable: no store, or a signed state, a registry or a reference that does not verify",
};

const CUSTODIAN_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  {
    code: 2,
    meaning:
      "usage, or a custodian's hardware key must be touched and nobody can touch one here (usage.human-touch-required)",
  },
  UNAVAILABLE,
];

const ENVIRONMENT = [
  {
    name: "AGBOSS_HOLDOUT_STORE",
    description: "the holdout store: a directory outside the working tree",
  },
] as const;

export const HOLDOUT_COMMAND: CommandSpec = {
  category: "Trust & Governance",
  summary:
    "the custody of the hidden cases: what the store holds (status), whether its signed state verifies (verify), a case that had to be opened (burn), a fresh set (rotate)",
  description:
    "The hidden cases of a suite live in a holdout store outside the working tree, named by an immutable holdoutReference pinned in git, and are read only by a protected release or schedule gate. Every change of the set is signed by the custodian's hardware key; every run of a holdout is signed by CI's attester key and counted against a monthly budget. status and verify read and print no case; burn and rotate need a person at a terminal.",
  usage: "agboss holdout <status|verify|burn|rotate> [options]",
  positionals: "status | verify | burn | rotate",
  options: [],
  subcommands: {
    status: {
      category: "Trust & Governance",
      summary:
        "per suite: the pinned holdoutReference and whether it is in force, the age of the set, burned cases, replacements owed, the queries left this UTC month — no case name or content",
      description:
        "Reads the signed state of the store and the suites' pinned references. Nothing is changed and no case is read or printed; it runs without a terminal.",
      usage: "agboss holdout status [--suite <name>] [--holdout-store <dir>] [--json]",
      options: READ_OPTIONS,
      examples: [{ command: "agboss holdout status --json" }],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, UNAVAILABLE],
      environmentVariables: ENVIRONMENT,
      seeAlso: ["agboss holdout verify"],
    },
    verify: {
      category: "Trust & Governance",
      summary:
        "the signed state verifies against the signers' registry and each pinned holdoutReference names the set the custodian signed — no case is printed",
      description:
        "Checks every record of the chain (signatures, registry, sequence), that each pinned holdoutReference is a set in force, and that the stored set matches its digest and the surface hashes the custodian signed. Prints the findings' codes only. Runs in CI without a terminal; exit 8 when anything does not verify.",
      usage: "agboss holdout verify [--suite <name>] [--holdout-store <dir>] [--json]",
      options: READ_OPTIONS,
      examples: [{ command: "agboss holdout verify --json" }],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, UNAVAILABLE],
      environmentVariables: [
        ...ENVIRONMENT,
        {
          name: "AGBOSS_HOLDOUT_CHECKPOINT",
          description: "<seq>:<recordId> of the chain's head, pinned outside the store",
        },
      ],
      seeAlso: ["agboss holdout status"],
    },
    burn: {
      category: "Trust & Governance",
      summary:
        "a case that had to be opened leaves the hidden set: it is written to the visible dataset, a new reference without it is signed, and one replacement is owed",
      description:
        "The custodian burns the case with this opaque id (as the failing report names it): the case is appended to --visible-out, a new immutable set without it is stored, every set that held it is retired, one replacement is owed and the signed burn record is appended. Pin the new holdoutReference in the suite in a pull request afterwards. Needs a person at a terminal with the custodian's key.",
      usage:
        "agboss holdout burn --suite <name> --case <id> --visible-out <file> --key <path> [--holdout-store <dir>]",
      options: [
        SUITE,
        text("case", "<id>", "the opaque id of the case (h-…)", { required: true }),
        text(
          "visible-out",
          "<file>",
          "the visible dataset (JSONL) the opened case is appended to",
          {
            required: true,
          },
        ),
        KEY,
        STORE,
      ],
      examples: [
        {
          command:
            "agboss holdout burn --suite desk-eval-suite --case h-0123456789abcdef01234567 --visible-out cases/desk.jsonl --key ~/.ssh/custodian_sk",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-external",
      interactive: "tty-required",
      humanOnly: true,
      exitCodes: CUSTODIAN_EXITS,
      environmentVariables: ENVIRONMENT,
      seeAlso: ["agboss holdout rotate", "agboss holdout status"],
    },
    rotate: {
      category: "Trust & Governance",
      summary:
        "publishes a fresh immutable holdoutReference: the cases of a file added to the set (or replacing it), signed by the custodian; the first one publishes the suite's set",
      description:
        "Reads the cases (JSONL or YAML, as casesFrom) from --cases, stores the new set under its digest and appends the custodian's signed record. By default the cases are added to the set in force and settle the replacements owed; --replace makes them the whole set; --retire-previous takes the sets it replaces out of use. The old reference stays in force until a pull request pins the new one. Needs a person at a terminal with the custodian's key.",
      usage:
        "agboss holdout rotate --suite <name> --cases <file> --key <path> [--replace] [--retire-previous] [--holdout-store <dir>]",
      options: [
        SUITE,
        text("cases", "<file>", "the cases, JSONL or YAML as casesFrom reads them", {
          required: true,
        }),
        KEY,
        flag("replace", "the cases are the whole new set, not an addition to the one in force"),
        flag("retire-previous", "take the sets in force out of use with this record"),
        STORE,
      ],
      examples: [
        {
          command:
            "agboss holdout rotate --suite desk-eval-suite --cases ../custody/desk-fresh.jsonl --key ~/.ssh/custodian_sk",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-external",
      interactive: "tty-required",
      humanOnly: true,
      exitCodes: CUSTODIAN_EXITS,
      environmentVariables: ENVIRONMENT,
      seeAlso: ["agboss holdout burn", "agboss holdout status"],
    },
  },
};
