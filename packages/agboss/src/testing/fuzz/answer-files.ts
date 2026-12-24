import { fieldsOf } from "../../dto/metadata.js";
import { hasFileAtAnyDepth, isFileDto } from "../../dto/standard/file.js";
import type { DtoClass, FieldSpec } from "../../dto/types.js";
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

/** The DTO a field holds, one or a list of them, when a file sits in it. */
function fileHolderOf({ element }: FieldSpec): DtoClass | undefined {
  return element?.kind === "dto" && hasFileAtAnyDepth(element.dto) ? element.dto : undefined;
}

/** Whether a value of `dto` can go without a file: each one it holds is optional, or in a list. */
const canLackFiles = (dto: DtoClass): boolean =>
  !isFileDto(dto) &&
  fieldsOf(dto).every((field) => {
    const holder = fileHolderOf(field);
    return (
      holder === undefined || field.optional || field.kind === "list-of" || canLackFiles(holder)
    );
  });

/** `held`, the value of `field`, without files: an optional one is left out first, whatever its list must hold. */
function fieldWithoutFiles(field: FieldSpec, holder: DtoClass, held: unknown): unknown {
  if (field.optional) return undefined;
  if (field.kind !== "list-of") return withoutFiles(holder, held as object);
  const items = canLackFiles(holder) ? (held as readonly object[]) : [];
  return items.map((item) => withoutFiles(holder, item));
}

/** `value` without the files it need not hold: what an agent that was shown none can answer. */
function withoutFiles(dto: DtoClass, value: object): object {
  const given: Record<string, unknown> = { ...value };
  for (const field of fieldsOf(dto)) {
    const holder = fileHolderOf(field);
    if (holder !== undefined)
      given[field.name] = fieldWithoutFiles(field, holder, given[field.name]);
  }
  return given;
}

/** `value`, an answer of `dto`, as the model that got `request` gives it: each file is the first it was shown. */
export function pickedAnswerOf(dto: DtoClass, value: object, request: unknown): object {
  const isShown = FIRST_FILE.test(JSON.stringify(request));
  const given = isShown ? value : withoutFiles(dto, value);
  return mapFileFields(dto, given, () => ({ file: 1 })) as object;
}
