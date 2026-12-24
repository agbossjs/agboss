/**
 * #1625 AC6, the security review of the mcp-cli server: what a tool call may reach is bounded by the
 * server's root (cwd, path options, positionals), its environment is a fresh copy per call, and a tool's labels
 * tell the truth for every argument combination (`agboss_test --vcr record` writes cassettes and spends money).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "../../src/cli/context.js";
import { talk, request } from "./talk.js";

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-sec-")));
  root = join(base, "root");
  outside = join(base, "outside");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(root, "link"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const call = (id: number, name: string, args: Record<string, unknown>) =>
  request(id, "tools/call", { name, arguments: args });

const recordingRun =
  (seen: { argv: string[]; io: CliIo }[]) => (argv: readonly string[], io: CliIo) => {
    seen.push({ argv: [...argv], io });
    io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
    return Promise.resolve(0);
  };

describe("AC6: the cwd of a call stays inside the server's root", () => {
  it("AC6: ../, an absolute path and a symlink out are invalid params and the command does not run", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const { replies } = await talk(
      [
        call(1, "agboss_check", { cwd: ".." }),
        call(2, "agboss_check", { cwd: outside }),
        call(3, "agboss_check", { cwd: "link" }),
        call(4, "agboss_check", { cwd: "sub/../../outside" }),
        call(5, "agboss_check", { cwd: "link/new" }),
      ],
      { cwd: root, run: recordingRun(seen) },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([-32602, -32602, -32602, -32602, -32602]);
    expect(seen).toHaveLength(0);
  });

  it("AC6: a folder inside the root, and the root itself, run", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const { replies } = await talk(
      [
        call(1, "agboss_check", { cwd: "sub" }),
        call(2, "agboss_check", { cwd: root }),
        call(3, "agboss_check", {}),
      ],
      { cwd: root, run: recordingRun(seen) },
    );

    expect(replies.map((one) => one.error)).toEqual([undefined, undefined, undefined]);
    expect(seen.map((one) => one.io.cwd)).toEqual([join(root, "sub"), root, root]);
  });
});

describe("AC6: path options and positionals do not leave the root", () => {
  it("AC6: a path option that resolves outside the call's cwd is invalid params", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const { replies } = await talk(
      [
        call(1, "agboss_check", { application: "../outside/app.ts" }),
        call(2, "agboss_check", { application: join(outside, "app.ts") }),
        call(3, "agboss_check", { application: "link/app.ts" }),
        call(4, "agboss_check", { application: "src/app.ts" }),
      ],
      { cwd: root, run: recordingRun(seen) },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([-32602, -32602, -32602, undefined]);
    expect(seen).toHaveLength(1);
  });

  it("AC6: a positional that is an absolute path, a home path or climbs out is invalid params", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const { replies } = await talk(
      [
        call(1, "agboss_inspect", { args: ["/etc/passwd"] }),
        call(2, "agboss_inspect", { args: ["../outside/x.ts"] }),
        call(3, "agboss_inspect", { args: ["~/.ssh/id_rsa"] }),
        call(4, "agboss_inspect", { args: ["src/a.ts"] }),
        call(5, "agboss_inspect", { args: ["refund-tool"] }),
      ],
      { cwd: root, run: recordingRun(seen) },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([
      -32602,
      -32602,
      -32602,
      undefined,
      undefined,
    ]);
  });

  it("AC6: an option value that starts with a dash stays a value of its option: --name=value", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    await talk([call(1, "agboss_check", { profile: "--json=false", application: "--help" })], {
      cwd: root,
      run: recordingRun(seen),
    });

    expect(seen[0]?.argv).toEqual(
      expect.arrayContaining(["--profile=--json=false", "--application=--help"]),
    );
  });
});

describe("AC6: the environment of a call is a fresh copy of the trusted one", () => {
  it("AC6: what one call's .env adds is in no later call, in the server's env nor in its trusted env", async () => {
    const trusted: NodeJS.ProcessEnv = { HOME: "/h" };
    const seen: NodeJS.ProcessEnv[][] = [];
    const run = (argv: readonly string[], io: CliIo): Promise<number> => {
      seen.push([{ ...io.env }, { ...io.trustedEnv }]);
      io.env.LEAK = "from .env";
      if (io.trustedEnv !== undefined) io.trustedEnv.LEAK_TRUSTED = "x";
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };

    await talk(
      [call(1, "agboss_explain", {}), call(2, "agboss_explain", {})],
      { cwd: root, run },
      [],
      trusted,
    );

    expect(seen[0]).toEqual([{ HOME: "/h" }, { HOME: "/h" }]);
    expect(seen[1]).toEqual([{ HOME: "/h" }, { HOME: "/h" }]);
    expect(trusted).toEqual({ HOME: "/h" });
  });

  it("AC6: a variable the process gains after startup is not seen by a call (the snapshot is taken once)", async () => {
    const live: NodeJS.ProcessEnv = { A: "1" };
    const seen: NodeJS.ProcessEnv[] = [];
    const run = (argv: readonly string[], io: CliIo): Promise<number> => {
      seen.push({ ...io.env });
      live.B = "2";
      io.stdout.write(JSON.stringify({ schema: 1, ok: true, command: "x", warnings: [] }));
      return Promise.resolve(0);
    };

    await talk(
      [call(1, "agboss_explain", {}), call(2, "agboss_explain", {})],
      { cwd: root, run },
      [],
      live,
    );

    expect(seen).toEqual([{ A: "1" }, { A: "1" }]);
  });
});

describe("AC6: a tool says what its positionals may be", () => {
  it("AC6: the args property names the refusal of absolute, ~ and .. paths", async () => {
    const { replies } = await talk([request(1, "tools/list")]);
    const tools = (replies[0]?.result?.tools ?? []) as {
      name: string;
      inputSchema: { properties: { args?: { description: string } } };
    }[];

    expect(
      tools.find((one) => one.name === "agboss_inspect")?.inputSchema.properties.args?.description,
    ).toContain("is refused");
  });
});

describe("AC6: the labels of agboss_test tell the truth for every argument", () => {
  const toolOf = async (readOnly: boolean) => {
    const { replies } = await talk([request(1, "tools/list")], { readOnly });
    const tools = (replies[0]?.result?.tools ?? []) as {
      name: string;
      inputSchema: { properties: Record<string, { enum?: string[] }> };
      annotations: Record<string, boolean>;
    }[];
    return tools.find((one) => one.name === "agboss_test");
  };

  it("AC6: the tool is not labelled read-only or closed-world: it can write cassettes and call models", async () => {
    const tool = await toolOf(false);

    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("AC6: in --read-only the tool offers vcr replay only and no vcr-node", async () => {
    const tool = await toolOf(true);

    expect(tool?.inputSchema.properties.vcr?.enum).toEqual(["replay"]);
    expect(tool?.inputSchema.properties).not.toHaveProperty("vcr-node");
  });

  it("AC6: in --read-only a call with any other vcr value or a vcr-node is invalid params and runs nothing", async () => {
    const run = vi.fn(() => Promise.resolve(0));
    const { replies } = await talk(
      [
        call(1, "agboss_test", { vcr: "record" }),
        call(2, "agboss_test", { vcr: "record-stale" }),
        call(6, "agboss_test", { vcr: "auto" }),
        call(3, "agboss_test", { vcr: "update-missing" }),
        call(4, "agboss_test", { "vcr-node": "refund-agent" }),
        call(5, "agboss_test", { vcr: "replay", "vcr-node": "refund-agent" }),
      ],
      { cwd: root, readOnly: true, run },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([
      -32602, -32602, -32602, -32602, -32602, -32602,
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it("AC6: in --read-only vcr replay and no vcr run; outside it every vcr value runs", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const readOnly = await talk(
      [call(1, "agboss_test", { vcr: "replay" }), call(2, "agboss_test", {})],
      {
        cwd: root,
        readOnly: true,
        run: recordingRun(seen),
      },
    );
    const open = await talk([call(1, "agboss_test", { vcr: "record" })], {
      cwd: root,
      run: recordingRun(seen),
    });

    expect(readOnly.replies.map((one) => one.error)).toEqual([undefined, undefined]);
    expect(open.replies[0]?.error).toBeUndefined();
    expect(seen).toHaveLength(3);
  });
});

describe("AC6: a read-only server makes no proof of an application: fuzz and chaos run its own code, unmocked", () => {
  const run = (ran: string[][]) => (argv: readonly string[]) => {
    ran.push([...argv]);
    return Promise.resolve(0);
  };

  it("AC6: --read-only does not offer fuzz or chaos; an open server does", async () => {
    const offered = async (readOnly: boolean): Promise<string[]> => {
      const { replies } = await talk([request(1, "tools/list")], { readOnly });
      const { tools } = replies[0]?.result as {
        tools: { name: string; inputSchema: { properties: object } }[];
      };
      const test = tools.find((one) => one.name === "agboss_test");
      return Object.keys(test?.inputSchema.properties ?? {}).filter((name) =>
        ["fuzz", "chaos"].includes(name),
      );
    };

    expect(await offered(true)).toEqual([]);
    expect(await offered(false)).toEqual(["fuzz", "chaos"]);
  });

  it("AC6: in --read-only a call with fuzz or chaos, whatever its value, is invalid params and runs nothing; an open server runs it", async () => {
    const refused: string[][] = [];
    const ran: string[][] = [];
    const calls = [
      call(1, "agboss_test", { args: ["pay-workflow"], fuzz: true }),
      call(2, "agboss_test", { args: ["pay-workflow"], chaos: true }),
      call(3, "agboss_test", { vcr: "replay", fuzz: true, chaos: true }),
      call(4, "agboss_test", { chaos: false }),
    ];

    const readOnly = await talk(calls, { cwd: root, readOnly: true, run: run(refused) });
    await talk(calls, { cwd: root, run: run(ran) });

    expect(readOnly.replies.map((one) => one.error?.code)).toEqual([
      -32602, -32602, -32602, -32602,
    ]);
    expect(refused).toEqual([]);
    expect(ran).toHaveLength(4);
  });
});

describe("AC6: a read-only server never lets a call decide the cassette mode", () => {
  it("AC6: a call with no vcr runs replay: --vcr=replay, AGBOSS_VCR_MODE=replay and no AGBOSS_VCR_TARGETS", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    const trusted = {
      AGBOSS_VCR_MODE: "record",
      AGBOSS_VCR_TARGETS: "refund-agent",
      AGBOSS_FUZZ: "1",
      AGBOSS_CHAOS: "1",
      HOME: "/h",
    };

    await talk(
      [call(1, "agboss_test", {}), call(2, "agboss_test", { vcr: "replay" })],
      { cwd: root, readOnly: true, run: recordingRun(seen) },
      [],
      trusted,
    );

    expect(seen).toHaveLength(2);
    for (const one of seen) {
      expect(one.argv.filter((word) => word.startsWith("--vcr"))).toEqual(["--vcr=replay"]);
      // CI: the runner writes no snapshot that is missing
      expect(one.io.env).toMatchObject({ AGBOSS_VCR_MODE: "replay", HOME: "/h", CI: "1" });
      expect(one.io.env).not.toHaveProperty("AGBOSS_VCR_TARGETS");
      expect(one.io.trustedEnv).not.toHaveProperty("AGBOSS_VCR_TARGETS");
      // the project's own gated suites: a read-only call switches none on through the server's environment
      for (const flag of ["AGBOSS_FUZZ", "AGBOSS_CHAOS"]) {
        expect(one.io.env).not.toHaveProperty(flag);
        expect(one.io.trustedEnv).not.toHaveProperty(flag);
      }
    }
    expect(trusted.AGBOSS_VCR_TARGETS).toBe("refund-agent");
  });

  it.each([true, false])(
    "#1626: a call never sees the control plane the server's environment names, nor its token (readOnly: %s)",
    async (readOnly) => {
      const seen: { argv: string[]; io: CliIo }[] = [];
      const remote = {
        AGBOSS_REMOTE_URL: "https://control.example",
        AGBOSS_REMOTE_TOKEN: "operator-token-0123456789-0123456789",
      };

      await talk(
        [call(1, "agboss_health", {}), call(2, "agboss_test", {})],
        { cwd: root, readOnly, run: recordingRun(seen) },
        [],
        { ...remote, HOME: "/h" },
      );

      expect(seen).toHaveLength(2);
      for (const { io } of seen)
        for (const name of Object.keys(remote)) {
          expect(io.env).not.toHaveProperty(name);
          expect(io.trustedEnv).not.toHaveProperty(name);
        }
    },
  );

  it("AC6: a server that is not read-only passes what the call says and sets nothing", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];

    await talk([call(1, "agboss_test", {}), call(2, "agboss_test", { vcr: "record" })], {
      cwd: root,
      run: recordingRun(seen),
    });

    expect(seen[0]?.argv.some((word) => word.startsWith("--vcr"))).toBe(false);
    expect(seen[1]?.argv).toContain("--vcr=record");
    expect(seen[0]?.io.env).not.toHaveProperty("AGBOSS_VCR_MODE");
  });
});

describe("AC6: a positional that is a symlink out of the root is refused", () => {
  it("AC6: a path that exists, or is written as one, is resolved with its symlinks and must be inside", async () => {
    const seen: { argv: string[]; io: CliIo }[] = [];
    writeFileSync(join(outside, "secret.txt"), "x");
    writeFileSync(join(root, "sub", "ok.txt"), "x");

    const { replies } = await talk(
      [
        call(1, "agboss_inspect", { args: ["link"] }),
        call(2, "agboss_inspect", { args: ["link/secret.txt"] }),
        call(3, "agboss_inspect", { args: ["sub/ok.txt"] }),
        call(4, "agboss_inspect", { args: ["refund-tool"] }),
      ],
      { cwd: root, run: recordingRun(seen) },
    );

    expect(replies.map((one) => one.error?.code)).toEqual([-32602, -32602, undefined, undefined]);
    expect(seen).toHaveLength(2);
  });
});
