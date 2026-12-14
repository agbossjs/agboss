// #1587: the ESLint of tests/helpers/lint.ts, run on this worker thread so the typed lint's synchronous program build
// (one block of 5 s on a laptop, 72-113 s on a loaded CI runner) holds this thread, never the vitest fork's event loop.
import { parentPort } from "node:worker_threads";
import { ESLint } from "eslint";

/** The messages of the one file a request lints: `code` as `filePath`, or the file `file` from disk. */
async function lint({ cwd, ignore, code, filePath, file }) {
  const eslint = new ESLint(ignore === undefined ? { cwd } : { cwd, ignore });
  const [result] =
    code === undefined ? await eslint.lintFiles([file]) : await eslint.lintText(code, { filePath });
  return result?.messages ?? [];
}

parentPort.on("message", async ({ id, request }) => {
  try {
    parentPort.postMessage({ id, messages: await lint(request) });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
