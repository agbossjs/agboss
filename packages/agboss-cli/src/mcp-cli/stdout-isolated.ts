/** The property of the process's stdout that every write goes through. */
const STDOUT_WRITE = "write";

/**
 * Runs `body` with every write to the process's stdout sent to stderr (`console.log` writes there too: Node's console
 * calls the stream's `write`); whatever happens, the original is put back. Two of them never overlap: a call that runs in
 * the server's process runs alone there, one in a process of its own has its own stdout.
 */
export async function withStdoutIsolated<T>(body: () => Promise<T>): Promise<T> {
  const original: unknown = Reflect.get(process.stdout, STDOUT_WRITE);
  Reflect.set(process.stdout, STDOUT_WRITE, (chunk: string | Uint8Array): boolean =>
    process.stderr.write(chunk),
  );
  try {
    return await body();
  } finally {
    Reflect.set(process.stdout, STDOUT_WRITE, original);
  }
}
