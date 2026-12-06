/**
 * #1467 (ADR-0038): where the trust files are and what is pinned — the signature level `gates.yaml` declares, the repository's
 * identity across its worktrees, the pin from the environment or the operating system's config folder (and that a command never
 * overwrites one), and how the registry and the ledger are read at the level in force.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";

const mocks = vi.hoisted(() => ({
  home: "",
  verifyRegistry: vi.fn(),
  verifyLedger: vi.fn(),
  approvedSigningLevelOf: vi.fn(),
}));
vi.mock("node:os", async (importActual) => {
  const actual = await importActual<typeof import("node:os")>();
  return { ...actual, homedir: () => (mocks.home === "" ? actual.homedir() : mocks.home) };
});
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  verifyRegistry: mocks.verifyRegistry,
  verifyLedger: mocks.verifyLedger,
  approvedSigningLevelOf: mocks.approvedSigningLevelOf,
}));

const { pinOf, readTrust, repoIdOf, saveLocalPin, signingModeOf, trustPathsOf } =
  await import("../../src/eval/trust-store.js");

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-trust-store-")));
let seq = 0;
const folder = (): string => {
  const dir = join(base, `t${String(seq++)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const contextOf = (
  cwd: string,
  values: Record<string, string> = {},
  env: NodeJS.ProcessEnv = {},
): CommandContext => asFixture<CommandContext>({ values, io: { cwd, env } });

describe("the trust files", () => {
  it("are the project's own places unless --ledger and --signers say otherwise, relative to the working directory", () => {
    const root = folder();
    const cwd = folder();

    expect(trustPathsOf(contextOf(cwd), root)).toEqual({
      ledger: join(root, "eval", "approvals.jsonl"),
      signers: join(root, "signers.jsonl"),
    });
    expect(trustPathsOf(contextOf(cwd, { ledger: "l.jsonl", signers: "s/s.jsonl" }), root)).toEqual(
      {
        ledger: join(cwd, "l.jsonl"),
        signers: join(cwd, "s", "s.jsonl"),
      },
    );
    expect(trustPathsOf(contextOf(cwd, { ledger: "l.jsonl" }), root).signers).toBe(
      join(root, "signers.jsonl"),
    );
  });
});

describe("the signature level a project declares", () => {
  const modeWith = (yaml: string | undefined, name = "gates.yaml"): string => {
    const root = folder();
    if (yaml !== undefined) writeFileSync(join(root, name), yaml);
    return signingModeOf(root);
  };

  it("is hardware where nothing says otherwise", () => {
    expect(modeWith(undefined)).toBe("hardware");
    expect(modeWith("")).toBe("hardware");
    expect(modeWith("skills: warn\n")).toBe("hardware");
    expect(modeWith("signing: { mode: pgp }\n")).toBe("hardware");
    expect(modeWith("signing: {}\n")).toBe("hardware");
  });

  it.each(["hardware", "ssh-key", "none"])(
    "is %s where gates.yaml, or gates.yml, says so",
    (mode) => {
      expect(modeWith(`signing: { mode: ${mode} }\n`)).toBe(mode);
      expect(modeWith(`signing: { mode: ${mode} }\n`, "gates.yml")).toBe(mode);
    },
  );
});

describe("the identity of a repository", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd,
      stdio: "ignore",
    });
  };
  const idOf = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 24);

  it("is the hash of the real path of the git common directory, the same in every worktree", () => {
    const top = folder();
    git(top, "init", "-q", "-b", "main");
    writeFileSync(join(top, "a"), "a");
    git(top, "add", "a");
    git(top, "commit", "-q", "-m", "a");
    const other = join(folder(), "wt");
    git(top, "worktree", "add", "-q", other);

    const first = repoIdOf(top);
    const second = repoIdOf(other);

    expect(first.canonicalKey).toBe(join(top, ".git"));
    expect(first.id).toBe(idOf(join(top, ".git")));
    expect(first.id).toHaveLength(24);
    expect(second).toEqual(first);
  });

  it("is the hash of the root's real path where git has none to give", () => {
    const root = folder();

    expect(repoIdOf(root)).toEqual({ id: idOf(root), canonicalKey: root });
  });
});

describe("what is pinned", () => {
  const home = (): NodeJS.ProcessEnv => ({ XDG_CONFIG_HOME: folder() });

  it("is the root from the environment, with the checkpoint beside it when there is one: source env", () => {
    const root = folder();

    expect(pinOf(root, { AGBOSS_SIGNERS_ROOT: "abc" })).toEqual({
      genesisHash: "abc",
      source: "env",
    });
    expect(
      pinOf(root, {
        AGBOSS_SIGNERS_ROOT: "abc",
        AGBOSS_SIGNERS_CHECKPOINT: `7:${"ab".repeat(32)}`,
      }),
    ).toEqual({
      genesisHash: "abc",
      minimumSequence: 7,
      minimumHead: "ab".repeat(32),
      source: "env",
    });
  });

  it("is a root of nothing, from the environment, no root at all: the local pin, or none", () => {
    const root = folder();
    const env = home();

    expect(pinOf(root, { ...env, AGBOSS_SIGNERS_ROOT: "" })).toEqual({ source: "none" });
    expect(pinOf(root, env)).toEqual({ source: "none" });
    expect(pinOf(root, { ...env, AGBOSS_SIGNERS_CHECKPOINT: "7:x" })).toEqual({ source: "none" });
  });

  it("is a local pin with no head when the file has none: the sequence alone", () => {
    const root = folder();
    const env = home();
    const file = saveLocalPin(root, env, "genesis-1", 4, "head-4");
    writeFileSync(file, JSON.stringify({ registryGenesisHash: "genesis-1", minimumSequence: 4 }));

    const pin = pinOf(root, env);

    expect(pin).toStrictEqual({ genesisHash: "genesis-1", minimumSequence: 4, source: "local" });
  });

  it("is kept where the system keeps a user's config: APPDATA on Windows (or the home's AppData/Roaming), else XDG_CONFIG_HOME", () => {
    const root = folder();
    const saved = process.platform;
    const id = repoIdOf(root).id;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const appData = folder();
      expect(saveLocalPin(root, { APPDATA: appData }, "g", 1, "h1")).toBe(
        join(appData, "agboss", "pins", `${id}.json`),
      );
      mocks.home = folder();
      expect(saveLocalPin(root, {}, "g", 1, "h1")).toBe(
        join(mocks.home, "AppData", "Roaming", "agboss", "pins", `${id}.json`),
      );
      Object.defineProperty(process, "platform", { value: "linux" });
      const xdg = folder();
      expect(saveLocalPin(root, { APPDATA: appData, XDG_CONFIG_HOME: xdg }, "g", 1, "h1")).toBe(
        join(xdg, "agboss", "pins", `${id}.json`),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: saved });
      mocks.home = "";
    }
  });

  it("is the local pin of the repository, in the config folder: agboss/pins/<id>.json", () => {
    const root = folder();
    const env = home();
    const file = saveLocalPin(root, env, "genesis-1", 4, "head-4");

    expect(file).toBe(
      join(env.XDG_CONFIG_HOME ?? "", "agboss", "pins", `${repoIdOf(root).id}.json`),
    );
    expect(pinOf(root, env)).toEqual({
      genesisHash: "genesis-1",
      minimumSequence: 4,
      minimumHead: "head-4",
      source: "local",
    });
  });
});

describe("the local pin", () => {
  const home = (): NodeJS.ProcessEnv => ({ XDG_CONFIG_HOME: folder() });
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

  it("is written with the repository, the root, the sequence, the head and the time of pinning, and ends in a newline", () => {
    const root = folder();
    const env = home();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    let file: string;
    try {
      file = saveLocalPin(root, env, "g", 3, "h3");
    } finally {
      vi.useRealTimers();
    }

    const text = readFileSync(file, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    const pin = read(file);
    expect(pin).toMatchObject({
      canonicalKey: repoIdOf(root).canonicalKey,
      registryGenesisHash: "g",
      minimumSequence: 3,
      minimumHead: "h3",
    });
    expect(pin.pinnedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(Object.keys(pin)).toEqual([
      "canonicalKey",
      "registryGenesisHash",
      "minimumSequence",
      "minimumHead",
      "pinnedAt",
    ]);
  });

  it("advances the sequence and the head together, and never takes one back", () => {
    const root = folder();
    const env = home();
    const file = saveLocalPin(root, env, "g", 3, "h3");

    saveLocalPin(root, env, "g", 5, "h5");
    expect(read(file)).toMatchObject({ minimumSequence: 5, minimumHead: "h5" });
    saveLocalPin(root, env, "g", 4, "h4");
    expect(read(file)).toMatchObject({ minimumSequence: 5, minimumHead: "h5" });
    saveLocalPin(root, env, "g", 5, "other-h5");
    expect(read(file)).toMatchObject({ minimumSequence: 5, minimumHead: "h5" });
  });

  it("is never overwritten by another root: a conflict, naming the file, that a person resolves by deleting it", () => {
    const root = folder();
    const env = home();
    const file = saveLocalPin(root, env, "g", 3, "h3");

    let error: unknown;
    try {
      saveLocalPin(root, env, "another", 9, "h9");
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(CliError);
    expect(error).toMatchObject({
      kind: "conflict",
      code: "signers.pin-conflict",
      message: `the local pin (${file}) holds another root: a trust anchor is never overwritten by a command — a person deletes the pin file to reset it`,
    });
    expect(read(file)).toMatchObject({ registryGenesisHash: "g", minimumSequence: 3 });
    expect(existsSync(file)).toBe(true);
  });

  it("is overwritten with a new root and reset sequence when force is true (signers reset), and still refuses when force is false", () => {
    const root = folder();
    const env = home();
    const file = saveLocalPin(root, env, "g", 5, "h5");

    expect(() => saveLocalPin(root, env, "another", 0, "h0", { force: false })).toThrow(CliError);
    expect(read(file)).toMatchObject({
      registryGenesisHash: "g",
      minimumSequence: 5,
      minimumHead: "h5",
    });

    const again = saveLocalPin(root, env, "another", 0, "h0", { force: true });
    expect(again).toBe(file);
    expect(read(file)).toMatchObject({
      registryGenesisHash: "another",
      minimumSequence: 0,
      minimumHead: "h0",
    });
  });

  it("is kept in the home folder's .config when XDG_CONFIG_HOME names none", () => {
    const root = folder();
    mocks.home = folder();

    const file = saveLocalPin(root, {}, "g", 1, "h1");

    expect(file).toBe(join(mocks.home, ".config", "agboss", "pins", `${repoIdOf(root).id}.json`));
  });
});

describe("the trust that is read", () => {
  const registry = (over: Record<string, unknown> = {}) => ({ hardwareSince: undefined, ...over });
  beforeEach(() => {
    mocks.verifyRegistry.mockReset().mockImplementation(() => registry());
    mocks.verifyLedger.mockReset().mockReturnValue({ ledger: true });
    mocks.approvedSigningLevelOf.mockReset().mockReturnValue(undefined);
  });

  const project = (files: Record<string, string> = {}) => {
    const root = folder();
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return root;
  };
  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    XDG_CONFIG_HOME: folder(),
    ...extra,
  });

  it("is nothing signed yet where there is no registry: the declared level, no registry, no ledger", () => {
    const root = project({ "gates.yaml": "signing: { mode: ssh-key }\n" });

    const state = readTrust(contextOf(root, {}, env()), root);

    expect(state).toMatchObject({
      registryText: undefined,
      ledgerText: "",
      registry: undefined,
      ledger: undefined,
      mode: "ssh-key",
    });
    expect(mocks.verifyRegistry).not.toHaveBeenCalled();
    expect(mocks.verifyLedger).not.toHaveBeenCalled();
  });

  it("reads the files, the registry at the declared level, the ledger against it, and says what was pinned", () => {
    const root = project({
      "signers.jsonl": "registry text",
      "eval/approvals.jsonl": "ledger text",
      "gates.yaml": "signing: { mode: ssh-key }\n",
    });
    const pinEnv = env({ AGBOSS_SIGNERS_ROOT: "g" });

    const state = readTrust(contextOf(root, {}, pinEnv), root);

    expect(state.registryText).toBe("registry text");
    expect(state.ledgerText).toBe("ledger text");
    expect(state.mode).toBe("ssh-key");
    expect(state.pin).toEqual({ genesisHash: "g", source: "env" });
    expect(state.ledger).toEqual({ ledger: true });
    expect(mocks.verifyRegistry).toHaveBeenCalledTimes(1);
    expect(mocks.verifyRegistry).toHaveBeenCalledWith(
      "registry text",
      { genesisHash: "g", source: "env" },
      "ssh-key",
    );
    expect(mocks.verifyLedger).toHaveBeenCalledWith("ledger text", state.registry, "ssh-key");
    expect(mocks.approvedSigningLevelOf).toHaveBeenCalledWith(
      "ledger text",
      state.registry,
      "ssh-key",
    );
  });

  it.each([
    ["true", true],
    ["1", true],
    ["yes", true],
    ["", false],
    ["false", false],
    ["0", false],
  ])("requires the pin of a registry in a CI (CI=%j): %s", (ci, required) => {
    const root = project({ "signers.jsonl": "r" });

    readTrust(contextOf(root, {}, env({ CI: ci, AGBOSS_SIGNERS_ROOT: "g" })), root);

    const pinned = mocks.verifyRegistry.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(pinned.requirePin === true).toBe(required);
    expect(pinned.genesisHash).toBe("g");
  });

  it("requires no pin where no CI variable is set", () => {
    const root = project({ "signers.jsonl": "r" });

    readTrust(contextOf(root, {}, env({ AGBOSS_SIGNERS_ROOT: "g" })), root);

    expect(mocks.verifyRegistry.mock.calls[0]?.[1]).not.toHaveProperty("requirePin");
  });

  it.each([
    // declared, approved by the ledger, hardware since the registry's own ratchet → the level in force
    ["none", undefined, false, "none"],
    ["none", "ssh-key", false, "ssh-key"],
    ["none", "hardware", false, "hardware"],
    ["ssh-key", "none", false, "ssh-key"],
    ["ssh-key", "hardware", false, "hardware"],
    ["hardware", "none", false, "hardware"],
    ["hardware", "ssh-key", false, "hardware"],
    ["none", undefined, true, "hardware"],
    ["ssh-key", "ssh-key", true, "hardware"],
    ["hardware", undefined, true, "hardware"],
  ] as const)(
    "puts a declared level of %s, a ledger that approved %s and a registry hardware since %s at %s",
    (declared, approved, hardware, expected) => {
      const root = project({
        "signers.jsonl": "r",
        "gates.yaml": `signing: { mode: ${declared} }\n`,
      });
      mocks.approvedSigningLevelOf.mockReturnValue(approved);
      mocks.verifyRegistry.mockImplementation(() =>
        registry({ hardwareSince: hardware ? 3 : undefined }),
      );

      const state = readTrust(contextOf(root, {}, env()), root);

      expect(state.mode).toBe(expected);
      expect(mocks.verifyLedger).toHaveBeenCalledWith("", state.registry, expected);
    },
  );

  it("reads the registry again at a level that is stricter than the declared one, and once when it is the declared", () => {
    const root = project({ "signers.jsonl": "r", "gates.yaml": "signing: { mode: none }\n" });
    mocks.approvedSigningLevelOf.mockReturnValue("ssh-key");
    mocks.verifyRegistry.mockImplementation((_text: string, _pin: unknown, level: string) =>
      registry({ level }),
    );

    const state = readTrust(contextOf(root, {}, env()), root);

    expect(mocks.verifyRegistry.mock.calls.map((call) => String(call[2]))).toEqual([
      "none",
      "ssh-key",
    ]);
    expect(state.registry).toMatchObject({ level: "ssh-key" });
  });
});
