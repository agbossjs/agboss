import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { CliError } from "../cli/errors.js";

/**
 * Signing a person's record with `ssh-keygen -Y sign` (#1467, decisions 50 and 58): only signing calls it —
 * verification is pure TypeScript. Stock macOS `/usr/bin/ssh-keygen` is built without `libfido2` and
 * Windows 10 ships OpenSSH 8.1, so it probes `AGBOSS_SSH_KEYGEN`, Homebrew's, `/usr/local`, then `PATH`,
 * and says exactly what to install when a hardware key cannot be used.
 */

const CANDIDATES = ["/opt/homebrew/bin/ssh-keygen", "/usr/local/bin/ssh-keygen"];

/** The `ssh-keygen` to use: the environment's, a package manager's, then the one on `PATH`. */
export function sshKeygenOf(env: NodeJS.ProcessEnv): string {
  const given = env.AGBOSS_SSH_KEYGEN;
  if (given !== undefined && given !== "") return given;
  return CANDIDATES.find((path) => existsSync(path)) ?? "ssh-keygen";
}

const INSTALL =
  process.platform === "darwin"
    ? "install OpenSSH with FIDO2 support: brew install openssh"
    : process.platform === "win32"
      ? "install Win32-OpenSSH 8.9 or newer: winget install Microsoft.OpenSSH.Beta"
      : "install an OpenSSH 8.2 or newer built with FIDO2 support (libfido2)";

/** The public key line of `key` (a `.pub` file, or the private key's `.pub` beside it). */
export function publicKeyTextOf(key: string): string {
  const path = key.endsWith(".pub") ? key : `${key}.pub`;
  if (!existsSync(path))
    throw new CliError(
      "usage",
      "usage.option-value",
      `no public key at ${path} — --key names the key file; its .pub sits beside it`,
    );
  return readFileSync(path, "utf8").trim();
}

/** Signs `text` in `namespace` with the key at `key`; the touch (or a passphrase) is asked on the terminal. */
export function signWithSshKeygen(
  key: string,
  namespace: string,
  text: string,
  env: NodeJS.ProcessEnv,
): string {
  const result = spawnSync(sshKeygenOf(env), ["-Y", "sign", "-f", key, "-n", namespace], {
    input: text,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (result.error !== undefined)
    throw new CliError(
      "usage",
      "usage.signing-unavailable",
      `ssh-keygen could not run (${result.error.message}) — ${INSTALL}`,
    );
  if (result.status !== 0 || !result.stdout.includes("BEGIN SSH SIGNATURE"))
    throw new CliError(
      "usage",
      "usage.signing-failed",
      `ssh-keygen did not sign (exit ${String(result.status)}) — a hardware key needs ${INSTALL}; nothing was written`,
    );
  return result.stdout;
}
