/**
 * The trust boundary of a tool's data (#1527): whatever a tool, a remote server or an error gives is
 * data, never the harness speaking. Its model is told that only a `<system-reminder>` carrying its
 * run's token is trusted; a tag of that name or a `<tool-data>` frame inside tool data is written
 * so that it can never open or close one — `<` of the tag becomes `&lt;`. Idempotent: a text already
 * neutralized is returned as it is.
 */

/** `<system-reminder`, `</system-reminder`, `<tool-data`, `</tool-data` — any case, spaces after `<` or `/`. */
const FRAME_TAG = /<(\s*\/?\s*)(system-reminder|tool-data)/giu;

/** The text with every frame tag neutralized; a text without one is returned as it is. */
export const neutralizedToolText = (text: string): string =>
  text.replace(FRAME_TAG, (_match, slash: string, name: string) => `&lt;${slash}${name}`);
