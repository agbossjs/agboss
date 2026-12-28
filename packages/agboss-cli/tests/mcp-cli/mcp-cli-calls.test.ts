/** #1625 AC6 — how the MCP server runs its calls: which run at once, what each sees of the environment, how each is ended. */
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import type { CliIo } from "../../src/cli/context.js";
import { CI_VARIABLES } from "../../src/eval/judge-gate-trust.js";
import { environmentOf, namedIn, projectFolderOf } from "../../src/mcp-cli/call-env.js";
import { CallQueue } from "../../src/mcp-cli/call-queue.js";
import { boundedForward, freshRunOf } from "../../src/mcp-cli/fresh-run.js";
import { toolEntriesOf, type ToolEntry } from "../../src/mcp-cli/tool-schemas.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";
import { written } from "./live-server.js";
import { request, talk } from "./talk.js";

afterAll(() => {
  removeRoots();
});

/** A body that runs until it is let go, and what has started so far. */
function bodies() {
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const body = (name: string) => (): Promise<string> => {
    started.push(name);
    return new Promise((resolve) => {
      ends.set(name, () => {
        resolve(name);
      });
    });
  };
  return { started, body, end: (name: string) => ends.get(name)?.() };
}
const never = new AbortController().signal;
const turns = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("the calls that run at once", () => {
  it("those that change nothing run together, up to the limit, in the order they came", async () => {
    const queue = new CallQueue(2);
    const { started, body, end } = bodies();

    const calls = ["a", "b", "c", "d"].map((name) => queue.run(false, never, body(name)));
    await turns();
    const atFirst = [...started];
    end("b");
    await turns();

    expect(atFirst).toEqual(["a", "b"]);
    expect(started).toEqual(["a", "b", "c"]);
    for (const name of ["a", "c"]) end(name);
    await turns();
    end("d");
    expect(await Promise.all(calls)).toEqual(["a", "b", "c", "d"]);
  });

  it("one that writes runs alone: after those before it, before those behind it", async () => {
    const queue = new CallQueue(4);
    const { started, body, end } = bodies();

    const calls = [
      queue.run(false, never, body("read")),
      queue.run(true, never, body("write")),
      queue.run(false, never, body("later")),
    ];
    await turns();
    const beside = [...started];
    end("read");
    await turns();
    const alone = [...started];
    end("write");
    await turns();
    end("later");
    await Promise.all(calls);

    expect(beside).toEqual(["read"]);
    expect(alone).toEqual(["read", "write"]);
    expect(started).toEqual(["read", "write", "later"]);
  });

  it("a closed one refuses the calls that wait and those to come; the running one goes on", async () => {
    const queue = new CallQueue(4);
    const { started, body, end } = bodies();
    const running = queue.run(true, never, body("write"));
    const waiting = expect(queue.run(false, never, body("read"))).rejects.toThrow("closed");
    await turns();

    queue.close(new Error("closed"));
    await waiting;
    await expect(queue.run(false, never, body("late"))).rejects.toThrow("closed");
    end("write");

    expect(await running).toBe("write");
    expect(started).toEqual(["write"]);
  });

  it("one cancelled while it waits never runs, and those behind it do not wait for it; a failed one frees its place", async () => {
    const queue = new CallQueue(4);
    const { started, body, end } = bodies();
    const cancel = new AbortController();
    const running = queue.run(false, never, body("read"));
    const waiting = queue.run(true, cancel.signal, body("write"));
    const behind = queue.run(false, never, () => Promise.reject(new Error("broke")));
    const refused = expect(waiting).rejects.toThrow("stopped");
    const broken = expect(behind).rejects.toThrow("broke");

    cancel.abort(new Error("stopped"));
    await Promise.all([refused, broken]);
    end("read");
    await running;

    expect(started).toEqual(["read"]);
    await expect(queue.run(true, cancel.signal, body("late"))).rejects.toThrow("stopped");
    await expect(queue.run(true, never, () => Promise.resolve("next"))).resolves.toBe("next");
  });
});

const entryOf = (name: string): ToolEntry => {
  const found = toolEntriesOf(COMMANDS).find((one) => one.tool.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

describe("the variables a call gets", () => {
  it("the gate's own channels are the gate's: the project's code never sees their secrets", () => {
    const given = {
      AGBOSS_NOTIFY_SLACK_WEBHOOK: "s",
      AGBOSS_NOTIFY_TELEGRAM_TOKEN: "t",
      AGBOSS_NOTIFY_TELEGRAM_CHAT: "c",
    };
    const root = freshRoot("call-env-notify");

    expect(environmentOf(given, entryOf("agboss_gate_run"), root).env).toEqual(given);
    expect(environmentOf(given, entryOf("agboss_test"), root).env).toEqual({});
  });

  const server = {
    PATH: "/bin",
    HOME: "/h",
    AGBOSS_VCR_MODE: "replay",
    GITHUB_EVENT_NAME: "push",
    GITHUB_TOKEN: "t",
    AWS_SECRET_ACCESS_KEY: "s",
    HTTPS_PROXY: "p",
    NODE_OPTIONS: "--inspect",
    IN_CODE: "1",
    IN_CODE_TOO: "2",
    IN_CONFIG: "3",
    IN_ENV_FILE: "4",
    IN_A_PACKAGE: "5",
    NOWHERE: "6",
  };

  it("what the system needs, the CLI's own, and what a file of the project names as a whole word", () => {
    const root = freshRoot("call-env");
    writeFiles(root, {
      "src/a.ts": 'const a = env("IN_CODE");\n',
      "gates.yaml": "x: ${IN_CONFIG}\n",
      ".env.example": "IN_ENV_FILE=\n",
      "node_modules/x/index.js": "process.env.IN_A_PACKAGE;\n",
      "notes.md": "NOWHERE\n",
    });

    const offline = environmentOf(server, entryOf("agboss_check"), root);
    const online = environmentOf(server, entryOf("agboss_eval_run"), root);

    expect(Object.keys(offline.env)).toEqual([
      "PATH",
      "HOME",
      "AGBOSS_VCR_MODE",
      "GITHUB_EVENT_NAME",
      "IN_CODE",
      "IN_CONFIG",
      "IN_ENV_FILE",
    ]);
    expect(offline.withheld).toEqual([
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "HTTPS_PROXY",
      "NODE_OPTIONS",
      "IN_CODE_TOO",
      "IN_A_PACKAGE",
      "NOWHERE",
    ]);
    // a command that calls out keeps the ways out and the identity an SDK reads by itself
    expect(online.env).toMatchObject({ AWS_SECRET_ACCESS_KEY: "s", HTTPS_PROXY: "p" });
    expect(online.withheld).toContain("NOWHERE");
  });

  it("the project is the nearest folder with a package.json, never above the server's own", () => {
    const above = freshRoot("call-env-folder");
    writeFiles(above, {
      "package.json": "{}",
      "app/src/deep/a.ts": "",
      "app/packages/one/package.json": "{}",
      "app/packages/one/src/a.ts": "",
    });
    const root = join(above, "app");

    expect(projectFolderOf(join(root, "src/deep"), root)).toBe(root);
    expect(projectFolderOf(join(root, "packages/one/src"), root)).toBe(join(root, "packages/one"));
    expect(projectFolderOf(root, root)).toBe(root);
    expect(projectFolderOf("/", root)).toBe("/");
    expect(namedIn("A B_C", ["A", "B", "B_C"])).toEqual(["A", "B_C"]);
    expect(namedIn("anything", [])).toEqual([]);
  });

  it("which CI run this is reaches every command, a token of it none; npm's registry the ones that call out", () => {
    const root = freshRoot("call-env-ci");
    const run = { ...Object.fromEntries(CI_VARIABLES.map((name) => [name, "true"])) };
    const given = { ...run, CI_JOB_TOKEN: "t", npm_config_registry: "https://npm.internal" };

    const offline = environmentOf(given, entryOf("agboss_check"), root);
    const gate = environmentOf(given, entryOf("agboss_gate_run"), root);

    expect(offline.env).toEqual(run);
    expect(gate.env).toEqual({ ...run, npm_config_registry: "https://npm.internal" });
  });

  it("a folder or a file nobody may read, or one that is gone, names nothing and stops no call", () => {
    const root = freshRoot("call-env-unreadable");
    writeFiles(root, { "data/a.json": "HIDDEN", "secret.json": "HIDDEN", "z.ts": "SEEN" });
    chmodSync(join(root, "data"), 0);
    chmodSync(join(root, "secret.json"), 0);
    try {
      const { env, withheld } = environmentOf(
        { SEEN: "1", HIDDEN: "2" },
        entryOf("agboss_check"),
        root,
      );

      expect(env).toEqual({ SEEN: "1" });
      expect(withheld).toEqual(["HIDDEN"]);
      expect(
        environmentOf({ SEEN: "1" }, entryOf("agboss_check"), join(root, "no-such")).env,
      ).toEqual({});
    } finally {
      chmodSync(join(root, "data"), 0o755);
    }
  });

  it("the variables held back are named once on the server's stderr, never their values", async () => {
    const root = freshRoot("call-env-told");
    writeFiles(root, { "package.json": "{}" });
    const answer = (_argv: readonly string[], io: CliIo): Promise<number> => {
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };

    const { stderr } = await talk(
      [1, 2].map((id) => request(id, "tools/call", { name: "agboss_check", arguments: {} })),
      { cwd: root, runFresh: answer },
      [],
      { SHOP_DB: "postgres://secret", OTHER: "x" },
    );

    expect(stderr.match(/held back from the calls/gu)).toHaveLength(1);
    expect(stderr).toContain("SHOP_DB, OTHER");
    expect(stderr).not.toContain("secret");
  });

  it("a failure that names a withheld variable says it was withheld, and how to have it passed on", async () => {
    const root = freshRoot("call-env-warning");
    writeFiles(root, { "package.json": "{}" });
    const run = (_argv: readonly string[], io: CliIo): Promise<number> => {
      const message = `${Object.keys(io.env).includes("SHOP_DB") ? "" : "SHOP_DB"} is not set`;
      io.stdout.write(
        JSON.stringify({
          schema: 1,
          ok: false,
          command: "check",
          warnings: [],
          error: { message },
        }),
      );
      return Promise.resolve(1);
    };

    const { replies } = await talk(
      [request(1, "tools/call", { name: "agboss_check", arguments: {} })],
      { cwd: root, runFresh: run },
      [],
      { SHOP_DB: "db", OTHER: "x" },
    );

    expect(replies[0]?.result?.structuredContent).toMatchObject({
      warnings: [
        "SHOP_DB is set for the server and was not passed on: no file of the project names it. Name it in .env.example",
      ],
    });
  });
});

describe("one call in a process of its own", () => {
  // Guard against rethrowStop mutating its guard and sending SIGTERM (pid, undefined) to this worker.
  beforeEach(() => {
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === process.pid) throw new Error(`unexpected self-kill (${String(signal)})`);
      return realKill(pid, signal);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const limits = {
    readOnly: false,
    isRemote: false,
    timeoutMs: 20_000,
    maxOutput: 1000,
    graceMs: 2000,
    drainMs: 1000,
  };
  /** Runs `code` as the call's process: `file` is where the envelope goes. */
  const runOf = async (code: string, over: Partial<typeof limits> = {}, signal = never) => {
    const root = freshRoot("fresh-run");
    writeFiles(root, {
      "call.mjs": `const file = process.argv[2];\nconst { argv } = await new Promise((done) => process.once("message", done));\n${code}`,
    });
    let stdout = "";
    let stderr = "";
    const io: CliIo = {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      env: { PATH: process.env.PATH, ONLY: "this" },
      cwd: root,
    };
    const ended = freshRunOf({ ...limits, ...over }, [join(root, "call.mjs")])(
      ["check", "$(touch made); a b"],
      io,
      signal,
    );
    await ended;
    return { root, stdout, stderr };
  };
  const WRITE = 'import { writeFileSync } from "node:fs";\n';

  it("gets the command line as it is, no shell between, and its own environment; the envelope comes back", async () => {
    const { root, stdout, stderr } = await runOf(
      `${WRITE}console.log("printed"); writeFileSync(file, JSON.stringify([argv, process.argv.length, process.env.ONLY, process.env.HOME ?? null]));`,
    );

    expect(JSON.parse(stdout)).toEqual([["check", "$(touch made); a b"], 3, "this", null]);
    expect(stderr).toBe("printed\n");
    expect(existsSync(join(root, "made"))).toBe(false);
  });

  it("a process that dies, one that writes too much and one that never ends each say so", async () => {
    await expect(runOf("process.exit(3);")).rejects.toMatchObject({
      code: "mcp-cli.no-envelope",
      message: expect.stringContaining("exited 3") as string,
    });
    await expect(runOf(`${WRITE}writeFileSync(file, "x".repeat(1001));`)).rejects.toMatchObject({
      code: "mcp-cli.output-too-large",
    });
    await expect(runOf("setInterval(() => {}, 1000);", { timeoutMs: 500 })).rejects.toMatchObject({
      code: "mcp-cli.timeout",
    });
  });

  it("one cancelled is told to stop first and killed when it does not", async () => {
    const cancel = new AbortController();
    const root = freshRoot("fresh-stop");
    const said = join(root, "said");

    const ended = runOf(
      `${WRITE}process.on("SIGTERM", () => writeFileSync(${JSON.stringify(said)}, "told"));
setInterval(() => {}, 1000);
writeFileSync(${JSON.stringify(join(root, "ready"))}, "ready");`,
      {},
      cancel.signal,
    );
    const stopped = expect(ended).rejects.toThrow("cancelled");
    await written(root, "ready");
    cancel.abort(new Error("cancelled"));
    await stopped;

    expect(readFileSync(said, "utf8")).toBe("told");
    await expect(runOf("", {}, cancel.signal)).rejects.toThrow("cancelled");
  });

  it("what it prints is passed on up to the limit, and the cut is said once", () => {
    const seen: string[] = [];
    const forward = boundedForward(5, (text) => seen.push(text));

    for (const text of ["abc", "de", "f", "g"]) forward(text);

    const note = "\n[agboss mcp-cli: the rest of this call's output is dropped]\n";
    expect(seen).toEqual(["abc", "de", note]);
    const cut: string[] = [];
    const other = boundedForward(5, (text) => cut.push(text));
    for (const text of ["abcdefg", "h"]) other(text);
    expect(cut).toEqual(["abcde", note]);
  });
});

describe("where a tool runs", () => {
  it("only the tools that read nothing of the project run in the server's process", () => {
    const own = toolEntriesOf(COMMANDS).filter((one) => one.inServer);

    expect(own.map((one) => one.tool.name).sort()).toEqual(["agboss_explain", "agboss_help"]);
  });

  it("each kind goes its own way, and a quick answer does not wait for a slow call", async () => {
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const ran: string[] = [];
    const answer = (io: CliIo) =>
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));

    const { replies } = await talk(
      [
        request(1, "tools/call", { name: "agboss_describe", arguments: {} }),
        request(2, "tools/call", { name: "agboss_explain", arguments: {} }),
      ],
      {
        run: (argv, io) => {
          ran.push(`server: ${argv[0] ?? ""}`);
          answer(io);
          setImmediate(letGo);
          return Promise.resolve(0);
        },
        runFresh: async (argv, io) => {
          await held;
          ran.push(`fresh: ${argv[0] ?? ""}`);
          answer(io);
          return 0;
        },
      },
    );

    expect(ran).toEqual(["server: explain", "fresh: describe"]);
    expect(replies.map((one) => one.id)).toEqual([2, 1]);
  });
});
