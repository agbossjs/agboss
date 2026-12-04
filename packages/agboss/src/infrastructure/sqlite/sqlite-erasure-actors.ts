import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ACTOR_REWRITES_TABLE } from "../../core/actors/sqlite-actors.js";
import type { ActorRewriteRecord } from "../execution-erasure.js";

/** The actor requests of a SQLite lease store (#1471): the rewrite of an actor, and the end of a request that cannot finish. */

/** The rewrite of the tenant's actor under one of the lookup hashes: the first hash's row first. */
export function actorRewriteById(
  database: DatabaseSync,
  tenantId: string,
  lookupHashes: readonly string[],
): ActorRewriteRecord | undefined {
  const row = database
    .prepare(
      `SELECT lookup_hash, pseudonym, anonymise_org_id, key_checks FROM ${ACTOR_REWRITES_TABLE}
       WHERE tenant_id = ? AND lookup_hash IN (${lookupHashes.map(() => "?").join(", ")})
       ORDER BY lookup_hash = ? DESC LIMIT 1`,
    )
    .get(tenantId, ...lookupHashes, lookupHashes[0] ?? "");
  return row === undefined
    ? undefined
    : {
        lookupHash: String(row.lookup_hash),
        pseudonym: String(row.pseudonym),
        anonymiseOrgId: row.anonymise_org_id === 1,
        keyChecks: z.array(z.string()).parse(JSON.parse(String(row.key_checks))),
      };
}

/** The `UPDATE` that ends actor requests: `Cancelled`, the seal wiped, the epoch raised so a runner still going is refused. */
export const ENDED_ACTOR_JOBS = `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0, sealed_actor_id = NULL
       WHERE kind = 'actor' AND status NOT IN ('completed', 'cancelled')`;

/** Ends one unfinished actor request that cannot be finished: its seal is wiped; `false` when there is none. */
export function abandonedActorJob(database: DatabaseSync, jobId: string): boolean {
  return Number(database.prepare(`${ENDED_ACTOR_JOBS} AND job_id = ?`).run(jobId).changes) === 1;
}
