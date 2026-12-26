/**
 * #998 security: shell-quoted `nextCommand` / `resumeCommand` values, and the trust rules of the local CLI
 * state (`.agboss/cli.sqlite`): the walk stops at `$HOME`, and a foreign-owned, group- or world-writable
 * or linked `.agboss` / `cli.sqlite` is refused, checked on the opened descriptor.
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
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
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PauseRespondent } from "@agboss/core";
import { openStoragesForReading } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  cliSqlitePathOf,
  cliStateRootOf,
  cliStateOf as openCliState,
  type CliState,
} from "../../src/cli/cli-sqlite.js";
import { assertOwnedPrivate, isSame } from "../../src/cli/cli-sqlite-entry.js";
import { resumeCommandFor, runWayOf } from "../../src/cli/run-pause.js";
import { shellWordOf } from "../../src/cli/shell-quote.js";
import { assertChatTty, assertCreateTty, assertServerTty } from "../../src/cli/tty-guard.js";

const dirs: string[] = [];
const states: CliState[] = [];

/** `cliStateOf`, its descriptors closed after the test. */
const cliStateOf = (
  context: CommandContext,
  afterOpen?: (path: string) => void,
): CliState | undefined => {
  const state = openCliState(context, afterOpen);
  if (state !== undefined) states.push(state);
  return state;
};
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-998-sec-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const state of states.splice(0)) state.release();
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
    expect(shellWordOf("acme-1.2/x_y:z,2")).toBe("acme-1.2/x_y:z,2");
    expect(shellWordOf("=ls")).toBe("'=ls'");
    expect(shellWordOf("z@v+w=1%")).toBe("'z@v+w=1%'");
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
    expect(
      resumeCommandFor(
        "p3",
        PauseRespondent.Owner,
        "default",
        undefined,
        runWayOf(ctxOf("run", { profile: "prod", application: "a b.ts" })),
      ),
    ).toBe(
      "agboss run --pause p3 --decision '<json>' --profile prod --application 'a b.ts' --json",
    );
    expect(
      resumeCommandFor("p4", PauseRespondent.Owner, "default", undefined, {
        command: "pauses answer",
        place: [["profile", "prod"]],
      }),
    ).toBe("agboss pauses answer p4 --decision '<json>' --profile prod --json");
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
        assertServerTty(ctxOf("eval ui"), "eval ui", [["dir", "my dir'; x"]]);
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

  it("accepts a private state, with the refusal's advice on the unsafe one, and leaks no descriptor", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    const open = (): number => readdirSync("/dev/fd").length;
    const before = open();
    for (let round = 0; round < 3; round += 1) {
      expect(cliSqlitePathOf(ctxOf("run", {}, root))).toBe(db);
    }
    const fresh = projectOf();
    const created = cliStateOf(ctxOf("run", {}, fresh.root));
    for (let round = 0; round < 3; round += 1) created?.prepare();
    created?.verify();
    created?.release();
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
      hint: "make the project folder yours and not world-writable (chmod o-w), and .agboss/ and cli.sqlite yours alone (chmod go-w, chown to the current user), or pass --ephemeral",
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
      chmodSync(file, 0o660);
      expect(
        refusalOf(() => {
          assertOwnedPrivate("run", "x", fd, uid);
        }).code,
      ).toBe("run.state-unsafe");
      expect(() => {
        assertOwnedPrivate("run", "x", fd, uid, true);
      }).not.toThrow();
      chmodSync(file, 0o600);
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
    expect(cliStateRootOf(work, join(home, "other"))).toBe(work);
  });

  it("stops the root walk at the first folder the user does not own, at $HOME and outside it", () => {
    const above = tempDir();
    writeFileSync(join(above, "package.json"), JSON.stringify({ agboss: {} }));
    const work = join(above, "work", "deep");
    mkdirSync(work, { recursive: true });
    const uid = userInfo().uid;
    // outside $HOME the walk stays at cwd, however high the project is
    expect(cliStateRootOf(work, join(above, "elsewhere"), uid)).toBe(work);
    // inside $HOME it climbs to the project...
    expect(cliStateRootOf(work, above, uid)).toBe(above);
    // ...unless a folder on the way is not the user's
    expect(cliStateRootOf(work, above, uid + 1)).toBe(work);
    expect(cliStateRootOf(work, above, -1)).toBe(above);
  });

  it("refuses a project folder or .agboss that others can write, and makes .agboss 0700 itself", () => {
    const { root, state } = projectOf();
    chmodSync(root, 0o777);
    expect(refusalOf(() => cliStateOf(ctxOf("run", {}, root)))).toEqual({
      code: "run.state-unsafe",
      message:
        ". is writable by others: refusing to open local CLI state \u2014 see agboss help run",
    });
    chmodSync(root, 0o775);
    expect(cliStateOf(ctxOf("run", {}, root))?.path).toBe(join(state, "cli.sqlite"));
    chmodSync(root, 0o700);
    const made = cliStateOf(ctxOf("run", {}, root));
    expect(made?.path).toBe(join(state, "cli.sqlite"));
    expect(lstatSync(state).mode & 0o777).toBe(0o700);
    expect(existsSync(join(state, "cli.sqlite"))).toBe(false);
  });

  it("creates cli.sqlite 0600 only when the store is used, and never over an existing one", () => {
    const { root, db } = projectOf();
    const state = cliStateOf(ctxOf("run", {}, root));
    expect(existsSync(db)).toBe(false);
    state?.prepare();
    expect(lstatSync(db).mode & 0o777).toBe(0o600);
    writeFileSync(db, "kept");
    state?.prepare();
    expect(readFileSync(db, "utf8")).toBe("kept");
    state?.verify();
  });

  it("fails closed when the database file is swapped between the check and the use", () => {
    const { root, db } = projectOf();
    const state = cliStateOf(ctxOf("run", {}, root));
    state?.prepare();
    state?.verify();
    rmSync(db);
    writeFileSync(db, "", { mode: 0o600 });
    expect(refusalOf(() => state?.verify())).toEqual({
      code: "run.state-link",
      message:
        ".agboss/cli.sqlite was replaced while it was in use: refusing to open local CLI state \u2014 see agboss help run",
    });
    rmSync(db);
    expect(refusalOf(() => state?.verify()).message).toContain("vanished while it was in use");
  });

  it("fails closed when an existing database or the .agboss folder is swapped", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    const checked = cliStateOf(ctxOf("run", {}, root));
    checked?.verify();
    rmSync(db);
    writeFileSync(db, "", { mode: 0o600 });
    expect(refusalOf(() => checked?.verify()).code).toBe("run.state-link");
    const again = cliStateOf(ctxOf("run", {}, root));
    renameSync(state, `${state}-moved`);
    mkdirSync(state, { mode: 0o700 });
    expect(refusalOf(() => again?.verify())).toEqual({
      code: "run.state-link",
      message:
        ".agboss was replaced while it was in use: refusing to open local CLI state \u2014 see agboss help run",
    });
  });

  it("checks the -wal and -shm files that appear later, and a swap of them", () => {
    const { root, db } = projectOf();
    const state = cliStateOf(ctxOf("run", {}, root));
    state?.prepare();
    const wal = `${db}-wal`;
    writeFileSync(wal, "", { mode: 0o600 });
    state?.verify();
    rmSync(wal);
    writeFileSync(wal, "", { mode: 0o600 });
    expect(refusalOf(() => state?.verify()).message).toContain(
      ".agboss/cli.sqlite-wal was replaced while it was in use",
    );
    rmSync(wal);
    state?.verify();
    const shm = `${db}-shm`;
    writeFileSync(shm, "", { mode: 0o600 });
    chmodSync(shm, 0o666);
    expect(refusalOf(() => state?.verify())).toEqual({
      code: "run.state-unsafe",
      message:
        ".agboss/cli.sqlite-shm is writable by its group or by others: refusing to open local CLI state \u2014 see agboss help run",
    });
    rmSync(shm);
    symlinkSync(join(root, "package.json"), shm);
    expect(refusalOf(() => state?.verify()).code).toBe("run.state-link");
  });

  it("fails closed when an entry is swapped between its open and its recheck", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    const swap = (path: string): void => {
      if (path !== db) return;
      rmSync(db);
      writeFileSync(db, "", { mode: 0o600 });
    };
    expect(refusalOf(() => cliStateOf(ctxOf("run", {}, root), swap))).toEqual({
      code: "run.state-link",
      message:
        ".agboss/cli.sqlite was replaced while it was checked: refusing to open local CLI state \u2014 see agboss help run",
    });
  });

  it("fails closed when an entry vanishes between its open and its recheck", () => {
    const { root, state, db } = projectOf();
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(db, "", { mode: 0o600 });
    const vanish = (path: string): void => {
      if (path === db) rmSync(db);
    };
    expect(refusalOf(() => cliStateOf(ctxOf("run", {}, root), vanish))).toEqual({
      code: "run.state-link",
      message:
        ".agboss/cli.sqlite was replaced while it was checked: refusing to open local CLI state \u2014 see agboss help run",
    });
  });

  it("fails closed when .agboss vanishes, and tells two objects of the same device apart by inode", () => {
    const { root, state } = projectOf();
    const checked = cliStateOf(ctxOf("run", {}, root));
    rmSync(state, { recursive: true });
    expect(refusalOf(() => checked?.verify()).message).toContain(
      ".agboss was replaced while it was in use",
    );
    expect(isSame({ dev: 1, ino: 2 }, { dev: 1, ino: 2 })).toBe(true);
    expect(isSame({ dev: 1, ino: 2 }, { dev: 2, ino: 2 })).toBe(false);
    expect(isSame({ dev: 1, ino: 2 }, { dev: 1, ino: 3 })).toBe(false);
  });

  it("catches .agboss replaced by another directory in a group-writable root between check and use", () => {
    const { root, state } = projectOf();
    chmodSync(root, 0o775);
    const checked = cliStateOf(ctxOf("run", {}, root));
    renameSync(state, `${state}-old`);
    mkdirSync(state, { mode: 0o700 });
    expect(refusalOf(() => checked?.verify())).toEqual({
      code: "run.state-link",
      message:
        ".agboss was replaced while it was in use: refusing to open local CLI state \u2014 see agboss help run",
    });
  });

  it("creates no local state while reading when cli.sqlite is missing, and opens it when present", () => {
    const { root, state, db } = projectOf();
    const release = openStoragesForReading();
    try {
      expect(cliStateOf(ctxOf("run", {}, root))).toBeUndefined();
      expect(existsSync(state)).toBe(false);
      mkdirSync(state, { mode: 0o700 });
      writeFileSync(db, "", { mode: 0o600 });
      expect(cliStateOf(ctxOf("run", {}, root))?.path).toBe(db);
    } finally {
      release();
    }
  });
});
