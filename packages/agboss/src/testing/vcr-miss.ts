import { CassetteMissingError } from "./errors.js";
import { RE_RECORD } from "./vcr-file.js";
import { cassetteDiffOf, diffLinesOf, type CassetteDiffInput } from "./vcr-diff.js";

/** The miss of a replay (#1622): the one-line message of before, the closest recording's differences under it, and the diff as data. */
export function missingOf(site: CassetteDiffInput): CassetteMissingError {
  const cassetteDiff = cassetteDiffOf(site);
  const { file, key } = site;
  const head = `${file} has no recording of this ${key} request (${String(cassetteDiff.recordedForKey)} recorded for ${key}: a prompt, tool or input changed) — ${RE_RECORD}`;
  return new CassetteMissingError({
    message: [head, ...diffLinesOf(cassetteDiff)].join("\n"),
    cassetteDiff,
  });
}
