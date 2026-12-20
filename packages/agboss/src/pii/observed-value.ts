import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import { summarisedForObservers } from "../dto/summary.js";

/** What an observer sees of a value: its heavy DTO fields summarised (#1689), a file's bytes never shown (#899). */
export const shownOf = (data: unknown): unknown => redactedFilesIn(summarisedForObservers(data));
