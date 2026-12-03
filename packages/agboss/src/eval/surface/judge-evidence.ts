import { dirname, resolve } from "node:path";
import { isDeclarativeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import { promptPiecesOf } from "../../components/prompt-source.js";
import { dtoSchemaHashOf } from "../../flow/runtime/join-keys.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { promptIdentityDigest } from "../../trust/digests.js";

/**
 * A declarative judge's prompt identity as far as the judge alone says it (#1466): the criterion's files
 * read and its texts, the variable slots they name, and the DTO the model answers as. The rendered
 * prompt is the template until the workflow's `promptVariables` are resolved here (TODO #1466 follow-up
 * with #871's judge manifest: a judge is rendered in the context of the workflow it runs in).
 */
export function judgeEvidenceOf(
  record: Pick<JudgeRecord, "prompt" | "source" | "output">,
  read: (path: string) => string,
): { readonly promptIdentityDigest: string } | undefined {
  if (!isDeclarativeJudge(record)) return undefined;
  const texts = promptPiecesOf(record.prompt).map((piece) =>
    piece.kind === "file" ? read(resolve(dirname(record.source ?? "."), piece.path)) : piece.text,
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
      renderedPromptDigest: template,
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
