/** #1318d1: the project's `.env` is read from the folder of its package.json, never the working directory. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTriggerVariable, loadProjectEnv, packageDirOf } from "../../src/cli/project-env.js";

function project(): { readonly dir: string; readonly application: string } {
  const dir = mkdtempSync(join(tmpdir(), "project-env-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), "{}");
  return { dir, application: join(dir, "src", "a.application.ts") };
}

describe("project .env", () => {
  it("is read from the package.json folder of the application, whatever the working directory", () => {
    const { dir, application } = project();
    writeFileSync(join(dir, ".env"), "SHOP_KEY=from-file\nSHOP_REGION=eu\n");
    const env: NodeJS.ProcessEnv = { SHOP_REGION: "us" };

    expect(loadProjectEnv(env, application)).toBe(join(dir, ".env"));
    // a variable the process already has wins
    expect(env).toEqual({ SHOP_KEY: "from-file", SHOP_REGION: "us" });
  });

  it("reads no .env.<name> file, and none in the working directory", () => {
    const { dir, application } = project();
    writeFileSync(join(dir, ".env.prod"), "SHOP_KEY=prod\n");
    const env: NodeJS.ProcessEnv = {};

    expect(loadProjectEnv(env, application)).toBeUndefined();
    expect(env).toEqual({});
  });

  it("finds the package folder upward from the application's folder", () => {
    const { dir } = project();
    mkdirSync(join(dir, "src", "deep"), { recursive: true });

    expect(packageDirOf(join(dir, "src", "deep"))).toBe(dir);
  });
});

describe("#863: loadProjectEnv and the trigger variables", () => {
  it("loads the keys and values of the file, leaves CI and trigger variables out and says so", () => {
    const { dir: root } = project();
    writeFileSync(
      join(root, ".env"),
      "OPENROUTER_KEY=k\nCI=true\nGITHUB_EVENT_NAME=pull_request\nGITHUB_REF_PROTECTED=false\nGITLAB_CI=1\nBUILDKITE=true\nBUILDKITE_BRANCH=x\nCIRCLECI=true\nTF_BUILD=True\nJENKINS_URL=u\nTEAMCITY_VERSION=1\nDRONE=true\nTRAVIS=true\nAGBOSS_TRIGGER=local\n",
    );
    const env: NodeJS.ProcessEnv = {};
    const warned: string[] = [];
    loadProjectEnv(env, join(root, "src", "a.application.ts"), (line) => warned.push(line));

    expect(env).toEqual({ OPENROUTER_KEY: "k" });
    expect(warned).toHaveLength(13);
    expect(warned[0]).toContain("CI is ignored");
  });

  it.each([
    "CI",
    "github_event_name",
    "GITHUB_REF_PROTECTED",
    "DRONE_BRANCH",
    "TRAVIS_PULL_REQUEST",
    "AGBOSS_TRIGGER",
  ])("%s is a trigger variable", (name) => {
    expect(isTriggerVariable(name)).toBe(true);
  });

  it.each(["OPENROUTER_API_KEY", "DATABASE_URL", "CIRCUS", "MYCI"])("%s is not", (name) => {
    expect(isTriggerVariable(name)).toBe(false);
  });
});
