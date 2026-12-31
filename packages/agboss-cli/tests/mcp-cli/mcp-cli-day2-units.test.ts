/**
 * In-process unit tests closing survivor gaps in `src/mcp-cli/` (#1625, #1626, shard `cli-day2`).
 */
const readFileSyncSpy = vi.fn<(...args: unknown[]) => unknown>();
const statSyncState: { failOn?: string } = {};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      readFileSyncSpy(...args);
      return actual.readFileSync(...args);
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      if (statSyncState.failOn !== undefined && args[0] === statSyncState.failOn) {
        const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return actual.statSync(...args);
    },
  };
});

import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT, type CommandSpec, type LeafCommandSpec } from "../../src/cli/command-spec.js";
import type { CliIo } from "../../src/cli/context.js";
import { environmentOf, namedIn } from "../../src/mcp-cli/call-env.js";
import { CallQueue } from "../../src/mcp-cli/call-queue.js";
import { isPlaced, REMOTE_MISSING } from "../../src/mcp-cli/call-remote.js";
import { envelopeOfCall, type McpServerOptions, type Serving } from "../../src/mcp-cli/call.js";
import { escapes, namesPath, realRoot } from "../../src/mcp-cli/confine.js";
import { CallFailure } from "../../src/mcp-cli/fresh-run.js";
import { isPaid, refusedOptionsOf } from "../../src/mcp-cli/refused-options.js";
import { mcpHandlerOf, serveMcp } from "../../src/mcp-cli/server.js";
import { serveJsonRpc } from "../../src/mcp-cli/stdio-jsonrpc.js";
import { toolEntriesOf, type ToolEntry } from "../../src/mcp-cli/tool-schemas.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

beforeEach(() => {
  readFileSyncSpy.mockClear();
});

const never = new AbortController().signal;

const leaf = (over: Partial<LeafCommandSpec> = {}): LeafCommandSpec => ({
  category: "Language & Verification",
  summary: "does a thing",
  description: "does it well",
  usage: "agboss thing",
  options: [],
  examples: [{ command: "agboss thing --json" }],
  layer: "language",
  cost: "free",
  network: "offline",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: [EXIT.ok],
  ...over,
});

const entryFor = (name: string, spec: LeafCommandSpec, readOnly = false): ToolEntry => {
  const found = toolEntriesOf({ [name]: spec }, { readOnly })[0];
  if (found === undefined) throw new Error(`missing tool entry for ${name}`);
  return found;
};

const makeIo = (cwd: string, env: NodeJS.ProcessEnv = {}, remote?: CliIo["remote"]): CliIo => ({
  stdout: { write: () => undefined },
  stderr: { write: () => undefined },
  env,
  cwd,
  ...(remote === undefined ? {} : { remote }),
});

describe("call-env: system, CI, outbound, file filtering, size boundary, and escaping", () => {
  it("passes every SYSTEM and CI_RUN variable, XDG_ prefix only, and rejects suffix XDG_", () => {
    const root = freshRoot("call-env-all-sys");
    const env: NodeJS.ProcessEnv = {
      USER: "u",
      LOGNAME: "l",
      TMPDIR: "/t",
      TEMP: "/t",
      TMP: "/t",
      USERPROFILE: "/u",
      APPDATA: "/a",
      LOCALAPPDATA: "/la",
      SYSTEMDRIVE: "C:",
      COMSPEC: "cmd",
      NODE_ENV: "test",
      CI_PIPELINE_SOURCE: "push",
      CI_MERGE_REQUEST_IID: "7",
      CI_COMMIT_REF_PROTECTED: "true",
      XDG_CONFIG_HOME: "/xdg",
      MY_XDG_: "nope",
    };
    const { env: kept, withheld } = environmentOf(env, { spec: leaf() }, root);
    expect(withheld).toEqual(["MY_XDG_"]);
    expect(Object.keys(kept).sort()).toEqual(
      Object.keys(env)
        .filter((k) => k !== "MY_XDG_")
        .sort(),
    );
  });

  it("matches OUTBOUND names strictly with anchors and HTTP/HTTPS proxy variants", () => {
    const root = freshRoot("call-env-outbound");
    const online = { spec: leaf({ network: "optional" }) };
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: "http://p",
      HTTPS_PROXY: "https://p",
      X_HTTP_PROXY: "no",
      HTTP_PROXY_X: "no",
      AWS_REGION: "us-east-1",
    };
    const { env: kept, withheld } = environmentOf(env, online, root);
    expect(Object.keys(kept).sort()).toEqual(["AWS_REGION", "HTTPS_PROXY", "HTTP_PROXY"]);
    expect([...withheld].sort()).toEqual(["HTTP_PROXY_X", "X_HTTP_PROXY"]);
  });

  it("handles undefined environmentVariables without injecting sentinel names", () => {
    const root = freshRoot("call-env-undef-spec");
    const { withheld } = environmentOf(
      { "Stryker was here": "secret" },
      { spec: leaf({ environmentVariables: undefined }) },
      root,
    );
    expect(withheld).toEqual(["Stryker was here"]);
  });

  it("skips dist, coverage, dotfiles/hidden dirs, non-matching extensions, unreadable files, and files over 1 MiB", () => {
    const root = freshRoot("call-env-scan");
    const exactLimit = 1024 * 1024;
    const filler = (size: number, token: string) =>
      `${token} ${"a".repeat(Math.max(0, size - token.length - 1))}`;
    writeFiles(root, {
      "dist/a.ts": "IN_DIST",
      "coverage/a.ts": "IN_COV",
      ".hidden/a.ts": "IN_DOT",
      "foo.env": "IN_FOO_ENV",
      "a.ts.bak": "IN_BAK",
      "a.cx": "IN_CX",
      "a.mjs": "IN_MJS",
      "a.yml": "IN_YML",
      "a.tsx": "IN_TSX",
      "exact.txt.ts": filler(exactLimit, "AT_LIMIT"),
      "over.txt.ts": filler(exactLimit + 1, "OVER_LIMIT"),
    });
    symlinkSync(join(root, "does-not-exist"), join(root, "broken.ts"));
    const unreadable = join(root, "unreadable.ts");
    writeFileSync(unreadable, "IN_UNREADABLE");
    chmodSync(unreadable, 0);
    const statFails = join(root, "stat-fails.ts");
    writeFileSync(statFails, "IN_STAT_FAILS");
    statSyncState.failOn = statFails;

    try {
      const env: NodeJS.ProcessEnv = {
        IN_DIST: "1",
        IN_COV: "1",
        IN_DOT: "1",
        IN_FOO_ENV: "1",
        IN_BAK: "1",
        IN_CX: "1",
        IN_MJS: "1",
        IN_YML: "1",
        IN_TSX: "1",
        AT_LIMIT: "1",
        OVER_LIMIT: "1",
        IN_UNREADABLE: "1",
        IN_STAT_FAILS: "1",
        Stryker: "1",
      };
      const { env: kept, withheld } = environmentOf(env, { spec: leaf() }, root);
      expect(readFileSyncSpy).not.toHaveBeenCalledWith(join(root, "broken.ts"), "utf8");
      expect(readFileSyncSpy).not.toHaveBeenCalledWith(statFails, "utf8");
      expect(Object.keys(kept).sort()).toEqual(["AT_LIMIT", "IN_MJS", "IN_TSX", "IN_YML"]);
      expect([...withheld].sort()).toEqual([
        "IN_BAK",
        "IN_COV",
        "IN_CX",
        "IN_DIST",
        "IN_DOT",
        "IN_FOO_ENV",
        "IN_STAT_FAILS",
        "IN_UNREADABLE",
        "OVER_LIMIT",
        "Stryker",
      ]);
      // dir ending with dot must still be entered (only leading dot is hidden)
      mkdirSync(join(root, "dir."), { recursive: true });
      writeFileSync(join(root, "dir./ok.ts"), "IN_TRAILING_DOT");
      expect(
        Object.keys(environmentOf({ IN_TRAILING_DOT: "1" }, { spec: leaf() }, root).env),
      ).toEqual(["IN_TRAILING_DOT"]);
    } finally {
      statSyncState.failOn = undefined;
      chmodSync(unreadable, 0o644);
    }
  });

  it("escapes regex metacharacters in variable names", () => {
    expect(namedIn("a.b", ["a.b"])).toEqual(["a.b"]);
    expect(namedIn("axb", ["a.b"])).toEqual([]);
  });
});

describe("call-queue: abort listener registration and cleanup", () => {
  it("registers abort listener with once: true and removes it on run and close", async () => {
    const queue = new CallQueue(1);
    let firstStarted = false;
    let releaseFirst = (): void => undefined;
    const first = queue.run(
      true,
      never,
      () =>
        new Promise<string>((resolve) => {
          firstStarted = true;
          releaseFirst = () => {
            resolve("first");
          };
        }),
    );
    await vi.waitFor(() => {
      expect(firstStarted).toBe(true);
    });

    const runController = new AbortController();
    const runAdd = vi.spyOn(runController.signal, "addEventListener");
    const runRemove = vi.spyOn(runController.signal, "removeEventListener");
    let releaseSecond = (): void => undefined;
    const second = queue.run(
      false,
      runController.signal,
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = () => {
            resolve("second");
          };
        }),
    );
    expect(runAdd).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });

    const closeController = new AbortController();
    const closeRemove = vi.spyOn(closeController.signal, "removeEventListener");
    const third = queue.run(true, closeController.signal, () => Promise.resolve("third"));

    releaseFirst();
    await vi.waitFor(() => {
      expect(runRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    });
    queue.close(new Error("closed"));
    await expect(third).rejects.toThrow("closed");
    expect(closeRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    releaseSecond();
    expect(await first).toBe("first");
    expect(await second).toBe("second");
  });
});

describe("stdio server: what is kept while the input is open", () => {
  it("lets an answered request go instead of keeping it until the input ends", async () => {
    // the server's set of answers under way: the first one a promise is put into once it reads a line
    const holders: Set<unknown>[] = [];
    const add = Reflect.get(Set.prototype, "add") as (
      this: Set<unknown>,
      value: unknown,
    ) => Set<unknown>;
    const added = vi.spyOn(Set.prototype, "add").mockImplementation(function (
      this: Set<unknown>,
      value: unknown,
    ) {
      if (value instanceof Promise) holders.push(this);
      return add.call(this, value);
    });
    try {
      const input = new PassThrough();
      const served = serveJsonRpc({ input, write: () => undefined, handle: async () => ({}) });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      const answers = await vi.waitFor(() => {
        const [holder] = holders;
        if (holder === undefined) throw new Error("the line is not read yet");
        return holder;
      });
      await vi.waitFor(() => {
        expect(answers.size).toBe(0);
      });
      input.end();
      await served;
    } finally {
      added.mockRestore();
    }
  });
});

describe("call-remote: REMOTE_MISSING and isPlaced", () => {
  it("exposes REMOTE_MISSING with code and message", () => {
    expect(REMOTE_MISSING).toEqual({
      code: "mcp-cli.remote-missing",
      message:
        "the server was started with --remote and the call's process was not told where: nothing was run",
    });
  });

  it("validates every remote/local placement combination", () => {
    const valid = { base: "http://127.0.0.1:9", token: "tok", flags: [] as const };
    expect(isPlaced({ isRemote: true, remote: valid })).toBe(true);
    expect(isPlaced({ isRemote: true, remote: null })).toBe(false);
    expect(isPlaced({ isRemote: true, remote: undefined })).toBe(false);
    expect(isPlaced({ isRemote: true, remote: { ...valid, base: "" } })).toBe(false);
    expect(isPlaced({ isRemote: true, remote: { ...valid, token: "" } })).toBe(false);
    expect(isPlaced({ isRemote: true })).toBe(false);
    expect(isPlaced({ isRemote: false, remote: null })).toBe(true);
    expect(isPlaced({ isRemote: false, remote: valid })).toBe(false);
    expect(isPlaced({ isRemote: false, remote: undefined })).toBe(false);
    expect(isPlaced({ isRemote: undefined, remote: null })).toBe(false);
  });
});

describe("call: queue exclusivity, remote forwarding, withheld handling, and error rethrow", () => {
  const makeServing = (options: Partial<McpServerOptions>): Serving => {
    const base: McpServerOptions = {
      commands: {},
      io: makeIo(freshRoot("call-serving")),
      readOnly: false,
      cwd: freshRoot("call-cwd"),
      version: "1.0.0",
      run: () => Promise.resolve(0),
      runFresh: () => Promise.resolve(0),
      secretVariables: [],
      inputGraceMs: 500,
      ...options,
    };
    return {
      options: base,
      trusted: { ...base.io.env },
      queues: { server: new CallQueue(2), fresh: new CallQueue(2) },
      told: new Set<string>(),
    };
  };

  it("serializes in-server calls and runs read-only fresh calls concurrently while serializing mutating ones", async () => {
    const events: string[] = [];
    let releaseExplain = (): void => undefined;
    const explainEntry = entryFor("explain", leaf());
    const serverServing = makeServing({
      run: async (_argv, io) => {
        events.push("server-start");
        if (events.length === 1)
          await new Promise<void>((resolve) => {
            releaseExplain = resolve;
          });
        events.push("server-end");
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "explain", warnings: [] }));
        return 0;
      },
    });
    const p1 = envelopeOfCall(serverServing, explainEntry, {}, serverServing.options.cwd, never);
    const p2 = envelopeOfCall(serverServing, explainEntry, {}, serverServing.options.cwd, never);
    await vi.waitFor(() => {
      expect(events).toEqual(["server-start"]);
    });
    releaseExplain();
    await Promise.all([p1, p2]);
    expect(events).toEqual(["server-start", "server-end", "server-start", "server-end"]);

    const freshEvents: string[] = [];
    let releaseRead = (): void => undefined;
    const readEntry = entryFor("check", leaf({ mutates: "read-only" }));
    const writeEntry = entryFor("rename", leaf({ mutates: "writes-repo" }));
    const freshServing = makeServing({
      runFresh: async (argv: readonly string[], io: CliIo) => {
        freshEvents.push(`start:${argv[0] ?? ""}`);
        if (argv[0] === "check" && freshEvents.length === 1)
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        freshEvents.push(`end:${argv[0] ?? ""}`);
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
        return 0;
      },
    });
    const r1 = envelopeOfCall(freshServing, readEntry, {}, freshServing.options.cwd, never);
    const r2 = envelopeOfCall(freshServing, readEntry, {}, freshServing.options.cwd, never);
    await vi.waitFor(() => {
      expect(freshEvents).toContain("start:check");
    });
    await vi.waitFor(() => {
      expect(freshEvents).toContain("end:check");
    });
    releaseRead();
    await Promise.all([r1, r2]);

    freshEvents.length = 0;
    let releaseWrite = (): void => undefined;
    const writeServing = makeServing({
      runFresh: async (argv, io) => {
        freshEvents.push(`start:${argv[0] ?? ""}`);
        if (freshEvents.length === 1)
          await new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
        freshEvents.push(`end:${argv[0] ?? ""}`);
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
        return 0;
      },
    });
    const w1 = envelopeOfCall(writeServing, writeEntry, {}, writeServing.options.cwd, never);
    const w2 = envelopeOfCall(writeServing, readEntry, {}, writeServing.options.cwd, never);
    await vi.waitFor(() => {
      expect(freshEvents).toEqual(["start:rename"]);
    });
    releaseWrite();
    await Promise.all([w1, w2]);
    expect(freshEvents).toEqual(["start:rename", "end:rename", "start:check", "end:check"]);
  });

  it("forwards io.remote, leaves warnings empty when error is absent, and distinguishes CallFailure from other errors", async () => {
    const cwd = freshRoot("call-remote-fwd");
    const remote = { base: "http://127.0.0.1:9", token: "tok", flags: [] as const };
    let seenRemote: CliIo["remote"];
    const serving = makeServing({
      cwd,
      io: makeIo(cwd, { Stryker: "secret" }, remote),
      runFresh: (_argv, io) => {
        seenRemote = io.remote;
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "check", warnings: [] }));
        return Promise.resolve(0);
      },
    });
    const ok = await envelopeOfCall(serving, entryFor("check", leaf()), {}, cwd, never);
    expect(seenRemote).toEqual(remote);
    expect(ok.warnings).toEqual([]);

    const callFail = makeServing({
      cwd,
      runFresh: () => Promise.reject(new CallFailure("mcp-cli.timeout", "timed out")),
    });
    expect(await envelopeOfCall(callFail, entryFor("check", leaf()), {}, cwd, never)).toMatchObject(
      { ok: false, error: { code: "mcp-cli.timeout", message: "timed out" } },
    );

    const boom = new Error("unexpected boom");
    const otherFail = makeServing({
      cwd,
      runFresh: () => Promise.reject(boom),
    });
    await expect(envelopeOfCall(otherFail, entryFor("check", leaf()), {}, cwd, never)).rejects.toBe(
      boom,
    );
  });
});

describe("confine: NO_PATH placeholders and =json|@file option parsing", () => {
  it.each([
    "<name>",
    "<name,…>",
    "<old=new>",
    "<list>",
    "<base,cand1[,cand2…]>",
    "<A>",
    "<B>",
    "<suite>",
    "<id>",
    "<id|json>",
    "<id,…>",
    "<ids>",
    "<ownerId>",
    "<orgId>",
    "<pauseId>",
    "<executionId>",
    "<experimentId>",
    "<buildId>",
    "<current|id|all>",
    "<uid>",
    "<actor>",
    "<assignee>",
    "<selector>",
    "<cursor>",
    "<c>",
    "<json>",
    "<text>",
    "<label>",
    "<tag>",
    "<class>",
    "<cmd>",
    "<url>",
    "<Header-Name>",
    "<ref>",
    "[<base-ref>]",
    "N",
    "<N>",
    "<n>",
    "<k>",
    "<seq>",
    "<usd>",
    "<rate>",
    "<mb>",
    "<0..1>",
    "<-1..1>",
    "<ms>",
    "<seconds>",
    "<duration>",
    "<date>",
    "<ISO>",
    "<ISO date>",
    "<ISO|duration>",
  ])("does not treat %s as a path", (placeholder) => {
    expect(namesPath({ name: "opt", type: "string", value: placeholder, help: "" })).toBe(false);
  });

  it("checks =@ path only when it is the first equals sign, and ignores inline JSON or extra equals", () => {
    const root = realRoot(freshRoot("confine-pathin"));
    const entry = entryFor(
      "run",
      leaf({
        options: [
          { name: "mock-tool", type: "string", value: "<name=json|@file>", help: "" },
          { name: "plain", type: "string", value: undefined, help: "" },
        ],
      }),
    );
    const outside = realRoot(freshRoot("confine-pathin-outside"));
    expect(escapes(root, root, entry, { "mock-tool": "@/etc/passwd" })).toEqual([]);
    expect(escapes(root, outside, entry, { "mock-tool": "a=1" })).toEqual([]);
    expect(escapes(root, root, entry, { "mock-tool": "a=b=@/etc/passwd" })).toEqual([]);
    expect(escapes(root, root, entry, { "mock-tool": "a=1" })).toEqual([]);
    expect(escapes(root, root, entry, { "mock-tool": "a=@/etc/passwd" })).toEqual([
      "mock-tool: a=@/etc/passwd is outside the server's folder",
    ]);
    expect(escapes(root, root, entry, { plain: "/etc/passwd" })).toEqual([
      "plain: /etc/passwd is outside the server's folder",
    ]);
  });
});

describe("refused-options: isPaid and refusedOptionsOf without paid option", () => {
  it("omits paid option when tool is not in PAID_BY_OPTION", () => {
    const spec = leaf({ cost: "llm" });
    expect(isPaid("agboss_other", spec)).toBe(true);
    expect([...refusedOptionsOf("agboss_other", spec, false)]).toEqual([]);
  });
});

describe("tool-schemas: inServer matches spaced command words", () => {
  it("does not treat multi-word command whose joined text equals 'explain' as inServer", () => {
    const commands: Readonly<Record<string, CommandSpec>> = {
      ex: {
        category: "Language & Verification",
        summary: "g",
        description: "g",
        usage: "agboss ex",
        options: [],
        subcommands: { plain: leaf() },
      },
    };
    expect(toolEntriesOf(commands)[0]?.inServer).toBe(false);
  });
});

describe("stdio-jsonrpc and server: input-end grace period and cancellation", () => {
  it("stops an in-flight request after atEnd.graceMs with atEnd.reason", async () => {
    const stream = new PassThrough();
    let seenReason: unknown;
    const reason = new Error("stopped after grace");
    const done = serveJsonRpc({
      input: stream,
      write: () => undefined,
      handle: (method, _params, signal) => {
        if (method === "notifications/other") return Promise.resolve("ignored");
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            seenReason = signal.reason;
            resolve("stopped");
          });
        });
      },
      atEnd: { graceMs: 15, reason, begin: () => undefined },
    });
    stream.write('{"jsonrpc":"2.0","method":"slow","id":1}\n');
    stream.write('{"jsonrpc":"2.0","method":"notifications/other","params":{"requestId":1}}\n');
    stream.end();
    await done;
    expect(seenReason).toBe(reason);
  });

  it("cancels with Cancelled name/message and closes queued calls when input ends", async () => {
    const cwd = freshRoot("server-end");
    const out: string[] = [];
    const input = new PassThrough();
    const seenReasons: Error[] = [];
    const options: McpServerOptions = {
      commands: { write: leaf({ mutates: "writes-repo" }) },
      io: {
        stdout: { write: (text: string) => out.push(text) },
        stderr: { write: () => undefined },
        env: {},
        cwd,
      },
      readOnly: false,
      cwd,
      version: "1.0.0",
      run: () => Promise.resolve(0),
      runFresh: (_argv, io, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            if (signal.reason instanceof Error) seenReasons.push(signal.reason);
            io.stdout.write(
              JSON.stringify({ schema: 1, ok: false, command: "write", warnings: [] }),
            );
            resolve(1);
          });
        }),
      secretVariables: [],
      inputGraceMs: 20,
    };
    const serving = serveMcp(options, input);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agboss_write", arguments: {} },
      })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "agboss_write", arguments: {} },
      })}\n`,
    );
    input.end();
    await serving;

    expect(seenReasons[0]).toBeInstanceOf(CallFailure);
    expect((seenReasons[0] as CallFailure).code).toBe("mcp-cli.input-ended");
    expect(seenReasons[0]?.message).toBe(
      "the client closed the server's input and this call did not end within 20 ms (--input-grace): it was stopped",
    );
    const replies = out.map(
      (line) =>
        JSON.parse(line) as {
          id: number;
          result?: { structuredContent?: { error?: { code?: string; message?: string } } };
        },
    );
    const queued = replies.find((r) => r.id === 2);
    expect(queued?.result?.structuredContent?.error).toEqual({
      code: "mcp-cli.input-ended",
      exitCode: 1,
      message: "the client closed the server's input before this call began: it did not run",
    });
  });

  it("aborts with Cancelled name and message on notifications/cancelled", async () => {
    const stream = new PassThrough();
    let seenError: Error | undefined;
    const done = serveJsonRpc({
      input: stream,
      write: () => undefined,
      handle: (method, _params, signal) => {
        if (method === "notifications/cancelled") return Promise.resolve(undefined);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            if (signal.reason instanceof Error) seenError = signal.reason;
            resolve("cancelled");
          });
        });
      },
    });
    stream.write('{"jsonrpc":"2.0","method":"work","id":1}\n');
    stream.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n');
    stream.end();
    await done;
    expect(seenError?.name).toBe("Cancelled");
    expect(seenError?.message).toBe("the client cancelled the request");
  });

  it("uses default queues in mcpHandlerOf and serializes in-server calls", async () => {
    const cwd = freshRoot("server-default-queues");
    const events: string[] = [];
    let releaseFirst = (): void => undefined;
    const handler = mcpHandlerOf({
      commands: { explain: leaf(), check: leaf({ mutates: "read-only" }) },
      io: makeIo(cwd),
      readOnly: false,
      cwd,
      version: "1.0.0",
      run: async (_argv, io) => {
        events.push("server-start");
        if (events.length === 1)
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        events.push("server-end");
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "explain", warnings: [] }));
        return 0;
      },
      runFresh: (_argv, io) => {
        events.push("fresh");
        io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "check", warnings: [] }));
        return Promise.resolve(0);
      },
      secretVariables: [],
      inputGraceMs: 500,
    });
    const p1 = handler("tools/call", { name: "agboss_explain", arguments: {} }, never);
    const p2 = handler("tools/call", { name: "agboss_explain", arguments: {} }, never);
    await vi.waitFor(() => {
      expect(events).toEqual(["server-start"]);
    });
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([
      p1,
      p2,
      handler("tools/call", { name: "agboss_check", arguments: {} }, never),
    ]);
    expect(events).toContain("fresh");
    expect(events.filter((e) => e.startsWith("server-"))).toEqual([
      "server-start",
      "server-end",
      "server-start",
      "server-end",
    ]);
    expect(r1).toMatchObject({ isError: false });
    expect(r2).toMatchObject({ isError: false });
    expect(r3).toMatchObject({ isError: false });
  });

  it("releases completed request ids for reuse, drops settled answer promises, and clears the grace timer", async () => {
    const stream = new PassThrough();
    const out: string[] = [];
    let call = 0;
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const clearTimer = vi.spyOn(globalThis, "clearTimeout");
    const deleteSpy = vi.spyOn(Set.prototype, "delete");
    let handle: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = serveJsonRpc({
        input: stream,
        write: (line) => out.push(line),
        handle: () => Promise.resolve(`reply-${String((call += 1))}`),
        atEnd: { graceMs: 60_000, reason: new Error("late"), begin: () => undefined },
      });
      stream.write('{"jsonrpc":"2.0","method":"ping","id":1}\n');
      await vi.waitFor(() => {
        expect(out).toHaveLength(1);
      });
      stream.write('{"jsonrpc":"2.0","method":"ping","id":1}\n');
      stream.end();
      await done;

      expect(out.map((line) => JSON.parse(line) as unknown)).toEqual([
        { jsonrpc: "2.0", id: 1, result: "reply-1" },
        { jsonrpc: "2.0", id: 1, result: "reply-2" },
      ]);
      expect(deleteSpy.mock.calls.some(([value]) => value instanceof Promise)).toBe(true);
      const timerIndex = setTimer.mock.calls.findIndex((args) => args[1] === 60_000);
      handle = setTimer.mock.results[timerIndex]?.value as
        ReturnType<typeof setTimeout> | undefined;
      expect(handle).toBeDefined();
      expect(clearTimer).toHaveBeenCalledWith(handle);
    } finally {
      if (handle !== undefined) globalThis.clearTimeout(handle);
      setTimer.mockRestore();
      clearTimer.mockRestore();
      deleteSpy.mockRestore();
    }
  });
});
