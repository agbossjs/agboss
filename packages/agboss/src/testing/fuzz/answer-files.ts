import type { DtoClass } from "../../dto/types.js";
import { fileFieldsOf } from "../../dto/standard/file.js";
import { mapFileFields } from "../../files/answer-files.js";
import { AnswerFiles } from "../../files/model-files.js";
import type { AssembledWorkflow } from "../../workflow.js";

/**
 * The files of a generated answer (#1873): with `AnswerFiles.SeenInVisit` an agent hands back a file it was shown, by its
 * number, so a scripted model does the same; a generated descriptor would be no answer at all.
 */

/** The agents of `workflows` whose answer names a file by its number, by name. */
export const pickingAgentsOf = (
  workflows: readonly Pick<AssembledWorkflow, "config">[],
): ReadonlySet<string> =>
  new Set(
    workflows.flatMap(({ config }) =>
      Object.entries(config.agents)
        .filter(([, settings]) => settings.files?.answerFiles === AnswerFiles.SeenInVisit)
        .map(([name]) => name),
    ),
  );

/** The heading of the first file a model is shown (`file-pieces.ts`). */
const FIRST_FILE = /, file 1(?: of \d+)?: /u;

/** `value` without the files it need not hold: what an agent that was shown none can answer. */
const withoutFiles = (dto: DtoClass, value: object): object => ({
  ...value,
  ...Object.fromEntries(
    fileFieldsOf(dto)
      .filter((field) => field.isOptional || field.isList)
      .map((field) => [field.name, field.isList ? [] : undefined]),
  ),
});

/** `value`, an answer of `dto`, as the model that got `request` gives it: each file is the first it was shown. */
export function pickedAnswerOf(dto: DtoClass, value: object, request: unknown): object {
  const isShown = FIRST_FILE.test(JSON.stringify(request));
  const given = isShown ? value : withoutFiles(dto, value);
  return mapFileFields(dto, given, () => ({ file: 1 })) as object;
}
