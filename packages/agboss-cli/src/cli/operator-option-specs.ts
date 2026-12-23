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
