import { mkdtempSync } from "node:fs";
import { join } from "node:path";

/**
 * A fresh folder beside the `eval-dataset` fixture, for a test's own copy of it (the fixture's imports are
 * relative to its depth, so a copy cannot live in `os.tmpdir()`). The name starts with a dot: `agboss check`
 * and `eval` find suites by walking the application's folder (`load-eval-suites.ts` skips dot folders), and
 * every other test whose application lives under `fixtures/cli` walks this one — a copy another test made, or
 * removed between the listing and the read, must stay invisible to them. The caller removes only its own.
 */
export function copyFolderBesideFixture(fixture: string, prefix: string): string {
  return mkdtempSync(join(fixture, "..", `.${prefix}`));
}
