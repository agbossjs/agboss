import { writeFileSync } from "node:fs";
import { cliErrorOf } from "../cli/errors.js";
import { prove, type ProofRequest } from "./prove.js";
import type { ProofAnswer } from "./run-proofs.js";

/**
 * The entry of the process the proofs run in (#1625): the request is its first argument, the file it answers in its
 * second. What the project's code prints goes to the parent's stderr; a refusal (the application does not load, the
 * workflow is not run by it) is answered too, never told by an exit code alone.
 */

const [request = "", file = ""] = process.argv.slice(2);

const answer = await prove(JSON.parse(request) as ProofRequest).then(
  (proved): ProofAnswer => ({ proved }),
  (thrown: unknown): ProofAnswer => {
    const { kind, code, message, advice } = cliErrorOf(thrown);
    return { refused: { kind, code, message, advice } };
  },
);
writeFileSync(file, JSON.stringify(answer));
// a socket or a timer the project's code left open does not keep the command waiting
process.exit(0);
