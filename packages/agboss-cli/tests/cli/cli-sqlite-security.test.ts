/**
 * #998 security: shell-quoted `nextCommand` / `resumeCommand` values, and the trust rules of the local CLI
 * state (`.agboss/cli.sqlite`): the walk stops at `$HOME`, and a foreign-owned, group- or world-writable
 * or linked `.agboss` / `cli.sqlite` is refused, checked on the opened descriptor.
 */
import {
  chmodSync,
  closeSync,
  openSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { isMainThread } from "node:worker_threads";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PauseRespondent } from "@agboss/core";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  cliSqlitePathOf,
  assertOwnedPrivate,
  cliStateRootOf,
  swapUmask,
  underPrivateUmask,
} from "../../src/cli/cli-sqlite.js";
import { resumeCommandFor } from "../../src/cli/run-pause.js";
import { shellWordOf } from "../../src/cli/shell-quote.js";
import { assertChatTty, assertCreateTty, assertServerTty } from "../../src/cli/tty-guard.js";

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-998-sec-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ctxOf = (
  command: string,
  values: OptionValues = {},
  cwd = "/tmp",
  env: NodeJS.ProcessEnv = {},
): CommandContext => ({
  command,
  values,
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    env,
    cwd,
    stdinIsTTY: false,
  },
  say: () => undefined,
  warn: () => undefined,
});

const refusalOf = (fn: () => unknown): { readonly code: string; readonly message: string } => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error("expected a CliError");
};

const nextCommandOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error.advice.nextCommand;
    throw error;
  }
  throw new Error("expected a CliError");
};

describe("shell quoting of pasted commands", () => {
  it("leaves safe words alone and single-quotes everything else, an embedded quote as '\\''", () => {
    expect(shellWordOf("acme-1.2/x_y:z@v+w=1,2%")).toBe("acme-1.2/x_y:z@v+w=1,2%");
    expect(shellWordOf("")).toBe("''");
    expect(shellWordOf("a b")).toBe("'a b'");
    expect(shellWordOf("$(x)")).toBe("'$(x)'");
    expect(shellWordOf("'; rm -rf ~ #")).toBe("''\\''; rm -rf ~ #'");
    expect(shellWordOf("it's")).toBe("'it'\\''s'");
    expect(shellWordOf("a\nb")).toBe("'a\nb'");
  });

  it("resumeCommandFor quotes the pause id, the tenant and the owner", () => {
    expect(resumeCommandFor("p1", PauseRespondent.Owner, "default", undefined)).toBe(
      "agboss run --pause p1 --decision '<json>' --json",
    );
    expect(resumeCommandFor("'; rm -rf ~ #", PauseRespondent.Owner, "$(x)", "a b")).toBe(
      "agboss run --pause ''\\''; rm -rf ~ #' --decision '<json>' --tenant '$(x)' --owner 'a b' --json",
    );
    expect(resumeCommandFor("p2", PauseRespondent.Delegate, "t 1", "ignored")).toBe(
      "agboss run --pause p2 --decision '<json>' --tenant 't 1' --answered-by <actor> --json",
    );
  });

  it("the tty guards quote the project name, the start and the server arguments", () => {
    expect(
      nextCommandOf(() => {
        assertCreateTty(ctxOf("create"), "x; rm -rf ~", false);
      }),
    ).toBe("agboss create 'x; rm -rf ~' --yes");
    expect(
      nextCommandOf(() => {
        assertChatTty(ctxOf("chat", { start: "$(x)" }));
      }),
    ).toBe("agboss run --start '$(x)' \"<task>\" --json");
    expect(
      nextCommandOf(() => {
        assertServerTty(ctxOf("eval ui"), "eval ui", ["--dir", "my dir'; x"]);
      }),
    ).toBe("agboss eval ui --dir 'my dir'\\''; x' --headless");
  });
});

describe("local CLI state trust", () => {
  const projectOf = (): { readonly root: string; readonly state: string; readonly db: string } => {
    const root = tempDir();
    writeFileSync(join(root, "package.json"), JSON.stringify({ agboss: {} }));
    return { root, state: join(root, ".agboss"), db: join(root, ".agboss", "cli.sqlite") };
  };

  it("runs the work under umask 0077 and restores the old one, also when the work fails", async () => {
    const calls: number[] = [];
    const swap = (mask: number): number => {
      calls.push(mask);
      return 0o022;
    };
    expect(await underPrivateUmask(() => Promise.resolve("done"), swap)).toBe("done");
    expect(calls).toEqual([0o077, 0o022]);
    calls.length = 0;
    await expect(underPrivateUmask(() => Promise.reject(new Error("boom")), swap)).rejects.toThrow(
      "boom",
    );
    expect(calls).toEqual([0o077, 0o022]);
  });

  it("leaves the umask alone where it cannot be set, and sets and restores the real one otherwise", async () => {
    const calls: number[] = [];
    const cannot = (mask: number): number => {
      calls.push(mask);
      return -1;
    };
    expect(await underPrivateUmask(() => Promise.resolve(1), cannot)).toBe(1);
    expect(calls).toEqual([0o077]);
    if (isMainThread) {
      const before = swapUmask(0o022);
      swapUmask(before);
      expect(before).toBe(swapUmask(before));
      const root = tempDir();
      await underPrivateUmask(() => {
        mkdirSync(join(root, ".agboss"));
        writeFileSync(join(root, ".agboss", "cli.sqlite"), "");
        return Promise.resolve();
      });
      expect(lstatSync(join(root, ".agboss")).mode & 0o077).toBe(0);
      expect(lstatSync(join(root, ".agboss", "cli.sqlite")).mode & 0o077).toBe(0);
      expect(swapUmask(before)).toBe(before);
    } else {
      expect(swapUmask(0o022)).toBe(-1);
    }
  });

  it("accepts a private state, with the refusal's advice on the unsafe one, and leaks no descriptor", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    const open = (): number => readdirSync("/dev/fd").length;
    const before = open();
    for (let round = 0; round < 3; round += 1) {
      expect(cliSqlitePathOf(ctxOf("run", {}, root))).toBe(db);
    }
    chmodSync(db, 0o666);
    let advice: CliError["advice"] | undefined;
    for (let round = 0; round < 3; round += 1) {
      try {
        cliSqlitePathOf(ctxOf("run", {}, root));
      } catch (error) {
        advice = error instanceof CliError ? error.advice : undefined;
      }
    }
    expect(advice).toEqual({
      hint: "make .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
    });
    expect(open()).toBe(before);
  });

  it("refuses a world-writable file and a group-writable folder with run.state-unsafe", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    chmodSync(db, 0o666);
    expect(refusalOf(() => cliSqlitePathOf(ctxOf("run", {}, root)))).toEqual({
      code: "run.state-unsafe",
      message:
        ".agboss/cli.sqlite is writable by its group or by others: refusing to open local CLI state — see agboss help run",
    });
    chmodSync(db, 0o600);
    chmodSync(state, 0o775);
    expect(refusalOf(() => cliSqlitePathOf(ctxOf("chat", {}, root)))).toEqual({
      code: "run.state-unsafe",
      message:
        ".agboss is writable by its group or by others: refusing to open local CLI state — see agboss help chat",
    });
    chmodSync(state, 0o700);
    chmodSync(db, 0o620);
    expect(refusalOf(() => cliSqlitePathOf(ctxOf("run", {}, root))).code).toBe("run.state-unsafe");
  });

  it("refuses an entry owned by another user, by the descriptor", () => {
    const { root } = projectOf();
    const file = join(root, "package.json");
    chmodSync(file, 0o600);
    const fd = openSync(file, "r");
    try {
      const uid = userInfo().uid;
      expect(() => {
        assertOwnedPrivate("run", "x", fd, uid);
      }).not.toThrow();
      expect(() => {
        assertOwnedPrivate("run", "x", fd, -1);
      }).not.toThrow();
      expect(() => {
        assertOwnedPrivate("run", "x", fd);
      }).not.toThrow();
      expect(
        refusalOf(() => {
          assertOwnedPrivate("run", "x", fd, uid + 1);
        }),
      ).toEqual({
        code: "run.state-unsafe",
        message:
          "x is owned by another user: refusing to open local CLI state \u2014 see agboss help run",
      });
    } finally {
      closeSync(fd);
    }
  });

  it("refuses a file that cannot be opened and a symbolic link", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    if (process.getuid?.() !== 0) {
      chmodSync(db, 0o000);
      expect(refusalOf(() => cliSqlitePathOf(ctxOf("run", {}, root)))).toEqual({
        code: "run.state-link",
        message:
          ".agboss/cli.sqlite cannot be opened safely (a link, or not readable): refusing to open local CLI state — see agboss help run",
      });
      chmodSync(db, 0o600);
    }
    rmSync(db);
    symlinkSync(join(root, "package.json"), db);
    expect(refusalOf(() => cliSqlitePathOf(ctxOf("run", {}, root))).code).toBe("run.state-link");
    rmSync(db);
    rmSync(state, { recursive: true });
    symlinkSync(root, state);
    expect(refusalOf(() => cliSqlitePathOf(ctxOf("run", {}, root))).code).toBe("run.state-link");
  });

  it("never walks above $HOME, and still finds a project at $HOME itself", () => {
    const above = tempDir();
    writeFileSync(join(above, "package.json"), JSON.stringify({ agboss: {} }));
    const home = join(above, "home");
    const work = join(home, "work", "deep");
    mkdirSync(work, { recursive: true });
    expect(cliStateRootOf(work, home)).toBe(work);
    expect(cliSqlitePathOf(ctxOf("run", {}, work, { HOME: home }))).toBe(
      join(work, ".agboss", "cli.sqlite"),
    );
    writeFileSync(join(home, "package.json"), JSON.stringify({ agboss: {} }));
    expect(cliStateRootOf(work, home)).toBe(home);
    expect(cliStateRootOf(work, join(home, "other"))).toBe(home);
  });
});
