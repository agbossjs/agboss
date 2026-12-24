/**
 * #1625 AC6 — `agboss mcp-cli` speaks MCP (JSON-RPC 2.0, one message per line) over stdio: `tools/list` is built from
 * `COMMANDS` (zero drift), `--read-only` narrows it, `tools/call` runs the command in this process and returns its
 * envelope, and nothing but protocol ever reaches stdout.
 */
import { Console } from "node:console";
import { describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import type { CliIo } from "../../src/cli/context.js";
import { toolEntriesOf, toolSchemasOf } from "../../src/mcp-cli/tool-schemas.js";
import { agboss } from "../cli/agboss.js";
import { request, talk } from "./talk.js";

describe("AC6: agboss mcp-cli protocol", () => {
  it("AC6: initialize negotiates the protocol version and names the server", async () => {
    const { replies } = await talk([
      request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} }),
      request(2, "initialize", { protocolVersion: "1999-01-01" }),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      request(3, "ping"),
    ]);

    expect(replies).toHaveLength(3);
    expect(replies[0]?.result).toMatchObject({
      protocolVersion: "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "agboss", version: "0.0.0" },
    });
    expect(replies[1]?.result?.protocolVersion).toBe("2025-06-18");
    expect(replies[2]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("AC6: a line that is no JSON, a batch and an unknown method are errors, never output of another shape", async () => {
    const { replies } = await talk([request(1, "no/such")], {}, [
      "{not json",
      '[{"jsonrpc":"2.0"}]',
    ]);

    // an answer comes when it is ready: the client tells them apart by id
    const codes = replies.map((one) => [one.id, one.error?.code]);
    expect(codes).toHaveLength(3);
    expect(codes).toEqual(
      expect.arrayContaining([
        [1, -32601],
        [null, -32700],
        [null, -32600],
      ]),
    );
  });

  interface Listed {
    readonly name: string;
    readonly inputSchema: { readonly properties: Record<string, unknown> } & Record<
      string,
      unknown
    >;
    readonly annotations: Record<string, unknown>;
  }

  const listed = async (): Promise<ReadonlyMap<string, Listed>> => {
    const { replies } = await talk([request(1, "tools/list")]);
    const tools = (replies[0]?.result?.tools ?? []) as Listed[];
    return new Map(tools.map((one) => [one.name, one] as const));
  };

  it("AC6: tools/list exposes every headless command of COMMANDS and no daemon or terminal session", async () => {
    const tools = await listed();

    for (const name of ["agboss_check", "agboss_inspect", "agboss_test", "agboss_rename"])
      expect(tools.has(name), name).toBe(true);
    for (const name of ["chat", "studio", "dev", "mcp_cli", "eval_ui", "hub_ui"])
      expect(tools.has(`agboss_${name}`), name).toBe(false);
  });

  it("AC6: the schemas are read from the OptionSpec and the annotations from the command's labels", async () => {
    const tools = await listed();
    const check = tools.get("agboss_check");
    const properties = Object.keys(check?.inputSchema.properties ?? {});

    expect(check?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get("agboss_explain")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(check?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(properties).toEqual(expect.arrayContaining(["cwd", "application", "profile"]));
    expect(properties).not.toContain("json");
  });

  it("AC6: positionals are an args array; agboss_test offers the real VcrMode values", async () => {
    const tools = await listed();

    expect(tools.get("agboss_rename")?.annotations).toMatchObject({ readOnlyHint: false });
    expect(tools.get("agboss_rename")?.inputSchema.properties.args).toMatchObject({
      type: "array",
    });
    expect(tools.get("agboss_test")?.inputSchema.properties.vcr).toMatchObject({
      type: "string",
      enum: ["replay", "record", "auto", "record-stale", "update-missing"],
    });
  });

  it("AC6: parity — every command that is no daemon, no terminal session and no key touch is a tool, nothing else is", () => {
    const expected = Object.entries(COMMANDS)
      .flatMap(([name, spec]) =>
        spec.subcommands === undefined
          ? [[name, spec] as const]
          : Object.entries(spec.subcommands).map(
              ([sub, leaf]) => [`${name} ${sub}`, leaf] as const,
            ),
      )
      .filter(
        ([name, leaf]) =>
          leaf.interactive !== "tty-required" &&
          leaf.humanOnly !== true &&
          !["dev", "studio", "mcp-cli", "eval ui", "hub ui", "chat", "executions watch"].includes(
            name,
          ),
      )
      .map(([name]) => `agboss_${name.replaceAll(" ", "_").replaceAll("-", "_")}`);

    expect(
      toolEntriesOf(COMMANDS)
        .map((one) => one.tool.name)
        .sort(),
    ).toEqual(expected.sort());
  });

  it("AC6: --read-only lists only the commands that change nothing", async () => {
    const { replies } = await talk([request(1, "tools/list")], { readOnly: true });
    const tools = (replies[0]?.result?.tools ?? []) as {
      name: string;
      annotations: { readOnlyHint: boolean };
    }[];
    const names = tools.map((one) => one.name);

    expect(tools.length).toBeGreaterThan(5);
    // `test` stays, with replay only (see mcp-cli-security.test.ts): every other tool is read-only
    expect(
      tools
        .filter((one) => one.name !== "agboss_test")
        .every((one) => one.annotations.readOnlyHint),
    ).toBe(true);
    expect(names).toContain("agboss_explain");
    expect(names).not.toContain("agboss_check");
    expect(names).not.toContain("agboss_rename");
    expect(names).not.toContain("agboss_remove");
    expect(toolSchemasOf(COMMANDS, { readOnly: true })).toHaveLength(tools.length);
    const call = await talk([request(1, "tools/call", { name: "agboss_rename", arguments: {} })], {
      readOnly: true,
    });
    expect(call.replies[0]?.error?.code).toBe(-32602);
  });
});

describe("AC6: agboss mcp-cli tools/call", () => {
  it("AC6: runs the command in this process and returns its envelope, with positionals and options", async () => {
    const { replies, stderr } = await talk([
      request(1, "tools/call", {
        name: "agboss_explain",
        arguments: { args: ["usage.unknown-command"] },
      }),
    ]);

    const result = replies[0]?.result as {
      isError: boolean;
      structuredContent: { schema: number; ok: boolean; command: string; result: { code: string } };
      content: { type: string; text: string }[];
    };
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      schema: 1,
      ok: true,
      command: "explain",
      result: { code: "usage.unknown-command" },
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
    expect(stderr).toBe("");
  });

  it("AC6: a failing command is isError with its envelope's error, not a protocol error", async () => {
    const { replies } = await talk([
      request(1, "tools/call", { name: "agboss_explain", arguments: { args: ["no.such.code"] } }),
    ]);

    const result = replies[0]?.result as {
      isError: boolean;
      structuredContent: { error: { code: string; exitCode: number } };
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      code: "usage.unknown-code",
      exitCode: 2,
    });
  });

  it("AC6: an argument that does not fit the schema is invalid params (-32602) and the command does not run", async () => {
    const run = vi.fn(() => Promise.resolve(0));
    const { replies } = await talk(
      [
        request(1, "tools/call", { name: "agboss_explain", arguments: { nope: 1 } }),
        request(2, "tools/call", { name: "agboss_explain", arguments: { args: ["--json"] } }),
        request(3, "tools/call", { name: "agboss_check", arguments: { application: 5 } }),
        request(4, "tools/call", { name: "agboss_nope", arguments: {} }),
      ],
      { run },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([-32602, -32602, -32602, -32602]);
    expect(run).not.toHaveBeenCalled();
  });

  it("AC6: options become --name=value (no shell, nothing to escape), booleans bare, lists repeated, positionals after --", async () => {
    const seen: string[][] = [];
    const run = (argv: readonly string[], io: CliIo): Promise<number> => {
      seen.push([...argv]);
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };

    await talk(
      [
        request(1, "tools/call", {
          name: "agboss_rename",
          arguments: {
            application: 'a b "c" $(x)',
            "dry-run": true,
            yes: false,
            args: ["old", "new"],
          },
        }),
        request(2, "tools/call", { name: "agboss_eval_run", arguments: { suite: "s", runs: "2" } }),
      ],
      { run },
    );

    expect(seen[0]).toEqual([
      "rename",
      "--dry-run",
      '--application=a b "c" $(x)',
      "--json",
      "--quiet",
      "--",
      "old",
      "new",
    ]);
    expect(seen[1]?.slice(0, 3)).toEqual(["eval", "run", "--suite=s"]);
  });

  it("AC6: stray stdout and console output of a command goes to stderr; stdout keeps only JSON-RPC lines", async () => {
    const run = (argv: readonly string[], io: CliIo): Promise<number> => {
      // a console built on the process's stdout writes through the stream's `write` at call time, like the global one
      new Console(process.stdout).log("noise from console.log");
      process.stdout.write("noise from stdout.write\n");
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };
    const stderrWrites: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      stderrWrites.push(chunk);
      return true;
    }) as typeof process.stderr.write);
    const stdoutBefore: unknown = Reflect.get(process.stdout, "write");
    try {
      const { replies, stdout } = await talk(
        [request(1, "tools/call", { name: "agboss_explain", arguments: {} }), request(2, "ping")],
        { run },
      );

      expect(replies.map((one) => one.id).sort()).toEqual([1, 2]);
      expect(stdout.split("\n").filter((line) => line !== "")).toHaveLength(2);
      expect(stdout).not.toContain("noise");
      expect(stderrWrites.join("")).toContain("noise from console.log");
      expect(stderrWrites.join("")).toContain("noise from stdout.write");
      expect(Reflect.get(process.stdout, "write")).toBe(stdoutBefore);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("AC6: a command that writes no envelope, and a cwd that is no folder, are an isError envelope", async () => {
    const silent = (): Promise<number> => Promise.resolve(3);
    const { replies } = await talk(
      [
        request(1, "tools/call", { name: "agboss_explain", arguments: {} }),
        request(2, "tools/call", {
          name: "agboss_explain",
          arguments: { cwd: "no/such/folder/ever" },
        }),
      ],
      { run: silent },
    );

    const [first, second] = [1, 2].map(
      (id) =>
        replies.find((one) => one.id === id)?.result as {
          isError: boolean;
          structuredContent: { error: { code: string } };
        },
    );
    expect(first?.isError).toBe(true);
    expect(first?.structuredContent.error.code).toBe("mcp-cli.no-envelope");
    expect(second?.structuredContent.error.code).toBe("mcp-cli.cwd-not-found");
  });
});

describe("AC6: agboss mcp-cli the command", () => {
  it("AC6: --remote needs a token (#1626); --json changes nothing (stdout is protocol)", async () => {
    const remote = await agboss(["mcp-cli", "--remote", "https://example.test"]);
    const json = await agboss(["mcp-cli", "--json"]);

    expect(remote.code).toBe(2);
    expect(remote.stderr).toContain("no token");
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      error: { code: "mcp-cli.no-stdin" },
    });
  });
});
