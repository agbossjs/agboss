/** `agboss db status | check | migrate` (#1624, #1617): the application's database schema, read, judged and migrated. */
import type { CommandSpec, LeafCommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, DRY_RUN, flag, PROFILE, type OptionSpec } from "./options.js";

const BASE: readonly OptionSpec[] = [APPLICATION, PROFILE];

const ONLINE_ONLY: OptionSpec = flag(
  "online-only",
  "only what the previous build survives: a pending step that needs the instances stopped is refused (db.stop-required)",
);

const leaf = (
  spec: Pick<
    LeafCommandSpec,
    "summary" | "usage" | "options" | "description" | "examples" | "exitCodes" | "seeAlso"
  > &
    Pick<LeafCommandSpec, "mutates">,
): LeafCommandSpec => ({
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  interactive: "headless",
  ...spec,
});

export const DB_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "The schema of the application's @DatabaseStorage, apart from the source upgrades of agboss migrate imports: status reads it (the version, the steps applied and pending, each online-safe or stop-required, the live leases and instances, the rollout state), check gates a CI or Helm pre-upgrade hook, migrate applies it. An online-safe step is applied with the previous build still running; a stop-required one waits until nothing reads the old schema. A driver that cannot report its schema is migrated as before, with no gate.",
  summary:
    "the application's database schema: read it (status), gate a rollout on it (check) and migrate it (migrate), with the online-safe and stop-required rules of the N-1 rollout",
  usage: "agboss db <status|check|migrate> [options]",
  positionals: "status | check | migrate",
  options: [],
  subcommands: {
    status: leaf({
      summary:
        "the schema as it is: current and expected version, the steps applied and pending with their safety, the live leases and instances, the rollout state",
      usage: "agboss db status [--profile <list>] [--application <path>]",
      options: BASE,
      mutates: "read-only",
      description:
        "Reads the schema without changing it (a SQLite file that is not there stays not there). rollout is current, uninitialized, online-safe (every pending step survives the previous build), stop-required, too-new (a newer build migrated it), incompatible or incomplete. Never prints a connection password. Always exit 0 when the database could be read: it reports, db check judges.",
      examples: [{ command: "agboss db status --json" }],
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        { code: 4, meaning: "conflict: store.unreachable (the database cannot be reached)" },
      ],
      seeAlso: ["agboss db check", "agboss doctor"],
    }),
    check: leaf({
      summary:
        "gate a rollout: exit 0 when the database is ready for this build, 6 when a migration is pending, needs a stop, or the schema cannot be used",
      usage: "agboss db check [--online-only] [--profile <list>] [--application <path>]",
      options: [ONLINE_ONLY, ...BASE],
      mutates: "read-only",
      description:
        "Without --online-only the database is ready only when it is current (db.migration-pending otherwise). With --online-only it is ready when every pending step is online-safe — what a Helm pre-upgrade hook asks before it rolls the new build beside the old — and db.stop-required when one needs the instances stopped. Always refused: db.schema-too-new, db.schema-incompatible, db.migration-incomplete. On a current schema it lists the open pauses that name assignees (assignedPauses, at most 100), with what to do about one that names a chat or a team as a person: told, never a failure.",
      examples: [
        {
          command: "agboss db check --online-only --json",
          description: "a pre-upgrade hook: may the new build roll out beside the old?",
        },
        { command: "agboss db check --json" },
      ],
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        { code: 4, meaning: "conflict: store.unreachable (the database cannot be reached)" },
        EXIT.compatibility,
      ],
      seeAlso: ["agboss db status", "agboss db migrate"],
    }),
    migrate: leaf({
      summary:
        "apply the pending steps: online-safe ones with the previous build running, stop-required ones only with nothing live",
      usage:
        "agboss db migrate [--online-only] [--allow-live-leases] [--dry-run] [--profile <list>] [--application <path>]",
      options: [
        ONLINE_ONLY,
        flag(
          "allow-live-leases",
          "migrate a stop-required step although execution leases or instances are live",
        ),
        DRY_RUN,
        ...BASE,
      ],
      mutates: "writes-store",
      description:
        "Applies the steps under the driver's advisory lock; a second run changes nothing. --online-only refuses (db.stop-required, exit 6) before applying any step when one needs the instances stopped; a stop-required step with live leases or instances is store.live-leases or store.live-instances (exit 4) unless --allow-live-leases. A new database (nothing applied yet) is migrated whatever is live: nobody reads an old schema there. --dry-run reports the steps and applies none. agboss migrate db is this command, deprecated.",
      examples: [
        { command: "agboss db migrate --online-only --dry-run --json" },
        {
          command: "agboss db migrate --json",
          description: "before the new version starts, as a Kubernetes Job",
        },
      ],
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        {
          code: 4,
          meaning:
            "conflict: store.live-leases, store.live-instances (nothing applied), store.unreachable",
        },
        EXIT.compatibility,
      ],
      seeAlso: ["agboss db check", "agboss migrate imports"],
    }),
  },
};
