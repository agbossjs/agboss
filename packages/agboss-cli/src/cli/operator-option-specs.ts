import { APPLICATION, EPHEMERAL, flag, PROFILE, text, type OptionSpec } from "./options.js";

/** The options the operator commands share (#1624): the tenant, the audited actor, the confirmation, the application. */

export const TENANT: OptionSpec = text(
  "tenant",
  "<id>",
  "the tenant (default: the default tenant)",
);
export const ALL_TENANTS: OptionSpec = flag("all-tenants", "every tenant's (instead of --tenant)");
export const ACTOR: OptionSpec = text(
  "actor",
  "<id>",
  "the audited operator the status history names (#1471: anonymised by agboss erase actor)",
);
export const ORG: OptionSpec = text("org", "<orgId>", "the operator's organisation (with --actor)");
export const YES: OptionSpec = flag(
  "yes",
  "do it without asking: required (or --dry-run) because nobody can answer a prompt",
);

/** What every operator command takes beside its own: the application, its profile and where its state is kept. */
export const OPERATOR_BASE: readonly OptionSpec[] = [APPLICATION, PROFILE, EPHEMERAL];

/** What a command that can go to a remote control plane (#1626) takes beside its own: `--remote` and where its token is. */
export const REMOTE_OPTIONS: readonly OptionSpec[] = [
  text(
    "remote",
    "<url>",
    "the control plane of a running instance, instead of this project's application (default: $AGBOSS_REMOTE_URL)",
  ),
  text(
    "token-env",
    "<VAR>",
    "the variable that holds the bearer token (default AGBOSS_REMOTE_TOKEN)",
  ),
  text("token-file", "<path>", "read the bearer token from a file only its owner may read (0600)"),
  flag("token-stdin", "read the bearer token from stdin"),
  flag("allow-insecure-http", "allow plain http to a host that is not this machine"),
];

/** The base of a command that may go remote: the application's options, and the remote's. */
export const OPERATOR_REMOTE: readonly OptionSpec[] = [...OPERATOR_BASE, ...REMOTE_OPTIONS];
