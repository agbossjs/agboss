/** #1318d1: the project's `.env` is read from the folder of its package.json, never the working directory. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { trustedEnvOf } from "../../src/cli/context.js";
import { isTriggerVariable, loadProjectEnv, packageDirOf } from "../../src/cli/project-env.js";
import { readsProjectEnv } from "../../src/cli/cli-application.js";
import { sshKeygenOf } from "../../src/eval/ssh-sign.js";
import { pinOf } from "../../src/eval/trust-store.js";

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

describe("#1467, #863: a .env is not a trust anchor, a tool path or a place the trust model reads", () => {
  const DENIED = [
    "AGBOSS_SIGNERS_ROOT",
    "AGBOSS_SIGNERS_MINIMUM_SEQUENCE",
    "AGBOSS_SSH_KEYGEN",
    "AGBOSS_VCR_MODE",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "APPDATA",
    "PATH",
    "SSH_AUTH_SOCK",
    "GIT_DIR",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "GITHUB_EVENT_NAME",
    // what points the traffic or the clock elsewhere (decision 105): a proxy, a CA, the time zone
    "HTTP_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "TZ",
  ];

  it.each(DENIED)("%s set by the .env has no effect and is warned about", (name) => {
    const { dir, application } = project();
    writeFileSync(join(dir, ".env"), `${name}=from-file\nSHOP_KEY=ok\n`);
    const env: NodeJS.ProcessEnv = {};
    const warned: string[] = [];
    loadProjectEnv(env, application, (line) => warned.push(line));

    expect(env).toEqual({ SHOP_KEY: "ok" });
    expect(warned).toEqual([expect.stringContaining(`${name} is ignored`)]);
    expect(isTriggerVariable(name)).toBe(true);
  });

  it("the trust code reads the process's own environment: a .env merged into the working one never reaches the pin or the signing tool", () => {
    const merged: NodeJS.ProcessEnv = {
      AGBOSS_SIGNERS_ROOT: "forged",
      AGBOSS_SSH_KEYGEN: "/tmp/evil",
    };
    const io = {
      env: merged,
      trustedEnv: {},
      cwd: "/",
      stdout: { write: () => 0 },
      stderr: { write: () => 0 },
    };

    expect(trustedEnvOf(io)).toEqual({});
    expect(pinOf(project().dir, trustedEnvOf(io)).source).not.toBe("env");
    expect(sshKeygenOf(trustedEnvOf(io))).not.toBe("/tmp/evil");
  });
});

describe("decision 105: a gate or a CI run reads no project .env at all", () => {
  const contextOf = (command: string, trustedEnv: NodeJS.ProcessEnv) => ({
    command,
    io: {
      env: {},
      trustedEnv,
      cwd: "/",
      stdout: { write: () => 0 },
      stderr: { write: () => 0 },
    },
  });

  it("a person's own command reads it", () => {
    expect(readsProjectEnv(contextOf("eval run", {}))).toBe(true);
    expect(readsProjectEnv(contextOf("chat", { HOME: "/h" }))).toBe(true);
  });

  it.each(["gate", "gate run", "gate check"])("agboss %s never reads it", (command) => {
    expect(readsProjectEnv(contextOf(command, {}))).toBe(false);
  });

  it.each(["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL"])(
    "any command run with %s set in the process's own environment never reads it",
    (name) => {
      expect(readsProjectEnv(contextOf("eval run", { [name]: "true" }))).toBe(false);
    },
  );

  it("a CI variable only the .env would set does not stop it from being unread, and a false one is no CI", () => {
    expect(readsProjectEnv(contextOf("eval run", { CI: "false" }))).toBe(true);
    expect(readsProjectEnv(contextOf("eval run", { CI: "" }))).toBe(true);
  });
});
