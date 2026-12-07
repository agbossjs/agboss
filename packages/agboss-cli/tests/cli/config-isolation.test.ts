/** Test isolation: a CLI test never reads or writes the developer's real config folder (pins, signers). */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, isolatedConfigEnv } from "./agboss.js";

const under = (path: string, root: string): boolean =>
  realpathSync(path).startsWith(realpathSync(root));

describe("test config isolation", () => {
  it("the home and the config folders of a test are under the temp dir", () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    for (const value of Object.values(isolatedConfigEnv())) {
      expect(value?.startsWith(tmpdir())).toBe(true);
    }
  });

  it("a signers init lands in the test's own config folder (the in-process helper)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-isolation-"));
    writeFileSync(join(cwd, "tsconfig.json"), "{}");
    writeFileSync(join(cwd, "gates.yaml"), "signing:\n  mode: ssh-key\n");
    execFileSync("git", ["init", "-q"], { cwd });
    const keys = mkdtempSync(join(tmpdir(), "agboss-isolation-keys-"));
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, "k")]);
    const pins = join(process.env.XDG_CONFIG_HOME ?? "", "agboss", "pins");

    const called = await agboss(["signers", "init", "--key", join(keys, "k"), "--id", "a"], cwd);
    expect(called.code, called.stderr).toBe(0);
    expect(existsSync(pins) && readdirSync(pins).length).toBeGreaterThan(0);
    expect(under(pins, tmpdir())).toBe(true);
  });
});
