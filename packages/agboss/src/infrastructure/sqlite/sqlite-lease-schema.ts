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
  PRIMARY KEY (tenant_id, root_execution_id));
CREATE INDEX IF NOT EXISTS execution_leases_live ON execution_leases (expires_at) WHERE released = 0;`;

/**
 * The leases the sweep of ended trees reads, in the order of their end (#1661, #1689): a tree kept for good stays a
 * candidate, so without it each page of a look scans and sorts the whole table. Laid by the step `tree-ends-fence-gc`.
 */
export const EXECUTION_LEASES_ENDED_INDEX = `CREATE INDEX IF NOT EXISTS execution_leases_ended
  ON execution_leases (expires_at, tenant_id, root_execution_id) WHERE released IN (1, 2);`;

/** The held trees (#1458): what `app.listHeld`, the held gauge and the health component read. */
export const TREE_FENCES_HELD_INDEX = `CREATE INDEX IF NOT EXISTS agboss_tree_fences_held
  ON agboss_tree_fences (tenant_id, root_execution_id) WHERE hold_reason IS NOT NULL;`;

/**
 * The trees' fences (#1336, ADR-0037): one row per tree, written by the marks' own operations
 * (`requestCancel`, `requestStop`, `requestPause`, `unpause`, and — in 0.1.2's erasure and hold — the
 * erasure and the framework hold) and by no operation of a lease, so a root's renewal never meets a
 * check of the fence. Pruned only by the GC of ended trees (#1689). `cancel_requested_at` (#909) is set once, never cleared; the
 * stop (#1341b) and the external pause (#1341c, with its free-text reason) are marks of the tree;
 * `fenced_through_token` only ever rises; `erased_at` (#1471) is irreversible and refuses every
 * write of the tree; the `held_at` .. `hold_build` columns are the framework hold's slot (#1458),
 * laid here so the schema changes once; `pending_steer` (#1529) is an operator's directive as JSON, no actor,
 * cleared by an erasure of the tree (added to a 0.1.2 file by the baseline's shape-keyed step).
 * `hold_action_at` (#786) is when the hold's policy acts next, NULL when it never does, added to an older file the same way.
 * `lease_ended_at` (#1689) is when the tree's lease ended, stamped by the sweep that removed its lease row: the fence row goes once no store holds data it locates (`sqlite-fence-gc.ts`), never an erased or held one (added to an older file by the same step, under the stamp `111` every older build refuses). `forked_from` (#1621) is the root a live fork was made from: an erasure of the source follows it (added by the same step). `undos` are the tree's undos as JSON and `is_held_stop` the stop of a held tree, never cleared (`beginUndo`, `requestStop`). A tree marked before its first acquire has this row and no
 * lease row.
 */
export const TREE_FENCES_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_tree_fences (
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL,
  cancel_requested_at INTEGER, stop_requested_at INTEGER, stop_mode TEXT,
  is_externally_paused INTEGER NOT NULL DEFAULT 0, external_pause_reason TEXT,
  external_pause_mode TEXT, fenced_through_token INTEGER, erased_at INTEGER,
  held_at INTEGER, lift_at INTEGER, hold_epoch INTEGER NOT NULL DEFAULT 0,
  hold_reason TEXT, hold_build TEXT, owner_id TEXT, thread_id TEXT, pending_steer TEXT, lease_ended_at INTEGER,
  hold_action_at INTEGER, forked_from TEXT,
  undos TEXT, is_held_stop INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, root_execution_id));
CREATE INDEX IF NOT EXISTS agboss_tree_fences_owner
  ON agboss_tree_fences (tenant_id, owner_id, root_execution_id) WHERE owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agboss_tree_fences_thread
  ON agboss_tree_fences (tenant_id, thread_id, root_execution_id) WHERE thread_id IS NOT NULL;`;

/**
 * The erasure requests and their blocks (#1471, ADR-0037): one job per request (resumed by any
 * instance, its runner fenced by `epoch`), and the block it holds — released with the job's
 * completion in one transaction. Ids, counts and times only. `selector_key` is unique among the
 * unfinished jobs, so a second request for the same data finds the first.
 */
export const ERASURE_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_erasure_jobs (
  job_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, selector_key TEXT NOT NULL,
  owner_id TEXT, thread_id TEXT, actor_hash TEXT, sealed_actor_id TEXT, status TEXT NOT NULL, options TEXT NOT NULL,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS agboss_erasure_jobs_active
  ON agboss_erasure_jobs (selector_key) WHERE status NOT IN ('completed', 'cancelled');
CREATE TABLE IF NOT EXISTS agboss_erasure_blocks (
  job_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS agboss_erasure_blocks_tenant ON agboss_erasure_blocks (tenant_id);`;
