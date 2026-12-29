const OPEN = ["queued", "running", "paused"];

/** What a store answers to `findOpenRootsByThread` for a thread with these records: those that name a run and are not over. */
export const openAmong = <T>(records: readonly T[]): T[] =>
  records.filter((record) => {
    const { runId, status } = record as { runId?: string | null; status?: string };
    return typeof runId === "string" && status !== undefined && OPEN.includes(status);
  });
