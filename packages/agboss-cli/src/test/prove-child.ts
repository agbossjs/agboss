import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerTypeScript } from "@agboss/core/internal";
import { refusalOf } from "./proof-failures.js";
import { prove, type ProofRequest } from "./prove.js";
import type { ProofAnswer } from "./run-proofs.js";
import { sealProcess } from "./seal.js";
import type { SealedError } from "./sealed-error.js";

/**
 * The entry of the process the proofs run in (#1625): the request is its first argument, the file it answers in its
 * second. It is sealed before a line of the project runs. What the project's code prints goes to the parent's stderr; a
 * refusal (the application does not load, the workflow is not run by it) is answered too, never told by an exit code alone.
 */

const [request = "", file = ""] = process.argv.slice(2);

// the command is gone, however it ended: nothing waits for the answer
process.once("disconnect", () => process.exit(1));

/** Starts the TypeScript loader's compiler, a worker and a process of its own: once sealed, none can be started. */
async function startLoader(): Promise<void> {
  await registerTypeScript();
  const first = join(tmpdir(), "first.ts");
  writeFileSync(first, "export const first: number = 1;\n");
  await import(pathToFileURL(first).href);
}

const attempts: SealedError[] = [];

const answered = (answer: ProofAnswer): never => {
  writeFileSync(file, JSON.stringify(answer));
  // a socket or a timer the project's code left open does not keep the command waiting
  process.exit(0);
};
const refused = (thrown: unknown): never => answered({ refused: refusalOf(thrown, attempts) });

await startLoader();
sealProcess((refusal) => attempts.push(refusal));
// a refusal nobody listens for (a client with no `error` handler) ends the run, told as what it is
process.on("uncaughtException", refused);
process.on("unhandledRejection", refused);

answered(
  await prove(JSON.parse(request) as ProofRequest, { attempts }).then(
    (proved): ProofAnswer => ({ proved }),
    refused,
  ),
);
