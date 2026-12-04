/** `agboss eval surfaces | review | approve | deprecate` (#1466, #1467): the trust model's subcommands of `eval`. */
import type { CommandSpec } from "./command-spec.js";
import { EVAL_TRUST_DOCS } from "./eval-trust-docs.js";
import { APPLICATION, flag, PROFILE, text, type OptionSpec } from "./options.js";

/** Where the ledger and the registry are, when not at the project's own places. */
export const EVAL_LEDGER_FILES: readonly OptionSpec[] = [
  PROFILE,
  text(
    "project",
    "<dir>",
    "the project's root: where gates.yaml, signers.jsonl and eval/ are (default: the folder with the package.json above the application)",
  ),
  text(
    "ledger",
    "<file>",
    "the approval ledger (default eval/approvals.jsonl at the project root)",
  ),
  text("signers", "<file>", "the signers' registry (default signers.jsonl at the project root)"),
  text(
    "base",
    "<ref>",
    "the base branch's git ref: a baseline there makes an item nobody signed an error, and the ledger there may only be appended to, never cut",
  ),
];

export const EVAL_TRUST_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  review: {
    ...EVAL_TRUST_DOCS.review,
    summary:
      "what waits for a signature — items with no approval, items edited since, forks, removed items with no retirement — each distinct change once with its count, and since when; nothing is signed",
    usage:
      "agboss eval review --list [--suite <name>] [--limit <n>] [--cursor <id>] --json | agboss eval review [--suite <name>] [--application <path>] | agboss eval review --judge <name> --list [--json]",
    options: [
      text("judge", "<name>", "with --list: the judge's approved fixtures and the drafts waiting"),
      text(
        "suite",
        "<name>",
        "only this suite's policy and cases (judges and the project policy always)",
      ),
      flag(
        "list",
        "with --judge: list its fixtures instead of the items that wait. Alone: the read-only structured view for a script or an agent: the waiting items, one page, each with what changed and the command that signs it, and the drafts files beside the suites; without it the review is for a terminal, and a shell with none exits 2 usage.tty-required",
      ),
      text("limit", "<n>", "with --list: items per page (default 50)"),
      text(
        "cursor",
        "<id>",
        "with --list: continue after this item id (the `next` of the page before)",
      ),
      ...EVAL_LEDGER_FILES,
      APPLICATION,
    ],
  },
  approve: {
    ...EVAL_TRUST_DOCS.approve,
    summary:
      "sign what waits: one batch, one touch of the key, appended to eval/approvals.jsonl after each distinct change is shown once with its count; refuses where nobody can touch a hardware key",
    usage:
      "agboss eval approve --key <path> [--suite <name>] [--item <id,…>] [--case <name,…>] [--kind structural|calibration] [--intent <workflow>/<id>] [--reason <text>] [--rename <old=new>…] [--rename-map <file.json>] [--application <path>] | --judge <name> --fixture <id,…> --key <path> | --baseline <suite> --until <ISO date> --reason <text> [--tier core|full] [--baseline-dir <dir>] --key <path>",
    options: [
      text("judge", "<name>", "with --fixture: approve drafts of this judge's fixtures"),
      text(
        "fixture",
        "<id,…>",
        "with --judge: the drafts moved into the judge's fixtures and signed with the judge, in one batch; repeat it or give a list",
        { multiple: true },
      ),
      text(
        "baseline",
        "<suite>",
        "a waiver: let this suite's baseline loosen until --until; the metrics as they stand are recorded and signed (needs --reason)",
      ),
      text(
        "until",
        "<ISO date>",
        "with --baseline: when the waiver stops (2027-01-31 or a date-time)",
      ),
      text(
        "tier",
        "<core|full>",
        "with --baseline: the section the waiver speaks for (default full, else core)",
        { choices: ["core", "full"] },
      ),
      text(
        "baseline-dir",
        "<dir>",
        `with --baseline: where baselines are kept (default eval-suites/baselines)`,
      ),
      text("key", "<path>", "the approver's key file (its .pub beside it)", { required: true }),
      text(
        "suite",
        "<name>",
        "only this suite's policy and cases (judges and the project policy always)",
      ),
      text(
        "item",
        "<id,…>",
        "only these items (case:<suite>/<case>, judge:<name>, …); repeatable",
        { multiple: true },
      ),
      text(
        "case",
        "<name,…>",
        "only these cases: of --suite, or written <suite>/<case>; repeatable",
        { multiple: true },
      ),
      text("kind", "<kind>", "structural (default) or calibration", {
        choices: ["structural", "calibration"],
      }),
      text(
        "intent",
        "<workflow>/<id>",
        "the approved intent change a change of what is right is signed under (eval-suites/intent-changes/<workflow>/<id>.intent.yaml, signed itself); the kind of a change is read from the parts that moved, so --kind cannot stand in for it",
      ),
      text("reason", "<text>", "why, kept in the record"),
      text(
        "rename",
        "<old=new>",
        "a suite or a judge renamed in the source (#1031): its signed items move to the new ids in this one batch, as `rename` records beside the new items' own; needs --reason; repeat it (never split at a comma)",
        { multiple: true },
      ),
      text(
        "rename-map",
        "<file.json>",
        'the same as an object of old names to new ones ({ "old-name": "new-name" })',
      ),
      ...EVAL_LEDGER_FILES,
      APPLICATION,
    ],
  },
  deprecate: {
    ...EVAL_TRUST_DOCS.deprecate,
    summary:
      "retire items on purpose: a signed retirement record, so a removed case, suite or judge is not reported as orphaned",
    usage:
      "agboss eval deprecate (<item-id…> | --case <name,…> | --judge <name,…>) --reason <text> [--intent <workflow>/<id> | --invariant] [--superseded-by <text>] --key <path> [--application <path>]",
    positionals: "<item-id…>",
    options: [
      text("key", "<path>", "the approver's key file (its .pub beside it)", { required: true }),
      text("reason", "<text>", "why the item is retired, kept in the record", { required: true }),
      text(
        "intent",
        "<workflow>/<id>",
        "the approved intent change a case or a suite's policy is retired under (it must cover the case's cohorts and name no invariant)",
      ),
      flag(
        "invariant",
        "retire a case that guards an invariant, under no intent change: the reason is kept in an invariant-retire record and the touch of the key is asked for",
      ),
      text(
        "superseded-by",
        "<text>",
        "what replaces it (a case, a tag, an intent change), kept with the reason",
      ),
      text(
        "case",
        "<name,…>",
        "retire these cases: of --suite, or written <suite>/<case>; repeatable",
        { multiple: true },
      ),
      text("judge", "<name,…>", "retire these judges; repeatable", { multiple: true }),
      text(
        "tag",
        "<tag>",
        "retire the cases of --suite that carry this tag (a bare word is tag:<word>); repeatable",
        {
          multiple: true,
        },
      ),
      text("suite", "<name>", "read only this suite (default: every suite of the application)"),
      ...EVAL_LEDGER_FILES,
      APPLICATION,
    ],
  },
  surfaces: {
    ...EVAL_TRUST_DOCS.surfaces,
    summary:
      "every protected surface of the project — what a signature would cover: each case, suite policy, judge and the project's policy, with the parts of its surface and its hash; nothing runs, no key",
    usage:
      "agboss eval surfaces [--suite <name> | --judge <name> | --policy | --all] [--json] [--application <path>]",
    options: [
      text("suite", "<name>", "only this suite's policy, cases and judges"),
      text("judge", "<name>", "only this judge's surface"),
      flag(
        "policy",
        "only the project's own policy (gates.yaml, scripts, runner, compiler options)",
      ),
      flag("all", "everything (the default)"),
      text(
        "project",
        "<dir>",
        "the project's root (default: the folder with the package.json above the application)",
      ),
      PROFILE,
      APPLICATION,
    ],
  },
};
