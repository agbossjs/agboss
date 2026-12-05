import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";

/**
 * Test isolation: `agboss signers init` and the pins write under the developer's config folder (`$XDG_CONFIG_HOME`,
 * `~/.config`, `%APPDATA%`). Every test gets its own temp folder for all of them, so a test run never touches the
 * real one; a test that needs another value sets it itself (`vi.stubEnv`, or the `env` of its `agboss` call).
 */
let home: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agboss-test-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("APPDATA", join(home, "AppData", "Roaming"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});
