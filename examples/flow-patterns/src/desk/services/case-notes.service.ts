import { Injectable, type CompactionTurn } from "@agboss/core";

/**
 * Where `case-notes-memory` keeps a thread's old turns (#382): one line per turn here; a real
 * one writes the facts to a CRM and returns what the desk's agent should remember.
 */
@Injectable({ effect: "pure" })
export class CaseNotesService {
  notesOf(
    previous: readonly string[],
    turns: readonly CompactionTurn[],
  ): Promise<readonly string[]> {
    const lines = turns.map((turn) => `${turn.start} → ${turn.finish}`);
    return Promise.resolve([
      ...previous,
      `${String(turns.length)} earlier turn(s): ${lines.join("; ")}`,
    ]);
  }
}
