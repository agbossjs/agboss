import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { flagOption, textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";

/**
 * Where a remote operator's token comes from (#1626): `AGBOSS_REMOTE_TOKEN` (or the variable `--token-env` names), a
 * file only its owner may read (`--token-file`), or stdin (`--token-stdin`). Never an argument of the command: a value
 * on the command line is in `ps` and the shell's history. A token is never printed, never put in an error.
 */

const DEFAULT_VARIABLE = "AGBOSS_REMOTE_TOKEN";
/** The longest token read: a JWT is held to 16 KB by the server too. */
const MAX_TOKEN_BYTES = 16 * 1024;
const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/u;

const refusal = (code: string, message: string, hint?: string): CliError =>
  new CliError("usage", code, message, hint === undefined ? {} : { hint });

/** The bytes of the open descriptor up to the bound plus one; a longer input is refused by the caller. */
function readBounded(fd: number): string {
  const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
  let size = 0;
  for (;;) {
    const read = readSync(fd, buffer, size, buffer.length - size, null);
    if (read === 0 || size + read > MAX_TOKEN_BYTES) return buffer.toString("utf8", 0, size + read);
    size += read;
  }
}

/** A token file: a regular file, readable by its owner alone (POSIX). Opened once, checked on the descriptor. */
function fromFile(context: CommandContext, path: string): string {
  const fd = openSync(resolve(context.io.cwd, path), "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw refusal("remote.token-file-unsafe", "--token-file is not a regular file");
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
      throw refusal(
        "remote.token-file-unsafe",
        "--token-file is readable by others than its owner",
        "chmod 600 the file",
      );
    return readBounded(fd);
  } finally {
    closeSync(fd);
  }
}

/** All of stdin, up to the bound. */
async function fromStdin(context: CommandContext): Promise<string> {
  const stdin = context.io.stdin;
  if (stdin === undefined)
    throw refusal("remote.token-missing", "--token-stdin has no stdin to read");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin as AsyncIterable<Buffer | string>) {
    // a copy also of a Buffer: the stream may write into its own again before the chunks are joined
    const bytes = Buffer.from(chunk);
    const keep = bytes.subarray(0, MAX_TOKEN_BYTES + 1 - size);
    chunks.push(keep);
    size += keep.length;
    if (size > MAX_TOKEN_BYTES) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The bearer token of the remote the command talks to; the usage error that says where to put it, naming nothing of any value. */
export async function remoteTokenOf(context: CommandContext): Promise<string> {
  const file = textOption(context.values, "token-file");
  const isStdin = flagOption(context.values, "token-stdin");
  const variable = textOption(context.values, "token-env");
  if ([file !== undefined, isStdin, variable !== undefined].filter(Boolean).length > 1)
    throw refusal(
      "remote.token-ambiguous",
      "name one of --token-env, --token-file and --token-stdin",
    );
  const name = variable ?? DEFAULT_VARIABLE;
  const raw =
    file !== undefined
      ? fromFile(context, file)
      : isStdin
        ? await fromStdin(context)
        : trustedEnvOf(context.io)[name];
  const token = raw?.trim() ?? "";
  if (token === "")
    throw refusal(
      "remote.token-missing",
      "no token: set AGBOSS_REMOTE_TOKEN (or the variable --token-env names), or pass --token-file or --token-stdin",
    );
  if (token.length > MAX_TOKEN_BYTES || !TOKEN.test(token))
    throw refusal(
      "remote.token-invalid",
      "the token is not a bearer token (printable characters, no spaces)",
    );
  return token;
}
