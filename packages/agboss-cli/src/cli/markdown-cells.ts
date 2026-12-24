/** Text that goes into a GitHub-flavoured Markdown table or code span without breaking out of it (#1629). */

/** Control characters (a newline included) read as one space: a cell is one line. */
const oneLine = (text: string): string => text.replace(/\p{Cc}+/gu, " ");

/** A name or a word as a table cell: markup, links and tags are text, a pipe is not a column. */
export const cellOf = (text: string): string =>
  oneLine(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** A command or an id as a code span (fenced by more backticks than it holds), its pipes escaped for a table. */
export function codeOf(text: string): string {
  const line = oneLine(text).replaceAll("|", "\\|");
  const longest = Math.max(0, ...(line.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${line} ${fence}`;
}

/** A table: the header, the rule, then the rows. */
export const tableOf = (header: readonly string[], rows: readonly (readonly string[])[]): string =>
  [header, header.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
