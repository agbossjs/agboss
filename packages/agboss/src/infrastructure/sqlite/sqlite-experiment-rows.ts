import { z } from "zod";
import { StoredInstant, parsedStoredJson } from "../stored-step.js";
import { readStoredRow } from "../../core/stored-json.js";
import { ExperimentDoc } from "../../experiments/record-schema.js";
import type { ExperimentRecord, StickyPin } from "../../experiments/record.js";

/** The tables of the online experiments (#1665): pure additions to a file a 0.1.3 build opens (`IF NOT EXISTS`, no stamp change). */
export const EXPERIMENT_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_experiments (
  experiment_id TEXT NOT NULL PRIMARY KEY, workflow TEXT NOT NULL, tenant_scope TEXT NOT NULL,
  status TEXT NOT NULL, version INTEGER NOT NULL, expires_at INTEGER, doc TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agboss_experiments_scope ON agboss_experiments (workflow, status, tenant_scope);
CREATE INDEX IF NOT EXISTS agboss_experiments_expiry ON agboss_experiments (expires_at);
CREATE TABLE IF NOT EXISTS agboss_experiment_sticky_pins (
  tenant_id TEXT NOT NULL, experiment_id TEXT NOT NULL, subject_kind TEXT NOT NULL, subject_key TEXT NOT NULL,
  variant_id TEXT NOT NULL, thread_id TEXT, owner_id TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, experiment_id, subject_kind, subject_key));
CREATE INDEX IF NOT EXISTS agboss_experiment_sticky_pins_experiment ON agboss_experiment_sticky_pins (experiment_id);
CREATE INDEX IF NOT EXISTS agboss_experiment_sticky_pins_thread ON agboss_experiment_sticky_pins (tenant_id, thread_id);
CREATE INDEX IF NOT EXISTS agboss_experiment_sticky_pins_owner ON agboss_experiment_sticky_pins (tenant_id, owner_id);`;

const DocRow = z.object({ doc: z.string() });
const PinRow = z.object({
  tenant_id: z.string(),
  experiment_id: z.string(),
  subject_kind: z.enum(["thread", "owner", "tenant", "execution"]),
  subject_key: z.string(),
  variant_id: z.string(),
  thread_id: z.string().nullable(),
  owner_id: z.string().nullable(),
  created_at: StoredInstant,
});

/** The experiment a row's document holds. */
export const recordOf = (row: unknown): ExperimentRecord => {
  const stored = readStoredRow({ what: "experiment", row, schema: DocRow });
  return parsedStoredJson({ what: "experiment", text: stored.doc, schema: ExperimentDoc });
};

/** The pin a row holds. */
export const pinOf = (row: unknown): StickyPin => {
  const stored = readStoredRow({ what: "experiment sticky pin", row, schema: PinRow });
  return {
    tenantId: stored.tenant_id,
    experimentId: stored.experiment_id,
    kind: stored.subject_kind,
    subjectKey: stored.subject_key,
    variantId: stored.variant_id,
    createdAt: stored.created_at,
    ...(stored.thread_id === null ? {} : { threadId: stored.thread_id }),
    ...(stored.owner_id === null ? {} : { ownerId: stored.owner_id }),
  };
};
