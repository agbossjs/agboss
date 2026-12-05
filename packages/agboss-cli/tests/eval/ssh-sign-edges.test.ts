/**
 * #1467 (decisions 50 and 58): the signing of a record with `ssh-keygen -Y sign` — the one that is looked up, the key it reads, what
 * it is asked and handed, and what is said when it cannot run or does not sign. A stand-in `ssh-keygen` made for the test says
 * what it was given.
 */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../../src/cli/errors.js";

const mocks = vi.hoisted(() => ({ present: new Set<string>() }));
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: string) =>
      mocks.present.size > 0 && mocks.present.has(path)
        ? true
        : mocks.present.size === 0
          ? actual.existsSync(path)
          : false,
  };
});

const { publicKeyTextOf, signWithSshKeygen, sshKeygenOf } =
  await import("../../src/eval/ssh-sign.js");

const dir = mkdtempSync(join(tmpdir(), "agboss-ssh-sign-"));
const INSTALL =
  process.platform === "darwin"
    ? "install OpenSSH with FIDO2 support: brew install openssh"
    : process.platform === "win32"
      ? "install Win32-OpenSSH 8.9 or newer: winget install Microsoft.OpenSSH.Beta"
      : "install an OpenSSH 8.2 or newer built with FIDO2 support (libfido2)";

const caught = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("did not throw");
};

/** An `ssh-keygen` that writes its arguments and what it read to files beside it, then prints `out` and exits with `exit`. */
function standIn(
  name: string,
  out: string,
  exit = 0,
): { file: string; args: () => string[]; input: () => string } {
  const file = join(dir, name);
  const argsFile = `${file}.args`;
  const inputFile = `${file}.input`;
  writeFileSync(
    file,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\n' "$a"; done > '${argsFile}'\ncat > '${inputFile}'\nprintf '%s' '${out}'\nexit ${String(exit)}\n`,
  );
  chmodSync(file, 0o755);
  return {
    file,
    args: () => readFileSync(argsFile, "utf8").trim().split("\n"),
    input: () => readFileSync(inputFile, "utf8"),
  };
}

beforeEach(() => {
  mocks.present.clear();
});

describe("the ssh-keygen that is looked up", () => {
  const candidates = [
    "/opt/homebrew/bin/ssh-keygen",
    "/usr/local/bin/ssh-keygen",
    "/usr/bin/ssh-keygen",
    "/bin/ssh-keygen",
    "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe",
  ];

  it("is the absolute one the environment names", () => {
    expect(sshKeygenOf({ AGBOSS_SSH_KEYGEN: "/opt/fido/ssh-keygen" })).toBe("/opt/fido/ssh-keygen");
  });

  it.each(["ssh-keygen", "./ssh-keygen", "bin/ssh-keygen"])(
    "refuses %s: a name PATH could answer",
    (given) => {
      expect(caught(() => sshKeygenOf({ AGBOSS_SSH_KEYGEN: given }))).toMatchObject({
        kind: "usage",
        code: "usage.signing-unavailable",
        message:
          "AGBOSS_SSH_KEYGEN must be an absolute path: a bare name is looked up on PATH, which a project can shadow",
      });
    },
  );

  it("looks in the system's places when the variable is not there or empty, the first that exists, in the order of the list", () => {
    for (const [index, path] of candidates.entries()) {
      mocks.present.clear();
      for (const later of candidates.slice(index)) mocks.present.add(later);

      expect(sshKeygenOf({}), path).toBe(path);
      expect(sshKeygenOf({ AGBOSS_SSH_KEYGEN: "" }), path).toBe(path);
    }
  });

  it("says where it looked, and that PATH is not searched, when there is none", () => {
    mocks.present.add("/nowhere");

    expect(caught(() => sshKeygenOf({}))).toMatchObject({
      kind: "usage",
      code: "usage.signing-unavailable",
      message: `no ssh-keygen in a system place (${candidates.join(", ")}); PATH is not searched — ${INSTALL}`,
    });
  });
});

describe("what to install, by the system", () => {
  const messageOn = async (platform: string): Promise<string> => {
    const saved = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      vi.resetModules();
      const fresh = await import("../../src/eval/ssh-sign.js");
      mocks.present.add("/nowhere");
      try {
        fresh.sshKeygenOf({});
      } catch (error) {
        return error instanceof Error ? error.message : "";
      }
      return "";
    } finally {
      Object.defineProperty(process, "platform", { value: saved });
    }
  };

  it.each([
    ["darwin", "install OpenSSH with FIDO2 support: brew install openssh"],
    ["win32", "install Win32-OpenSSH 8.9 or newer: winget install Microsoft.OpenSSH.Beta"],
    ["linux", "install an OpenSSH 8.2 or newer built with FIDO2 support (libfido2)"],
  ])("on %s says to %s", async (platform, install) => {
    expect((await messageOn(platform)).endsWith(`; PATH is not searched — ${install}`)).toBe(true);
  });
});

describe("the public key of a key", () => {
  it("is the text of the .pub beside the key, or of the .pub named, trimmed", () => {
    writeFileSync(join(dir, "k1.pub"), "  ssh-ed25519 AAAA k1\n");

    expect(publicKeyTextOf(join(dir, "k1"))).toBe("ssh-ed25519 AAAA k1");
    expect(publicKeyTextOf(join(dir, "k1.pub"))).toBe("ssh-ed25519 AAAA k1");
  });

  it("is refused where there is no .pub, naming the file", () => {
    const key = join(dir, "none");

    expect(caught(() => publicKeyTextOf(key))).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: `no public key at ${key}.pub — --key names the key file; its .pub sits beside it`,
    });
    expect(caught(() => publicKeyTextOf(`${key}.pub`)).message).toContain(
      `no public key at ${key}.pub —`,
    );
  });
});

describe("a signature", () => {
  const SIGNATURE = "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";

  it("is what the stand-in printed, asked for the key and the namespace with the text on its input", () => {
    const keygen = standIn("ok", SIGNATURE);

    const signature = signWithSshKeygen("/keys/alice", "agboss-ns", "the text\nof two lines", {
      AGBOSS_SSH_KEYGEN: keygen.file,
    });

    expect(signature).toBe(SIGNATURE);
    expect(keygen.args()).toEqual(["-Y", "sign", "-f", "/keys/alice", "-n", "agboss-ns"]);
    expect(keygen.input()).toBe("the text\nof two lines");
  });

  it("is refused when ssh-keygen exits non-zero, with its exit code, and when it prints no signature", () => {
    const failing = standIn("failing", SIGNATURE, 3);
    const silent = standIn("silent", "nothing signed", 0);

    for (const [keygen, status] of [
      [failing, "3"],
      [silent, "0"],
    ] as const)
      expect(
        caught(() => signWithSshKeygen("/k", "ns", "t", { AGBOSS_SSH_KEYGEN: keygen.file })),
      ).toMatchObject({
        kind: "usage",
        code: "usage.signing-failed",
        message: `ssh-keygen did not sign (exit ${status}) — a hardware key needs ${INSTALL}; nothing was written`,
      });
  });

  it("is refused when ssh-keygen cannot run at all, saying why and what to install", () => {
    const error = caught(() =>
      signWithSshKeygen("/k", "ns", "t", { AGBOSS_SSH_KEYGEN: join(dir, "absent-keygen") }),
    );

    expect(error).toMatchObject({ kind: "usage", code: "usage.signing-unavailable" });
    expect(error.message).toMatch(/^ssh-keygen could not run \(.+ENOENT.*\) — /u);
    expect(error.message.endsWith(`— ${INSTALL}`)).toBe(true);
  });
});
