/**
 * #1625 AC6 — the parts of the MCP server one by one: the JSON-RPC framing (every refusal and its code), the tool
 * schemas read from a command's options, the arguments a call may carry, the folder it is confined to and the
 * envelope that comes back for each way a command can end.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import type { CommandSpec, LeafCommandSpec } from "../../src/cli/command-spec.js";
import { EXIT } from "../../src/cli/command-spec.js";
import type { CliIo } from "../../src/cli/context.js";
import { confinedCwd, escapes, namesPath, realRoot } from "../../src/mcp-cli/confine.js";
import { isInside } from "../../src/refactor/inside.js";
import { PROTOCOL_VERSIONS } from "../../src/mcp-cli/server.js";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  JsonRpcError,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  serveJsonRpc,
  type JsonRpcHandler,
} from "../../src/mcp-cli/stdio-jsonrpc.js";
import {
  argvOf,
  problemsOf,
  REMOTE_OPTION_NAMES,
  toolEntriesOf,
  toolSchemasOf,
  type ToolEntry,
} from "../../src/mcp-cli/tool-schemas.js";
import { request, talk } from "./talk.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-units-"));
  dirs.push(dir);
  return dir;
};

/** A leaf command with the fields the tools read; `over` overrides any of them. */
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

const lines = async (
  input: string[],
  handle: JsonRpcHandler,
): Promise<Record<string, unknown>[]> => {
  const stream = new PassThrough();
  const out: string[] = [];
  const done = serveJsonRpc({ input: stream, write: (line) => out.push(line), handle });
  for (const line of input) stream.write(`${line}\n`);
  stream.end();
  await done;
  return out.map((line) => JSON.parse(line) as Record<string, unknown>);
};

/** A promise that rejects with `reason` as it is, whatever it is: a thenable, so the rejection is a plain value. */
function notAnErrorReason(reason: unknown): Promise<unknown> {
  const thenable = {
    then(_resolve: unknown, reject: (why: unknown) => void): void {
      reject(reason);
    },
  };
  return Promise.resolve(thenable);
}

describe("AC6: JSON-RPC framing", () => {
  it("AC6: the codes are the protocol's and an error names itself", () => {
    expect([
      PARSE_ERROR,
      INVALID_REQUEST,
      METHOD_NOT_FOUND,
      INVALID_PARAMS,
      INTERNAL_ERROR,
    ]).toEqual([-32700, -32600, -32601, -32602, -32603]);
    const error = new JsonRpcError(-1, "m", { a: 1 });
    expect([error.name, error.code, error.message, error.data]).toEqual([
      "JsonRpcError",
      -1,
      "m",
      { a: 1 },
    ]);
  });

  it("AC6: every line that is no request is answered with its code, a null id and its sentence", async () => {
    const replies = await lines(
      [
        "{nope",
        "[]",
        "null",
        "3",
        '{"jsonrpc":"1.0","method":"x","id":1}',
        '{"jsonrpc":"2.0","id":1}',
        '{"jsonrpc":"2.0","method":5,"id":1}',
        '{"jsonrpc":"2.0","method":"x","id":null}',
        '{"jsonrpc":"2.0","method":"x","id":true}',
      ],
      () => Promise.resolve({}),
    );

    expect(replies[0]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: PARSE_ERROR, message: "parse error: the line is not JSON" },
    });
    const invalid = (message: string) => ({
      jsonrpc: "2.0",
      id: null,
      error: { code: INVALID_REQUEST, message },
    });
    for (const reply of replies.slice(1, 7))
      expect(reply).toEqual(invalid("invalid request: not a JSON-RPC 2.0 request"));
    expect(replies.slice(7)).toEqual([
      invalid("invalid request: id is a string or a number"),
      invalid("invalid request: id is a string or a number"),
    ]);
  });

  it("AC6: a number id too large for a double (1e400, -1e400) parses as an infinity and is no id: refused, nothing runs", async () => {
    let ran = 0;
    const replies = await lines(
      ['{"jsonrpc":"2.0","method":"x","id":1e400}', '{"jsonrpc":"2.0","method":"x","id":-1e400}'],
      () => {
        ran += 1;
        return Promise.resolve({});
      },
    );

    expect(replies).toEqual([
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: INVALID_REQUEST, message: "invalid request: id is a string or a number" },
      },
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: INVALID_REQUEST, message: "invalid request: id is a string or a number" },
      },
    ]);
    expect(ran).toBe(0);
  });

  it("AC6: a string id and a number id are echoed with the result; blank lines are skipped; a padded line is read", async () => {
    const replies = await lines(
      [
        "",
        "   ",
        '  {"jsonrpc":"2.0","method":"m","id":"a"}  ',
        '{"jsonrpc":"2.0","method":"m","id":7}',
      ],
      () => Promise.resolve({ ok: 1 }),
    );

    expect(replies).toEqual([
      { jsonrpc: "2.0", id: "a", result: { ok: 1 } },
      { jsonrpc: "2.0", id: 7, result: { ok: 1 } },
    ]);
  });

  it("AC6: the handler is told the method, the params and what cancels it; a notification is never answered", async () => {
    const seen: unknown[] = [];
    const replies = await lines(
      [
        '{"jsonrpc":"2.0","method":"n","params":{"x":1}}',
        '{"jsonrpc":"2.0","method":"r","params":[1],"id":1}',
        '{"jsonrpc":"2.0","method":"boom"}',
      ],
      (method, params, signal) => {
        seen.push([method, params, signal.aborted]);
        return method === "boom" ? Promise.reject(new Error("x")) : Promise.resolve(undefined);
      },
    );

    expect(seen).toEqual([
      ["n", { x: 1 }, false],
      ["r", [1], false],
      ["boom", undefined, false],
    ]);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1 }]);
  });

  it("AC6: a cancelled request is told so and not answered, whether it ends or fails; every other goes on", async () => {
    const told: string[] = [];
    const cancel = (requestId: unknown) =>
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
    const replies = await lines(
      [
        '{"jsonrpc":"2.0","method":"ends","id":1}',
        '{"jsonrpc":"2.0","method":"fails","id":"two"}',
        '{"jsonrpc":"2.0","method":"other","id":3}',
        cancel(1),
        cancel("two"),
        cancel(99),
        '{"jsonrpc":"2.0","method":"notifications/cancelled"}',
      ],
      (method, _params, signal) =>
        method === "other" || method.startsWith("notifications/")
          ? Promise.resolve("done")
          : new Promise((resolve, reject) => {
              signal.addEventListener("abort", () => {
                told.push(method);
                if (method === "ends") resolve("late");
                else reject(signal.reason as Error);
              });
            }),
    );

    expect(told).toEqual(["ends", "fails"]);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 3, result: "done" }]);
  });

  it("AC6: an id that is still running is refused for a second request, and free again once it is answered", async () => {
    let finishSlow = (): void => undefined;
    const handle: JsonRpcHandler = (method) => {
      if (method === "slow")
        return new Promise((resolve) => {
          finishSlow = () => {
            resolve("slow");
          };
        });
      finishSlow();
      return Promise.resolve(undefined);
    };
    const replies = await lines(
      [
        '{"jsonrpc":"2.0","method":"slow","id":1}',
        '{"jsonrpc":"2.0","method":"quick","id":1}',
        '{"jsonrpc":"2.0","method":"quick","id":2}',
      ],
      handle,
    );

    expect(replies).toHaveLength(3);
    expect(replies).toEqual(
      expect.arrayContaining([
        {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: INVALID_REQUEST,
            message: "invalid request: a request with this id is running",
          },
        },
        { jsonrpc: "2.0", id: 1, result: "slow" },
      ]),
    );
  });

  it("AC6: a handler that throws is an error response: its own code and data, or -32603 with the message", async () => {
    const replies = await lines(
      [
        '{"jsonrpc":"2.0","method":"a","id":1}',
        '{"jsonrpc":"2.0","method":"b","id":2}',
        '{"jsonrpc":"2.0","method":"c","id":3}',
        '{"jsonrpc":"2.0","method":"d","id":4}',
      ],
      (method) => {
        if (method === "a")
          return Promise.reject(new JsonRpcError(INVALID_PARAMS, "bad", { why: 1 }));
        if (method === "b") return Promise.reject(new JsonRpcError(INVALID_PARAMS, "bare"));
        if (method === "c") return Promise.reject(new Error("broke"));
        // a handler whose promise settles with a reason that is no Error: the server must answer "internal error"
        return notAnErrorReason("text");
      },
    );

    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: INVALID_PARAMS, message: "bad", data: { why: 1 } } },
      { jsonrpc: "2.0", id: 2, error: { code: INVALID_PARAMS, message: "bare" } },
      { jsonrpc: "2.0", id: 3, error: { code: INTERNAL_ERROR, message: "broke" } },
      { jsonrpc: "2.0", id: 4, error: { code: INTERNAL_ERROR, message: "internal error" } },
    ]);
  });
});

describe("AC6: the tools read from a command", () => {
  const commands: Readonly<Record<string, CommandSpec>> = {
    alpha: leaf({
      summary: "alpha",
      positionals: "<name> (a thing)",
      options: [
        { name: "flag", type: "boolean", help: "a flag" },
        {
          name: "mode",
          type: "string",
          value: "<m>",
          help: "a mode",
          choices: ["a", "b"],
          default: "a",
        },
        { name: "many", type: "string", value: "<x>", help: "several", multiple: true },
        { name: "need", type: "string", value: "<n>", help: "required", required: true },
      ],
    }),
    "long-name": leaf({ mutates: "writes-repo", network: "optional", cost: "free" }),
    paid: leaf({ cost: "llm", mutates: "writes-state" }),
    chat: leaf({ interactive: "tty-required" }),
    signing: leaf({ humanOnly: true }),
    dev: leaf(),
    group: {
      category: "Runtime & Operations",
      summary: "g",
      description: "g",
      usage: "agboss group",
      options: [],
      subcommands: {
        "sub-one": leaf({ summary: "one" }),
        ui: leaf(),
        hidden: leaf({ interactive: "tty-required" }),
      },
    },
  };

  const byName = (readOnly = false) =>
    new Map(toolSchemasOf(commands, { readOnly }).map((one) => [one.name, one] as const));

  it("AC6: one tool per leaf and subcommand, named agboss_<words> with - as _; terminal, key-touch and long-lived commands are none", () => {
    expect([...byName().keys()].sort()).toEqual([
      "agboss_alpha",
      "agboss_group_sub_one",
      "agboss_group_ui",
      "agboss_long_name",
      "agboss_paid",
    ]);
  });

  it("AC6: chat is never a tool, even when its spec forgets to say it needs a terminal (the second guard)", () => {
    expect(toolSchemasOf({ chat: leaf(), check: leaf() }).map((one) => one.name)).toEqual([
      "agboss_check",
    ]);
  });

  it("AC6: the input schema is the options, cwd and args, with enum, array, default, required and nothing more", () => {
    const alpha = byName().get("agboss_alpha");

    expect(alpha?.description).toBe("alpha. does it well");
    expect(alpha?.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["need"],
      properties: {
        cwd: {
          type: "string",
          description:
            "the working directory of the call (default: the folder mcp-cli was started in)",
        },
        flag: { type: "boolean", description: "a flag" },
        mode: { type: "string", enum: ["a", "b"], description: "a mode (default: a)" },
        many: { type: "array", items: { type: "string" }, description: "several" },
        need: { type: "string", description: "required" },
        args: {
          type: "array",
          items: { type: "string" },
          description: expect.stringContaining("positional arguments: <name> (a thing)."),
        },
      },
    });
    expect(byName().get("agboss_paid")?.inputSchema).not.toHaveProperty("required");
    expect(byName().get("agboss_paid")?.inputSchema.properties).not.toHaveProperty("args");
  });

  it("AC6: the annotations are the command's labels: read-only, destructive, open world (a network or a model)", () => {
    const tools = byName();

    expect(tools.get("agboss_alpha")?.annotations).toEqual({
      title: "agboss alpha",
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(tools.get("agboss_long_name")?.annotations).toEqual({
      title: "agboss long-name",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(tools.get("agboss_paid")?.annotations).toMatchObject({
      readOnlyHint: false,
      openWorldHint: true,
    });
    expect(tools.get("agboss_group_sub_one")?.annotations.title).toBe("agboss group sub-one");
  });

  it("AC6: a read-only server lists the commands that change nothing", () => {
    expect([...byName(true).keys()].sort()).toEqual([
      "agboss_alpha",
      "agboss_group_sub_one",
      "agboss_group_ui",
    ]);
  });

  it("AC6: the entries carry the command's words and spec", () => {
    const entry = toolEntriesOf(commands).find((one) => one.tool.name === "agboss_group_sub_one");

    expect(entry?.words).toEqual(["group", "sub-one"]);
    expect(entry?.restricted).toBe(false);
  });

  const alpha = toolEntriesOf(commands).find((one) => one.tool.name === "agboss_alpha");
  const problems = (args: Record<string, unknown>): string[] =>
    alpha === undefined ? [] : problemsOf(alpha, args);

  it("AC6: every argument that does not fit is a sentence naming it; a missing required option too", () => {
    expect(problems({ need: "x" })).toEqual([]);
    expect(problems({})).toEqual(["need is required"]);
    expect(problems({ need: "x", cwd: "" })).toEqual(["cwd is a non-empty string"]);
    expect(problems({ need: "x", cwd: 5 })).toEqual(["cwd is a non-empty string"]);
    expect(problems({ need: "x", nope: 1 })).toEqual(["nope: no such option"]);
    expect(problems({ need: "x", flag: "yes" })).toEqual(["flag is a boolean"]);
    expect(problems({ need: "x", mode: 1 })).toEqual(["mode is a string"]);
    expect(problems({ need: "x", many: "a" })).toEqual(["many is an array of strings"]);
    expect(problems({ need: "x", many: ["a", 1] })).toEqual(["many is an array of strings"]);
    expect(problems({ need: "x", many: ["a", "b"] })).toEqual([]);
    expect(problems({ need: "x", args: "a" })).toEqual(["args is an array of strings"]);
    expect(problems({ need: "x", args: ["a", 2] })).toEqual(["args is an array of strings"]);
    expect(problems({ need: "x", args: ["a", "-b"] })).toEqual([
      "args: an argument starting with - is no positional; use the option",
    ]);
    expect(problems({ need: "x", args: ["a", "b"] })).toEqual([]);
    const paid = toolEntriesOf(commands).find((one) => one.tool.name === "agboss_paid");
    expect(paid === undefined ? [] : problemsOf(paid, { args: ["x"] })).toEqual([
      "args: the command takes none",
    ]);
  });

  it("AC6: the command line is words, options as --name=value (a list repeated, a false flag left out), --json --quiet, then the positionals after --", () => {
    const argv = (args: Record<string, unknown>): string[] =>
      alpha === undefined ? [] : argvOf(alpha, args);

    expect(argv({ need: "x" })).toEqual(["alpha", "--need=x", "--json", "--quiet"]);
    expect(
      argv({ need: "-x", flag: true, mode: "b", many: ["p", "q"], args: ["n1", "n2"] }),
    ).toEqual([
      "alpha",
      "--flag",
      "--mode=b",
      "--many=p",
      "--many=q",
      "--need=-x",
      "--json",
      "--quiet",
      "--",
      "n1",
      "n2",
    ]);
    expect(argv({ need: "x", flag: false, args: [] })).toEqual([
      "alpha",
      "--need=x",
      "--json",
      "--quiet",
    ]);
  });

  it("AC6: an option value of the wrong kind that was never validated leaves the option out of the line", () => {
    const argv = (args: Record<string, unknown>): string[] =>
      alpha === undefined ? [] : argvOf(alpha, args);

    expect(argv({ mode: 5, many: 5 })).toEqual(["alpha", "--json", "--quiet"]);
  });

  it("AC6: a choice of an option is its enum in a server that is not read-only, whatever the option is called", () => {
    const tools = toolSchemasOf(
      {
        x: leaf({
          options: [
            { name: "vcr", type: "string", value: "<m>", help: "m", choices: ["a", "b"] },
            { name: "other", type: "string", value: "<m>", help: "m", choices: ["c"] },
          ],
        }),
      },
      { readOnly: false },
    );

    expect(tools[0]?.inputSchema.properties).toMatchObject({
      vcr: { enum: ["a", "b"] },
      other: { enum: ["c"] },
    });
    expect(tools[0]?.inputSchema.properties).not.toMatchObject({
      mode: { enum: expect.anything() },
    });
    const strict = JSON.parse(JSON.stringify(tools[0]?.inputSchema.properties)) as Record<
      string,
      Record<string, unknown>
    >;
    expect(Object.keys(strict.cwd ?? {})).toEqual(["type", "description"]);
  });

  it("AC6: a restricted command (read-only server) always runs replay and refuses what records", () => {
    const test = toolEntriesOf(
      {
        test: leaf({
          mutates: "writes-repo",
          options: [
            { name: "vcr", type: "string", value: "<m>", help: "m", choices: ["replay", "record"] },
            { name: "vcr-node", type: "string", value: "<n>", help: "n" },
            { name: "fuzz", type: "boolean", help: "f" },
            { name: "chaos", type: "boolean", help: "c" },
            { name: "other", type: "string", value: "<o>", help: "o", choices: ["c", "d"] },
          ],
        }),
      },
      { readOnly: true },
    )[0];

    expect(test?.restricted).toBe(true);
    expect(test?.tool.inputSchema.properties).not.toHaveProperty("vcr-node");
    expect(test?.tool.inputSchema.properties).toHaveProperty("vcr.enum", ["replay"]);
    expect(test?.tool.inputSchema.properties).toHaveProperty("other.enum", ["c", "d"]);
    expect(test === undefined ? [] : argvOf(test, { vcr: "record", other: "d" })).toEqual([
      "test",
      "--other=d",
      "--vcr=replay",
      "--json",
      "--quiet",
    ]);
    expect(test === undefined ? [] : problemsOf(test, { vcr: "record", "vcr-node": "a" })).toEqual([
      "vcr-node: records, and the server is --read-only",
      "vcr: only replay is allowed, the server is --read-only",
    ]);
    expect(test === undefined ? [] : problemsOf(test, { fuzz: true, chaos: false })).toEqual([
      "fuzz: runs the application's own code, and the server is --read-only",
      "chaos: runs the application's own code, and the server is --read-only",
    ]);
    expect(test === undefined ? [] : problemsOf(test, { vcr: "replay" })).toEqual([]);
  });
});

describe("AC6: a file a command would write", () => {
  const output = {
    name: "output",
    type: "string",
    value: "<file>",
    help: "o",
    writes: true,
  } as const;
  const describeOf = (readOnly: boolean): ToolEntry | undefined =>
    toolEntriesOf({ describe: leaf({ mutates: "read-only", options: [output] }) }, { readOnly })[0];

  it("is no option of a tool of a read-only server: it would write over the project's source", () => {
    const entry = describeOf(true);

    expect(entry?.tool.inputSchema.properties).not.toHaveProperty("output");
    expect(entry && problemsOf(entry, { output: "keep.ts" })).toEqual([
      "output: writes a file, and the server is --read-only",
    ]);
  });

  it("every option of a read-only command whose help says it writes a file is marked so", () => {
    const writing = toolEntriesOf(COMMANDS, { readOnly: true }).flatMap(({ tool, spec, refused }) =>
      spec.options
        .filter((option) => option.help.startsWith("write "))
        .map((option) => `${tool.name} ${option.name} ${String(refused.has(option.name))}`),
    );

    expect(writing).toEqual(["agboss_describe output true", "agboss_executions_get output true"]);
  });

  it("the path options a read-only server has, every one read by its command: a new one is looked at here", () => {
    const names = toolEntriesOf(COMMANDS, { readOnly: true }).flatMap(({ spec, refused }) =>
      spec.options
        .filter((option) => namesPath(option) && !refused.has(option.name))
        // where a command goes is the server's to say, never a tool's argument
        .filter((option) => !REMOTE_OPTION_NAMES.has(option.name))
        .map((option) => `${option.name} ${String(option.value)}`),
    );

    expect([...new Set(names)].sort()).toMatchInlineSnapshot(`
      [
        "application <path>",
        "base-snapshot <file>",
        "baseline-dir <dir>",
        "candidate-snapshot <file>",
        "dir <dir>",
        "fixtures <path>",
        "from-file <manifest.jsonl>",
        "holdout-store <dir>",
        "labels <file-or-dir>",
        "ledger <file>",
        "pr <dir>",
        "project <dir>",
        "report <run.json>",
        "signers <file>",
        "stats <path>",
        "traces <jsonl>",
      ]
    `);
  });

  it("is one of any other server", () => {
    const entry = describeOf(false);

    expect(entry?.tool.inputSchema.properties).toHaveProperty("output");
    expect(entry && problemsOf(entry, { output: "keep.json" })).toEqual([]);
  });
});

describe("AC6: what a read-only server leaves out", () => {
  const tools = new Map(
    toolEntriesOf(COMMANDS, { readOnly: true }).map((one) => [one.tool.name, one] as const),
  );

  it("the gate and the matrix: they run the policy's commands and the application's own actions", () => {
    expect([...tools.keys()]).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^agboss_(?:gate_run|eval_matrix)$/)]),
    );
    expect(tools.has("agboss_gate_check")).toBe(true);
    for (const { tool } of toolEntriesOf(COMMANDS))
      if (/^agboss_(?:gate_run|eval_matrix)$/.test(tool.name))
        expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("what spends money: a client approves a read-only tool by itself", () => {
    const calibrate = tools.get("agboss_eval_calibrate");

    expect(tools.has("agboss_eval_shadow_replay")).toBe(false);
    expect(calibrate && problemsOf(calibrate, { live: true })).toEqual([
      "live: calls a model for money, and the server is --read-only",
    ]);
    expect(calibrate && problemsOf(calibrate, { report: "run.json" })).toEqual([]);
    expect(
      [...tools.values()].filter((one) => one.spec.cost === "llm").map((one) => one.tool.name),
    ).toEqual(["agboss_eval_calibrate", "agboss_test"]);
  });
});

describe("AC6: the folder a call is confined to", () => {
  it("every option that names a file is confined, whatever its placeholder reads", () => {
    const root = realRoot(tmp());
    const refused = (tool: string, args: Record<string, unknown>): number => {
      const entry = toolEntriesOf(COMMANDS).find((one) => one.tool.name === tool);
      return entry === undefined ? -1 : escapes(root, root, entry, args).length;
    };

    expect(refused("agboss_eval_run", { report: "/etc/run.json" })).toBe(1);
    expect(refused("agboss_eval_calibrate", { traces: "../t.jsonl" })).toBe(1);
    expect(refused("agboss_eval_shadow_replay", { records: "/etc/x.jsonl" })).toBe(1);
    expect(refused("agboss_eval_migrate_cases", { transform: "../x.ts" })).toBe(1);
    expect(refused("agboss_eval_coverage", { reports: "/etc/*.json" })).toBe(1);
    expect(refused("agboss_create", { rag: "/etc" })).toBe(1);
    expect(refused("agboss_run", { "mock-tool": ["a=@/etc/passwd"] })).toBe(1);
    expect(refused("agboss_run", { "mock-tool": ["a=@mocks/a.json", 'b={"to":"/etc"}'] })).toBe(0);
    expect(refused("agboss_run", { input: '{"path":"/etc"}', owner: "/x" })).toBe(0);
  });

  it("an option that takes <name>=<file> is confined by what follows the first equals sign", () => {
    const root = realRoot(tmp());
    const pairs = toolEntriesOf(COMMANDS).flatMap((entry) =>
      entry.spec.options
        .filter(({ value }) => value?.includes("=") === true && value.includes("file"))
        .map((option) => ({ entry, option })),
    );

    expect([...new Set(pairs.map(({ option }) => String(option.value)))].sort()).toStrictEqual([
      "<agent=file>",
      "<agent[.op]=json|@file>",
      "<name=json|@file>",
      "<server__tool=json|@file>",
    ]);
    for (const { entry, option } of pairs) {
      const at = option.value?.includes("@file") === true ? "@" : "";
      const found = (path: string): string[] =>
        escapes(root, root, entry, { [option.name]: `a=${at}${path}` });
      for (const path of ["/etc/passwd", "../x", "b=/../../x"])
        expect(found(path), `${entry.tool.name} ${option.name} ${path}`).toStrictEqual([
          `${option.name}: a=${at}${path} is outside the server's folder`,
        ]);
      expect(found("sub/file.md"), `${entry.tool.name} ${option.name}`).toStrictEqual([]);
    }
  });

  it("a <name>=<file> value with no equals sign is checked whole", () => {
    const root = realRoot(tmp());
    const entry = toolEntriesOf(COMMANDS).find((one) => one.tool.name === "agboss_executions_fork");

    expect(entry && escapes(root, root, entry, { "prompt-file": "/etc/passwd" })).toStrictEqual([
      "prompt-file: /etc/passwd is outside the server's folder",
    ]);
  });

  it("a placeholder nobody has looked at is taken for a path", () => {
    const unknown = { name: "x", type: "string", value: "<thing>", help: "x" } as const;

    expect(namesPath(unknown)).toBe(true);
    expect(namesPath({ ...unknown, choices: ["a"] })).toBe(false);
    expect(namesPath({ ...unknown, type: "boolean" })).toBe(false);
  });

  it("AC6: isInside resolves symlinks and a path that does not exist yet by its nearest folder", () => {
    const root = realRoot(tmp());
    const outside = realRoot(tmp());
    mkdirSync(join(root, "a"));
    symlinkSync(outside, join(root, "link"));

    expect(isInside(root, root)).toBe(true);
    expect(isInside(root, join(root, "a"))).toBe(true);
    expect(isInside(root, join(root, "a/not/yet/there"))).toBe(true);
    expect(isInside(root, join(root, "a/../.."))).toBe(false);
    expect(isInside(root, join(root, "link"))).toBe(false);
    expect(isInside(root, join(root, "link/new/x"))).toBe(false);
    expect(isInside(root, outside)).toBe(false);
    expect(isInside(root, join(root, "..sibling"))).toBe(true);
  });

  it("AC6: a cwd is the base, or inside it; a relative one is read from the base", () => {
    const root = realRoot(tmp());
    mkdirSync(join(root, "sub"));

    expect(confinedCwd(root, root, undefined)).toBe(root);
    expect(confinedCwd(root, root, "sub")).toBe(join(root, "sub"));
    expect(confinedCwd(root, root, "..")).toBeUndefined();
    expect(confinedCwd(root, root, 5)).toBe(root);
  });

  it("AC6: path options and positionals: absolute, ~, .., a name with a slash or a file that exists are resolved; a plain name is not", () => {
    const root = realRoot(tmp());
    const outside = realRoot(tmp());
    writeFileSync(join(outside, "secret"), "x");
    symlinkSync(join(outside, "secret"), join(root, "secret-link"));
    const entry = toolEntriesOf({
      cmd: leaf({
        positionals: "<x>",
        options: [
          { name: "out", type: "string", value: "<file>", help: "o" },
          { name: "dirs", type: "string", value: "<dir>", help: "d", multiple: true },
          { name: "plain", type: "string", value: "<text>", help: "t" },
        ],
      }),
    })[0];
    const out = (args: Record<string, unknown>): string[] =>
      entry === undefined ? [] : escapes(root, root, entry, args);

    expect(
      out({
        out: "a.txt",
        dirs: ["x", "y"],
        plain: "../../etc",
        args: ["name", "sub/file", "x.y"],
      }),
    ).toEqual([]);
    expect(out({ out: join(outside, "f") })).toEqual([
      `out: ${join(outside, "f")} is outside the server's folder`,
    ]);
    expect(out({ dirs: ["ok", "../x"] })).toEqual(["dirs: ../x is outside the server's folder"]);
    expect(
      out({ args: ["/etc/passwd", "~/x", "a/../../b", "secret-link", "sub/../../x"] }),
    ).toEqual([
      "args: /etc/passwd is a path outside the server's folder",
      "args: ~/x is a path outside the server's folder",
      "args: a/../../b is a path outside the server's folder",
      "args: secret-link is a path outside the server's folder",
      "args: sub/../../x is a path outside the server's folder",
    ]);
    expect(out({ args: [5, "ok"] })).toEqual([]);
    expect(out({ args: ["a//b", "x~", "dir/file", ".hidden"] })).toEqual([]);
    expect(out({ args: ["sub/../x", "~", "~x", ".."] })).toEqual([
      "args: sub/../x is a path outside the server's folder",
      "args: ~ is a path outside the server's folder",
      "args: ~x is a path outside the server's folder",
      "args: .. is a path outside the server's folder",
    ]);
    expect(out({ plain: "/etc" })).toEqual([]);
  });
});

describe("AC6: what comes back for each way a command ends", () => {
  const ok = JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] });
  const reply = async (
    output: string | undefined,
    code = 0,
    overrides: Parameters<typeof talk>[1] = {},
  ) => {
    const run = (_argv: readonly string[], io: CliIo): Promise<number> => {
      if (output !== undefined) io.stdout.write(output);
      return Promise.resolve(code);
    };
    const { replies } = await talk(
      [request(1, "tools/call", { name: "agboss_explain", arguments: {} })],
      { run, ...overrides },
    );
    return replies[0]?.result as {
      isError: boolean;
      content: { type: string; text: string }[];
      structuredContent: Record<string, unknown>;
    };
  };

  it("AC6: an envelope is returned as text and as structured content; isError is its verdict", async () => {
    const result = await reply(ok);

    expect(result.content).toEqual([{ type: "text", text: ok }]);
    expect(result.structuredContent).toEqual(JSON.parse(ok));
    expect(result.isError).toBe(false);
    expect((await reply(JSON.stringify({ schema: 1, ok: false }))).isError).toBe(true);
  });

  it.each([
    ["{}"],
    ["[]"],
    ["null"],
    ['{"schema":2,"ok":true}'],
    ['{"schema":1,"ok":"yes"}'],
    ['{"schema":1}'],
    ["not json"],
  ])(
    "AC6: %s is no envelope: mcp-cli.no-envelope with the sentence, schema 1, exit code 1 and no warnings",
    async (text) => {
      const result = await reply(text);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        schema: 1,
        ok: false,
        command: "explain",
        warnings: [],
        error: {
          code: "mcp-cli.no-envelope",
          exitCode: 1,
          message: "the command wrote no JSON envelope on stdout",
        },
      });
    },
  );

  it("AC6: a command that wrote nothing says its exit code; a blank output counts as nothing", async () => {
    for (const output of [undefined, "  \n"])
      expect((await reply(output, 3)).structuredContent).toMatchObject({
        error: {
          code: "mcp-cli.no-envelope",
          message: "the command exited 3 and wrote no envelope",
        },
      });
  });

  it("AC6: a command of several words names itself in every envelope the server makes", async () => {
    const root = realRoot(tmp());
    const call = async (arguments_: Record<string, unknown>, output: string | undefined) => {
      const { replies } = await talk(
        [request(1, "tools/call", { name: "agboss_eval_run", arguments: arguments_ })],
        {
          cwd: root,
          run: (_argv: readonly string[], io: CliIo) => {
            if (output !== undefined) io.stdout.write(output);
            return Promise.resolve(0);
          },
        },
      );
      return (replies[0]?.result as { structuredContent: { command: string } }).structuredContent
        .command;
    };

    expect(await call({}, undefined)).toBe("eval run");
    expect(await call({}, "junk")).toBe("eval run");
    expect(await call({ cwd: "missing" }, undefined)).toBe("eval run");
  });

  it("AC6: the process's own stdout.write is the same function again after a call, a failed one too", async () => {
    const before: unknown = Reflect.get(process.stdout, "write");
    const failing = (): Promise<number> => Promise.reject(new Error("boom"));

    await talk([request(1, "tools/call", { name: "agboss_explain", arguments: {} })]);
    await talk([request(1, "tools/call", { name: "agboss_explain", arguments: {} })], {
      run: failing,
    });

    expect(Reflect.get(process.stdout, "write")).toBe(before);
  });

  it("AC6: a call with no arguments at all runs with none; its params may carry nothing else", async () => {
    const seen: string[][] = [];
    const run = (argv: readonly string[], io: CliIo): Promise<number> => {
      seen.push([...argv]);
      io.stdout.write(ok);
      return Promise.resolve(0);
    };

    const { replies } = await talk([request(1, "tools/call", { name: "agboss_explain" })], { run });

    expect(replies[0]?.error).toBeUndefined();
    expect(seen).toEqual([["explain", "--json", "--quiet"]]);
  });

  it("AC6: a cwd that is no folder inside the root is an envelope, not a protocol error", async () => {
    const { replies } = await talk(
      [request(1, "tools/call", { name: "agboss_explain", arguments: { cwd: "no-such" } })],
      { cwd: realRoot(tmp()) },
    );
    const result = replies[0]?.result as {
      isError: boolean;
      structuredContent: { command: string; error: { code: string; message: string } };
    };

    expect(result.isError).toBe(true);
    expect(result.structuredContent.command).toBe("explain");
    expect(result.structuredContent.error).toMatchObject({
      code: "mcp-cli.cwd-not-found",
      message: expect.stringMatching(/^cwd .*no-such is not a directory$/),
    });
  });

  it("AC6: the command's stderr is passed on; the call runs in the cwd, without a terminal, with what the server was given", async () => {
    const seen: CliIo[] = [];
    const stderr: string[] = [];
    const root = realRoot(tmp());
    const run = (_argv: readonly string[], io: CliIo): Promise<number> => {
      seen.push(io);
      io.stderr.write("careful\n");
      io.stdout.write(ok);
      return Promise.resolve(0);
    };
    const fetchStub = (() => Promise.resolve(new Response("x"))) as typeof fetch;
    const input = new PassThrough();
    const { serveMcp } = await import("../../src/mcp-cli/server.js");
    const { COMMANDS } = await import("../../src/cli/commands.js");
    const io: CliIo = {
      stdout: { write: () => true },
      stderr: { write: (text: string) => stderr.push(text) },
      env: { A: "1" },
      cwd: root,
      registerTypeScript: false,
      fetch: fetchStub,
      supplyChain: {} as never,
    };
    const done = serveMcp(
      {
        commands: COMMANDS,
        io,
        readOnly: false,
        cwd: root,
        version: "9.9.9",
        run,
        runFresh: run,
        secretVariables: [],
        inputGraceMs: 60_000,
      },
      input,
    );
    input.write(
      `${JSON.stringify(request(1, "tools/call", { name: "agboss_explain", arguments: {} }))}\n`,
    );
    input.end();
    await done;

    expect(stderr).toEqual(["careful\n"]);
    expect(seen[0]).toMatchObject({
      cwd: root,
      stdinIsTTY: false,
      registerTypeScript: false,
      fetch: fetchStub,
      env: { A: "1" },
      trustedEnv: { A: "1" },
    });
    expect(seen[0]).toHaveProperty("supplyChain");
  });

  it("AC6: what the server was not given is not passed: no registerTypeScript, no supplyChain, no fetch", async () => {
    const seen: CliIo[] = [];
    await talk([request(1, "tools/call", { name: "agboss_explain", arguments: {} })], {
      run: (_argv: readonly string[], io: CliIo) => {
        seen.push(io);
        io.stdout.write(ok);
        return Promise.resolve(0);
      },
    });

    expect(Object.keys(seen[0] ?? {}).sort()).toEqual([
      "cwd",
      "env",
      "registerTypeScript",
      "stderr",
      "stdinIsTTY",
      "stdout",
      "trustedEnv",
    ]);
  });
});

describe("AC6: what the server was not given is not passed on", () => {
  it("AC6: an io with no registerTypeScript, supplyChain or fetch has none in the call's", async () => {
    const seen: CliIo[] = [];
    const root = realRoot(tmp());
    const input = new PassThrough();
    const { serveMcp } = await import("../../src/mcp-cli/server.js");
    const { COMMANDS } = await import("../../src/cli/commands.js");
    const io: CliIo = {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: {},
      cwd: root,
    };
    const run = (_argv: readonly string[], one: CliIo): Promise<number> => {
      seen.push(one);
      one.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };
    const done = serveMcp(
      {
        commands: COMMANDS,
        io,
        readOnly: false,
        cwd: root,
        version: "1",
        run,
        runFresh: run,
        secretVariables: [],
        inputGraceMs: 60_000,
      },
      input,
    );
    input.write(
      `${JSON.stringify(request(1, "tools/call", { name: "agboss_explain", arguments: {} }))}\n`,
    );
    input.end();
    await done;

    expect(Object.keys(seen[0] ?? {}).sort()).toEqual([
      "cwd",
      "env",
      "stderr",
      "stdinIsTTY",
      "stdout",
      "trustedEnv",
    ]);
  });
});

describe("AC6: the methods of the server", () => {
  const send = async (message: unknown, overrides: Parameters<typeof talk>[1] = {}) =>
    (await talk([message], overrides)).replies[0];

  it("AC6: the versions it speaks, newest first; a version it does not speak is answered with the newest", async () => {
    const versionOf = async (params?: unknown): Promise<unknown> =>
      (await send(request(1, "initialize", params)))?.result?.protocolVersion;

    expect(PROTOCOL_VERSIONS).toEqual(["2025-06-18", "2025-03-26", "2024-11-05"]);
    for (const version of PROTOCOL_VERSIONS)
      expect(await versionOf({ protocolVersion: version })).toBe(version);
    for (const odd of [{ protocolVersion: "1" }, { protocolVersion: 5 }, undefined, [1]])
      expect(await versionOf(odd)).toBe("2025-06-18");
  });

  it("AC6: an unknown method says so; a notification method is no error and no result", async () => {
    expect((await send(request(1, "nope/x")))?.error).toEqual({
      code: METHOD_NOT_FOUND,
      message: "method not found: nope/x",
    });
    expect(await send(request(2, "notifications/initialized"))).toEqual({ jsonrpc: "2.0", id: 2 });
    expect(await send(request(3, "xnotifications/"))).toMatchObject({
      error: { code: METHOD_NOT_FOUND },
    });
  });

  it("AC6: tools/call refuses an unknown tool, a name that is no text and arguments that are no object", async () => {
    expect((await send(request(1, "tools/call", { name: "agboss_nope" })))?.error).toEqual({
      code: INVALID_PARAMS,
      message: "unknown tool agboss_nope",
    });
    expect((await send(request(2, "tools/call", { name: 5 })))?.error).toEqual({
      code: INVALID_PARAMS,
      message: "unknown tool ?",
    });
    expect((await send(request(3, "tools/call", "x")))?.error).toEqual({
      code: INVALID_PARAMS,
      message: "unknown tool ?",
    });
    expect(
      (await send(request(4, "tools/call", { name: "agboss_explain", arguments: [] })))?.error,
    ).toEqual({ code: INVALID_PARAMS, message: "arguments is an object" });
    expect(
      (await send(request(5, "tools/call", { name: "agboss_explain", arguments: 3 })))?.error
        ?.message,
    ).toBe("arguments is an object");
  });

  it("AC6: the refusals of a call say the tool and every problem; a cwd outside says so", async () => {
    expect(
      (await send(request(1, "tools/call", { name: "agboss_explain", arguments: { a: 1, b: 2 } })))
        ?.error?.message,
    ).toBe("agboss_explain: a: no such option; b: no such option");
    expect(
      (await send(request(2, "tools/call", { name: "agboss_explain", arguments: { cwd: ".." } })))
        ?.error?.message,
    ).toBe("agboss_explain: cwd is outside the server's folder");
  });
});
