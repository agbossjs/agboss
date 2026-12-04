import { dirname, resolve } from "node:path";
import { isDeclarativeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import { promptPiecesOf } from "../../components/prompt-source.js";
import { dtoSchemaHashOf } from "../../flow/runtime/join-keys.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { promptIdentityDigest } from "../../trust/digests.js";

/** The folder a judge's `./` files are read from: the one of the file that declares it, the working folder when none is known. */
const directoryOf = (record: Pick<JudgeRecord, "source">): string[] =>
  record.source === undefined ? [] : [dirname(record.source)];

/**
 * A declarative judge's prompt identity (#1466): the criterion's files read and its texts, the variable
 * slots they name, and the DTO the model answers as. `renderedPrompt` is the criterion with the
 * judged workflow's `promptVariables` filled in (#871): a variable's value changing changes the judge's
 * surface. Without one the rendered prompt is the template.
 */
export function judgeEvidenceOf(
  record: Pick<JudgeRecord, "prompt" | "source" | "output">,
  read: (path: string) => string,
  renderedPrompt?: string,
): { readonly promptIdentityDigest: string } | undefined {
  if (!isDeclarativeJudge(record)) return undefined;
  const texts = promptPiecesOf(record.prompt).map((piece) =>
    piece.kind === "file" ? read(resolve(...directoryOf(record), piece.path)) : piece.text,
  );
  const slots = [
    ...new Set(
      texts.flatMap((text) => [...text.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map((one) => one[1])),
    ),
  ].sort();
  const template = canonicalDigest(texts);
  return {
    promptIdentityDigest: promptIdentityDigest({
      templateDigest: template,
      variablesDigest: canonicalDigest(slots),
      renderedPromptDigest:
        renderedPrompt === undefined ? template : canonicalDigest(renderedPrompt),
      schemaHash: schemaHashOf(record.output),
    }),
  };
}

function schemaHashOf(output: unknown): string {
  try {
    return dtoSchemaHashOf(output as never);
  } catch {
    return canonicalDigest(output);
  }
}
