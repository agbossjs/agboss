import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildStore, UnrecordedBuildPage, UnrecordedBuildQuery } from "./build-types.js";
import { inTransaction } from "./builds-rows.js";

/** The keyset of a page: `["tenant", "root"]` from the page before. */
const KEYSET = z.tuple([z.string(), z.string()]);
const LookedAt = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  is_unrecorded: z.number(),
});

/**
 * The application's build identities whose root has no record (#1689), among the `limit` rows of the table that come next by its
 * key. The rows looked at are bounded, not the ones found: nearly every build has its record, and a look for the next one
 * without would read the whole table in one statement.
 */
function unrecordedPage(
  db: DatabaseSync,
  { application, limit, after }: UnrecordedBuildQuery,
): UnrecordedBuildPage {
  const [tenant, root] = after === undefined ? ["", ""] : KEYSET.parse(JSON.parse(after));
  const looked = db
    .prepare(
      `SELECT b.tenant_id, b.root_execution_id, b.application_name = ? AND NOT EXISTS (
         SELECT 1 FROM terns t WHERE t.tenant_id = b.tenant_id AND t.run_id = b.root_execution_id) AS is_unrecorded
       FROM agboss_execution_builds b WHERE (b.tenant_id, b.root_execution_id) > (?, ?)
       ORDER BY b.tenant_id, b.root_execution_id LIMIT ?`,
    )
    .all(application, tenant, root, limit)
    .map((row) => LookedAt.parse(row));
  const last = looked.length < limit ? undefined : looked.at(-1);
  return {
    items: looked
      .filter((row) => row.is_unrecorded === 1)
      .map((row) => ({ tenantId: row.tenant_id, rootExecutionId: row.root_execution_id })),
    ...(last === undefined
      ? {}
      : { next: JSON.stringify([last.tenant_id, last.root_execution_id]) }),
  };
}

/** The build identity of ended trees, removed with them (#1661). */
export function forgetting(
  db: DatabaseSync,
): Pick<BuildStore, "forgetExecutionBuilds" | "unrecordedBuilds"> {
  return {
    unrecordedBuilds: (query) => Promise.resolve(unrecordedPage(db, query)),
    forgetExecutionBuilds: (trees) =>
      Promise.resolve(
        inTransaction(db, () => {
          const remove = db.prepare(
            "DELETE FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?",
          );
          return trees.reduce(
            (removed, tree) =>
              removed + Number(remove.run(tree.tenantId, tree.rootExecutionId).changes),
            0,
          );
        }),
      ),
  };
}
