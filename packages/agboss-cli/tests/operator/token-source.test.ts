/**
 * Unit tests for `remoteTokenOf` (`src/operator/token-source.ts`): env, file (permissions, non-regular
 * file, descriptor close, bounded read), stdin (missing, buffer/string chunks, oversize refusal without
 * silent truncation), ambiguity, missing token, and invalid characters/length.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";

const closedFds: number[] = [];
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    closeSync: (fd: number) => {
      closedFds.push(fd);
      actual.closeSync(fd);
    },
  };
});

import { remoteTokenOf } from "../../src/operator/token-source.js";

const MAX_TOKEN_BYTES = 16 * 1024;
const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-token-source-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ctxOf = (
  values: OptionValues = {},
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdin?: Readable;
  } = {},
): CommandContext => ({
  command: "holds list",
  values,
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    env: options.env ?? {},
    cwd: options.cwd ?? process.cwd(),
    stdinIsTTY: false,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
  },
  say: () => undefined,
  warn: () => undefined,
});

const refusalOf = async (
  context: CommandContext,
): Promise<{ readonly code: string; readonly message: string; readonly hint?: string }> => {
  try {
    await remoteTokenOf(context);
  } catch (error) {
    if (error instanceof CliError) {
      return {
        code: error.code,
        message: error.message,
        ...(error.advice.hint === undefined ? {} : { hint: error.advice.hint }),
      };
    }
    throw error;
  }
  throw new Error("expected a CliError");
};

describe("remoteTokenOf", () => {
  it("reads from AGBOSS_REMOTE_TOKEN by default and trims whitespace, or from --token-env", async () => {
    expect(
      await remoteTokenOf(ctxOf({}, { env: { AGBOSS_REMOTE_TOKEN: "  abc.def_123  \n" } })),
    ).toBe("abc.def_123");
    expect(
      await remoteTokenOf(ctxOf({ "token-env": "OPS_TOKEN" }, { env: { OPS_TOKEN: "tok+1/2=" } })),
    ).toBe("tok+1/2=");
  });

  it("refuses more than one token source with remote.token-ambiguous", async () => {
    expect(await refusalOf(ctxOf({ "token-file": "a", "token-stdin": true }))).toMatchObject({
      code: "remote.token-ambiguous",
      message: "name one of --token-env, --token-file and --token-stdin",
    });
    expect(await refusalOf(ctxOf({ "token-file": "a", "token-env": "OPS_TOKEN" }))).toMatchObject({
      code: "remote.token-ambiguous",
    });
    expect(await refusalOf(ctxOf({ "token-stdin": true, "token-env": "OPS_TOKEN" }))).toMatchObject(
      { code: "remote.token-ambiguous" },
    );
  });

  it("refuses a missing or blank token with remote.token-missing", async () => {
    expect(await refusalOf(ctxOf())).toEqual({
      code: "remote.token-missing",
      message:
        "no token: set AGBOSS_REMOTE_TOKEN (or the variable --token-env names), or pass --token-file or --token-stdin",
    });
    expect(await refusalOf(ctxOf({}, { env: { AGBOSS_REMOTE_TOKEN: "   \n" } }))).toMatchObject({
      code: "remote.token-missing",
    });
  });

  it("refuses tokens with spaces/bad chars or longer than 16 KB", async () => {
    expect(await refusalOf(ctxOf({}, { env: { AGBOSS_REMOTE_TOKEN: "bad token" } }))).toEqual({
      code: "remote.token-invalid",
      message: "the token is not a bearer token (printable characters, no spaces)",
    });
    const exact = "a".repeat(MAX_TOKEN_BYTES);
    expect(await remoteTokenOf(ctxOf({}, { env: { AGBOSS_REMOTE_TOKEN: exact } }))).toBe(exact);
    expect(await refusalOf(ctxOf({}, { env: { AGBOSS_REMOTE_TOKEN: `${exact}a` } }))).toMatchObject(
      { code: "remote.token-invalid" },
    );
  });

  it("reads a private regular --token-file, checks size bounds, and closes the descriptor", async () => {
    const dir = tempDir();
    const file = join(dir, "tok");
    const exact = "x".repeat(MAX_TOKEN_BYTES);
    writeFileSync(file, `${exact}\n`, { mode: 0o600 });
    closedFds.length = 0;

    expect(await remoteTokenOf(ctxOf({ "token-file": "tok" }, { cwd: dir }))).toBe(exact);
    writeFileSync(file, `${exact}y`, { mode: 0o600 });
    expect(await refusalOf(ctxOf({ "token-file": file }, { cwd: dir }))).toMatchObject({
      code: "remote.token-invalid",
    });
    expect(closedFds).toHaveLength(2);
  });

  it("refuses a directory or group/world-readable --token-file and still closes the descriptor", async () => {
    const dir = tempDir();
    closedFds.length = 0;
    expect(await refusalOf(ctxOf({ "token-file": dir }, { cwd: dir }))).toEqual({
      code: "remote.token-file-unsafe",
      message: "--token-file is not a regular file",
    });
    const file = join(dir, "open");
    writeFileSync(file, "secret", { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(await refusalOf(ctxOf({ "token-file": file }, { cwd: dir }))).toEqual({
      code: "remote.token-file-unsafe",
      message: "--token-file is readable by others than its owner",
      hint: "chmod 600 the file",
    });
    expect(closedFds).toHaveLength(2);
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      expect(await remoteTokenOf(ctxOf({ "token-file": file }, { cwd: dir }))).toBe("secret");
    } finally {
      if (descriptor !== undefined) Object.defineProperty(process, "platform", descriptor);
    }
  });

  it("reads --token-stdin from string and Buffer chunks and refuses missing stdin", async () => {
    expect(await refusalOf(ctxOf({ "token-stdin": true }))).toEqual({
      code: "remote.token-missing",
      message: "--token-stdin has no stdin to read",
    });
    const stream = Readable.from(["part1.", Buffer.from("part2\n")]);
    expect(await remoteTokenOf(ctxOf({ "token-stdin": true }, { stdin: stream }))).toBe(
      "part1.part2",
    );
    const exact = "z".repeat(MAX_TOKEN_BYTES);
    expect(
      await remoteTokenOf(ctxOf({ "token-stdin": true }, { stdin: Readable.from([exact]) })),
    ).toBe(exact);
  });

  it("refuses an oversized --token-stdin in one chunk or multiple chunks without truncating", async () => {
    const oneChunk = Readable.from(["a".repeat(MAX_TOKEN_BYTES + 1)]);
    expect(await refusalOf(ctxOf({ "token-stdin": true }, { stdin: oneChunk }))).toMatchObject({
      code: "remote.token-invalid",
    });
    const twoChunks = Readable.from(["a".repeat(10_000), "b".repeat(10_000)]);
    expect(await refusalOf(ctxOf({ "token-stdin": true }, { stdin: twoChunks }))).toMatchObject({
      code: "remote.token-invalid",
    });
  });
});
