import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { ConfigError } from "../core/error-families/config-errors.js";

/**
 * A token file a variable names (#1618): EKS's `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`, IRSA's
 * `AWS_WEB_IDENTITY_TOKEN_FILE`, AKS's `AZURE_FEDERATED_TOKEN_FILE`. Kubernetes projects these as symbolic links,
 * which are followed; what they lead to must be a regular file of at most `MOST_TOKEN_FILE_BYTES` — never a
 * FIFO or a device, which would block the call or feed it without end. Opened without blocking, read once.
 */

/** The largest token file read: a projected token is a JWT of a few kilobytes. */
export const MOST_TOKEN_FILE_BYTES = 64 * 1024;

const refused = (what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: what });

/** The text of the token file at `path`, which `setting` names. */
export async function readTokenFile(path: string, setting: string): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw refused(`${setting} names no file that can be read`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw refused(`${setting} names no regular file`);
    const buffer = Buffer.alloc(MOST_TOKEN_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MOST_TOKEN_FILE_BYTES)
      throw refused(`${setting} names a file of more than ${String(MOST_TOKEN_FILE_BYTES)} bytes`);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}
