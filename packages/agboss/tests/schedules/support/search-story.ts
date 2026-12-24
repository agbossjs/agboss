import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the searches of the schedules (#1615) leave the story of each seed that failed: a file a seed, ignored by git. */
const FOLDER = fileURLToPath(
  new URL("../../../../../.artifacts/schedule-search/", import.meta.url),
);

/** Writes what a failing seed did and which rule it broke into a file of its own; the text, and where it is. */
export function toldStory(
  name: string,
  problems: readonly string[],
  story: readonly string[],
): string {
  const text = [name, ...problems.map((one) => `PROBLEM ${one}`), ...story].join("\n");
  mkdirSync(FOLDER, { recursive: true });
  const at = new Date().toISOString().replaceAll(":", "-");
  const file = join(FOLDER, `${name.replaceAll(/[^\w=-]+/g, "_").slice(0, 120)}-${at}.txt`);
  writeFileSync(file, `${text}\n`);
  return `\n${text}\n(${file})`;
}
