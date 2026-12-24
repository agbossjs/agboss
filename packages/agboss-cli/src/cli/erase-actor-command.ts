/** `agboss erase actor` (#1471, #1453 decisions 46, 118 and 122) and the provenance manifest option of the others. */
import type { LeafCommandSpec } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";
import { REMOTE_OPTIONS } from "./operator-option-specs.js";
import { LEAF, TENANT } from "./erase-shared.js";

/** What a request that erases executions can write for `agboss eval find-provenance`. */
export const MANIFEST: OptionSpec = text(
  "provenance-manifest-out",
  "<file.jsonl>",
  "write every execution tree and thread the request reaches, one JSON line each (not the report's bounded sample), before anything is erased: what `agboss eval find-provenance --from-file` reads",
);

/** What an actor request takes: the confirmation of the others, without the cancel and undo options it has no use for. */
const ACTOR_OPTIONS: readonly OptionSpec[] = [
  TENANT,
  text(
    "actor",
    "<id>",
    "the actor whose identity is anonymised (who answered, was assigned, gave a command)",
  ),
  flag(
    "anonymise-org-id",
    "also replace the actor's organisation (PauseActor.orgId) by a one-way pseudonym: by default it stays",
  ),
  text(
    "reassign-open-pauses-to",
    "<assignee>",
    "move the open pauses the actor is the one assignee of to this assignee: without it such a pause refuses the request",
  ),
  flag("dry-run", "show what the request would do and change nothing: no job, no rewrite"),
  text(
    "confirm",
    "<selector>",
    "the selector as it is printed by --dry-run (actor:<tenant>/<id>): required when stdin is not a terminal (or --yes)",
  ),
  flag(
    "yes",
    "anonymise without asking: for a call whose selector was already read with --dry-run",
  ),
  APPLICATION,
  ...PROFILE_OPTIONS,
  ...REMOTE_OPTIONS,
];

export const ACTOR_SUBCOMMAND: LeafCommandSpec = {
  ...LEAF,
  summary:
    "anonymise one actor of a tenant: who answered a pause, was assigned or gave a command, replaced by one pseudonym",
  usage:
    "agboss erase actor --tenant <id> --actor <id> (--dry-run | --confirm actor:<tenant>/<id> | --yes) [--anonymise-org-id] [--reassign-open-pauses-to <assignee>] [--profile <list>] [--application <path>]",
  options: ACTOR_OPTIONS,
  description:
    "Replaces the actor's id (and with --anonymise-org-id its organisation) in every record that names it — pauses, their answers and notices, paused runs, pause-answer logs, the thread status history and the kept executions — by one deterministic, tenant-scoped, one-way pseudonym. This is keyed pseudonymisation (GDPR Art. 4(5)): while an instance holds the anonymisationSecret / piiSecret, a low-entropy id can be checked by brute force, and the replacement is irreversible only once the key is rotated out and destroyed (use a dedicated anonymisationSecret and high-entropy opaque actor ids). Nothing is deleted and no start is blocked; the decisions, their times, the free text an actor wrote and every other person's data stay. An actor that is the one assignee of an open pause refuses the request (exit 4, erase.blocked-by-open-pauses) unless --reassign-open-pauses-to moves them. Needs @DatabaseStorage anonymisationSecret (or piiSecret). An owner's erasure does not anonymise the same id as an actor: the application gives both ids and an operator names each.",
  examples: [
    { command: "agboss erase actor --tenant acme --actor emp-7 --dry-run --json" },
    {
      command: "agboss erase actor --tenant acme --actor emp-7 --confirm actor:acme/emp-7 --json",
    },
  ],
};
