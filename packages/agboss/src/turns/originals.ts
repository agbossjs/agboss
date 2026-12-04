import type { DatabaseSync } from "node:sqlite";
import { toTurn } from "./schema.js";
import type { OriginalsStore } from "./types.js";

/** The latest original (not replayed) answered Turns of a workflow. */
export function originalsMethods(db: DatabaseSync): OriginalsStore {
  return {
    recentOriginals: (bundle, limit) =>
      Promise.resolve(
        db
          .prepare(
            `SELECT * FROM (SELECT rowid AS seq, * FROM terns WHERE bundle = ? AND replay_of IS NULL
             AND status = 'answered' ORDER BY rowid DESC LIMIT ?) ORDER BY seq`,
          )
          .all(bundle, limit)
          .map(toTurn),
      ),
  };
}
