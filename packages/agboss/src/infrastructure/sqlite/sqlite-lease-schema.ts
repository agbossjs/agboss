/**
 * The leases' table — the fencing stores read it in their own `BEGIN IMMEDIATE` transactions
 * (#500): one row per tree with its latest lease, and nothing else — the tree's marks are on its
 * fence row (`TREE_FENCES_SCHEMA`), which no lease operation writes. `ensureBaselineSchema`
 * creates it.
 */
export const EXECUTION_LEASES_SCHEMA = `CREATE TABLE IF NOT EXISTS execution_leases (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, holder_instance_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL, released INTEGER NOT NULL,
  yielded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, root_execution_id));`;

/** The held trees (#1458): what `app.listHeld`, the held gauge and the health component read. */
export const TREE_FENCES_HELD_INDEX = `CREATE INDEX IF NOT EXISTS agboss_tree_fences_held
  ON agboss_tree_fences (tenant_id, root_execution_id) WHERE hold_reason IS NOT NULL;`;

/**
 * The trees' fences (#1336, ADR-0037): one row per tree, written by the marks' own operations
 * (`requestCancel`, `requestStop`, `requestPause`, `unpause`, and — in 0.1.2's erasure and hold — the
 * erasure and the framework hold) and by no operation of a lease, so a root's renewal never meets a
 * check of the fence. Never pruned. `cancel_requested_at` (#909) is set once, never cleared; the
 * stop (#1341b) and the external pause (#1341c, with its free-text reason) are marks of the tree;
 * `fenced_through_token` only ever rises; `erased_at` (#1471) is irreversible and refuses every
 * write of the tree; the `held_at` .. `hold_build` columns are the framework hold's slot (#1458),
 * laid here so the schema changes once. A tree marked before its first acquire has this row and no
 * lease row.
 */
export const TREE_FENCES_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_tree_fences (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
  cancel_requested_at INTEGER, stop_requested_at INTEGER, stop_mode TEXT,
  is_externally_paused INTEGER NOT NULL DEFAULT 0, external_pause_reason TEXT,
  external_pause_mode TEXT, fenced_through_token INTEGER, erased_at INTEGER,
  held_at INTEGER, lift_at INTEGER, hold_epoch INTEGER NOT NULL DEFAULT 0,
  hold_reason TEXT, hold_build TEXT,
  PRIMARY KEY (tenant_id, root_execution_id));`;
