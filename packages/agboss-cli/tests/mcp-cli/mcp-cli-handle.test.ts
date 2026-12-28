/**
 * In-process unit tests for `src/mcp-cli/handle.ts` and `src/mcp-cli/fresh-run.ts` (shard `cli-day2`).
 */
import { rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo, CommandContext } from "../../src/cli/context.js";
import type { McpServerOptions } from "../../src/mcp-cli/call.js";
import type { ChildEnd } from "../../src/test/run-child.js";

const runChildMock = vi.fn<(...args: unknown[]) => Promise<ChildEnd>>();
const rethrowStopMock = vi.fn<(end: ChildEnd) => void>();
const serveMcpMock =
  vi.fn<(options: McpServerOptions, input: NodeJS.ReadableStream) => Promise<void>>();
const remoteTargetOfMock = vi.fn(() =>
  Promise.resolve({ base: "http://127.0.0.1:9", token: "tok", flags: [] as const }),
);
const tellIgnoredRemoteMock = vi.fn<(...args: unknown[]) => void>();

vi.mock("../../src/test/run-child.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/test/run-child.js")>();
  return {
    ...actual,
    runChild: (...args: unknown[]) => runChildMock(...args),
    rethrowStop: (end: ChildEnd) => {
      rethrowStopMock(end);
    },
  };
});

vi.mock("../../src/mcp-cli/server.js", () => ({
  serveMcp: (options: McpServerOptions, input: NodeJS.ReadableStream) =>
    serveMcpMock(options, input),
}));

vi.mock("../../src/operator/remote-options.js", () => ({
  remoteTargetOf: () => remoteTargetOfMock(),
  tellIgnoredRemote: (...args: unknown[]) => {
    tellIgnoredRemoteMock(...args);
  },
}));

import { COMMANDS } from "../../src/cli/commands.js";
import { boundedForward, CallFailure, freshRunOf } from "../../src/mcp-cli/fresh-run.js";
import { handle } from "../../src/mcp-cli/handle.js";

const never = new AbortController().signal;

const makeContext = (
  values: CommandContext["values"],
  stdin = new PassThrough(),
): CommandContext => ({
  command: "mcp-cli",
  values,
  positionals: [],
  io: {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    env: {},
    cwd: process.cwd(),
    stdin,
  },
  json: true,
  say: () => undefined,
  warn: () => undefined,
});

beforeEach(() => {
  vi.clearAllMocks();
});

function assertRemoteCommandsOnly(
  commands: Readonly<Record<string, import("../../src/cli/command-spec.js").CommandSpec>>,
): void {
  const entries = Object.entries(commands);
  expect(entries.length).toBeGreaterThan(0);
  for (const [name, spec] of entries) {
    if (spec.subcommands === undefined) {
      expect(spec.options.some((opt) => opt.name === "remote")).toBe(true);
      expect(spec.executesLocally).not.toBe(true);
      continue;
    }
    const subEntries = Object.values(spec.subcommands);
    expect(subEntries.length, name).toBeGreaterThan(0);
    for (const leaf of subEntries) {
      expect(leaf.options.some((opt) => opt.name === "remote")).toBe(true);
      expect(leaf.executesLocally).not.toBe(true);
    }
  }
}

describe("mcp-cli handle: remote command filtering, ignored remote warning, limits, and secretVariables", () => {
  it("filters commands to remote-capable non-local commands when --remote is given and forwards token-env", async () => {
    const values = {
      remote: "http://127.0.0.1:9",
      "token-env": "OPS_TOKEN",
      "call-timeout": "10000",
      "stop-grace": "2000",
      drain: "3000",
      "input-grace": "4000",
      "read-only": true,
    };
    await handle(makeContext(values));

    expect(tellIgnoredRemoteMock).not.toHaveBeenCalled();
    expect(serveMcpMock).toHaveBeenCalledTimes(1);
    const options = serveMcpMock.mock.calls[0]?.[0];
    if (options === undefined) throw new Error("missing options");
    expect(options.secretVariables).toEqual(["OPS_TOKEN"]);
    expect(options.inputGraceMs).toBe(4000);
    expect(options.readOnly).toBe(true);
    expect(options.commands).not.toHaveProperty("check");
    expect(options.commands).toHaveProperty("mcp-cli");
    expect(options.commands).toHaveProperty("threads");
    expect(options.commands.executions?.subcommands).not.toHaveProperty("fork");
    expect(options.io.remote).toEqual({ base: "http://127.0.0.1:9", token: "tok", flags: [] });

    runChildMock.mockImplementationOnce((call) => {
      const { argv } = call as { argv: string[] };
      const file = argv.at(-1) ?? "";
      writeFileSync(file, "x".repeat(16 * 1024 * 1024));
      return Promise.resolve({ status: 0, signal: null, timedOut: false, stoppedBy: undefined });
    });
    const out: string[] = [];
    const io: CliIo = {
      stdout: { write: (text) => out.push(text) },
      stderr: { write: () => undefined },
      env: {},
      cwd: process.cwd(),
      remote: { base: "http://127.0.0.1:9", token: "tok", flags: [] },
    };
    await options.runFresh(["threads", "list"], io, never);
    expect(out.join("").length).toBe(16 * 1024 * 1024);
    expect(runChildMock).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 10_000,
        graceMs: 2_000,
        drainMs: 3_000,
      }),
    );

    assertRemoteCommandsOnly(options.commands);
    expect(Object.keys(options.commands).length).toBeLessThan(Object.keys(COMMANDS).length);
  });

  it("warns via tellIgnoredRemote without --remote and uses empty secretVariables when token-env is unset", async () => {
    const context = makeContext({
      "call-timeout": "1000",
      "stop-grace": "1000",
      drain: "1000",
      "input-grace": "1000",
    });
    await handle(context);

    expect(tellIgnoredRemoteMock).toHaveBeenCalledWith(
      context,
      "the calls act",
      ". Start the server with --remote <url> to serve a control plane",
    );
    expect(serveMcpMock.mock.calls[0]?.[0].secretVariables).toEqual([]);
    expect(serveMcpMock.mock.calls[0]?.[0].commands).toBe(COMMANDS);
  });

  it("reports mcp-cli as the command when a timeout option is invalid", async () => {
    await expect(
      handle(
        makeContext({
          "call-timeout": "nope",
          "stop-grace": "1000",
          drain: "1000",
          "input-grace": "1000",
        }),
      ),
    ).rejects.toMatchObject({
      code: "usage.option-value",
      message:
        "option --call-timeout needs a positive number of milliseconds, got nope — see agboss help mcp-cli",
    });
  });
});

describe("fresh-run: CallFailure, boundedForward, output limits, temp cleanup, and stoppedBy", () => {
  const limits = {
    readOnly: false,
    isRemote: false,
    timeoutMs: 500,
    maxOutput: 5,
    graceMs: 100,
    drainMs: 100,
  };
  const io: CliIo = {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    env: {},
    cwd: process.cwd(),
  };

  it("sets CallFailure.name to CallFailure and drops output only past limit", () => {
    expect(new CallFailure("c", "m").name).toBe("CallFailure");
    const seen: string[] = [];
    const forward = boundedForward(3, (text) => seen.push(text));
    forward("abc");
    expect(seen).toEqual(["abc"]);
    forward("d");
    expect(seen).toEqual([
      "abc",
      "\n[agboss mcp-cli: the rest of this call's output is dropped]\n",
    ]);
  });

  it("uses call-child entry and agboss-mcp- temp dir, allows exact maxOutput, and tolerates already-removed dir", async () => {
    let seenFile = "";
    runChildMock.mockImplementationOnce(async (call) => {
      const { argv } = call as { argv: string[] };
      expect(argv.join(" ")).toContain("call-child");
      seenFile = argv.at(-1) ?? "";
      expect(dirname(seenFile)).toMatch(/agboss-mcp-/);
      writeFileSync(seenFile, "12345");
      rmSync(dirname(seenFile), { recursive: true, force: true });
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });

    await expect(freshRunOf(limits)(["check"], io, never)).rejects.toMatchObject({
      code: "mcp-cli.no-envelope",
    });

    runChildMock.mockImplementationOnce(async (call) => {
      const { argv } = call as { argv: string[] };
      const file = argv.at(-1) ?? "";
      writeFileSync(file, "12345");
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });
    const out: string[] = [];
    await freshRunOf(limits)(
      ["check"],
      { ...io, stdout: { write: (text) => out.push(text) } },
      never,
    );
    expect(out).toEqual(["12345"]);

    runChildMock.mockImplementationOnce(async (call) => {
      const { argv } = call as { argv: string[] };
      writeFileSync(argv.at(-1) ?? "", "123456");
      return { status: 0, signal: null, timedOut: false, stoppedBy: undefined };
    });
    await expect(freshRunOf(limits)(["check"], io, never)).rejects.toMatchObject({
      code: "mcp-cli.output-too-large",
      message: "the envelope is 6 bytes, over the 5 a call may return: ask for less",
    });

    runChildMock.mockResolvedValueOnce({
      status: null,
      signal: "SIGKILL",
      timedOut: true,
      stoppedBy: undefined,
    });
    await expect(freshRunOf(limits)(["check"], io, never)).rejects.toMatchObject({
      code: "mcp-cli.timeout",
      message: "the call did not end within 500 ms and was stopped, with its process group",
    });
  });

  it("refuses unplaced remote calls and calls rethrowStop then parks when stoppedBy is set", async () => {
    await expect(
      freshRunOf({ ...limits, isRemote: true })(["threads", "list"], io, never),
    ).rejects.toMatchObject({
      code: "mcp-cli.remote-missing",
      message:
        "the server was started with --remote and the call's process was not told where: nothing was run",
    });

    const stoppedEnd: ChildEnd = {
      status: null,
      signal: "SIGKILL",
      timedOut: false,
      stoppedBy: "SIGTERM",
    };
    runChildMock.mockResolvedValueOnce(stoppedEnd);
    const pending = freshRunOf(limits)(["check"], io, never);
    await vi.waitFor(() => {
      expect(rethrowStopMock).toHaveBeenCalledWith(stoppedEnd);
    });
    const settled = await Promise.race([
      pending.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise<string>((resolve) =>
        setImmediate(() => {
          resolve("pending");
        }),
      ),
    ]);
    expect(settled).toBe("pending");
  });
});
