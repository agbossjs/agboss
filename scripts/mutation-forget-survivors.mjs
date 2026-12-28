// Before an incremental mutation run (#1609): drops from the shard's cached run every mutant that did not end well, so
// it is tested again. Stryker cannot tell which tests reach a static mutant, so it would reuse its old "Survived" even
// after a test that kills it was written. A file that is not there is a cold run: nothing to do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const RETESTED = new Set(["Survived", "NoCoverage", "RuntimeError"]);

const path = process.argv[2] ?? "";
if (existsSync(path)) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  let dropped = 0;
  for (const file of Object.values(report.files)) {
    const kept = file.mutants.filter((mutant) => !RETESTED.has(mutant.status));
    dropped += file.mutants.length - kept.length;
    file.mutants = kept;
  }
  writeFileSync(path, JSON.stringify(report));
  process.stdout.write(
    `forgot ${String(dropped)} mutants of the cached run; they are tested again\n`,
  );
}
