import * as fileDtos from "../dto/standard/file.js";
import * as frameworkDtos from "../dto/standard/framework.js";
import type { DtoClass } from "../dto/types.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { sensitiveFieldsOf } from "../pii/tokenize-use.js";
import type { AssembledApplication } from "./assemble.js";
import { piiDtosOf } from "./application-pii.js";

/**
 * `[pii.secret-required]` for a durable database (#1401): a checkpoint is sealed under the application's
 * PII secret, and what a checkpoint holds is real values — so an application whose rows outlive the process
 * and that has any PII surface (a `@PiiPolicy`, a `@Rag`, a `{ sensitive: PiiAction.* }` field), whatever its
 * action, must name `@DatabaseStorage({ piiSecret })`: restart and takeover then open what another instance
 * sealed. An ephemeral database (`InMemoryDatabaseStorage`, a temporary SQLite file) needs none, nor does a
 * durable one with none of the three surfaces. Names only, never a value.
 */

/** Whether the application's database keeps rows past the process: not the in-memory one, not a temporary file, not `:memory:`. */
const isDurable = (assembled: AssembledApplication): boolean => {
  const driver = assembled.storage?.database?.meta.driver;
  return (
    driver !== undefined &&
    driver.backend !== "in-memory" &&
    driver.settings.isTemporary !== true &&
    driver.settings.path !== ":memory:"
  );
};

/**
 * The DTOs the framework owns (`WorkflowStartTextDto.author`, `FileDto.inline`): their fields are marked
 * `sensitive` for every application, so they are no surface of the project's — else every durable
 * application with a text start would need the secret.
 */
const FRAMEWORK_DTOS: ReadonlySet<unknown> = new Set([
  ...Object.values(frameworkDtos),
  ...Object.values(fileDtos),
]);
const isFrameworkDto = (dto: DtoClass): boolean => FRAMEWORK_DTOS.has(dto);

/** The PII surfaces of the application, by name: its policies, its knowledge bases, its sensitive fields. */
export function piiSurfacesOf(assembled: AssembledApplication): readonly string[] {
  const policies = [
    ...new Set([
      ...assembled.piiPolicies.map((cls) => cls.name),
      ...assembled.workflows.flatMap(
        (workflow) => workflow.pii?.classes.map((cls) => cls.name) ?? [],
      ),
    ]),
  ].map((name) => `policy ${name}`);
  const rags = assembled.workflows
    .filter((workflow) => workflow.knowledgeBases !== undefined)
    .map((workflow) => `@Rag in workflow ${workflow.graph.workflow}`);
  const fields = sensitiveFieldsOf(piiDtosOf(assembled), isFrameworkDto).map(
    (field) => `field ${field}`,
  );
  return [...policies, ...rags, ...fields];
}

/** One violation when a durable database has a PII surface and no `piiSecret`; none otherwise. */
export function piiSecretRequiredViolations(assembled: AssembledApplication): RuleViolation[] {
  const meta = assembled.storage?.database?.meta;
  if (meta === undefined || meta.piiSecret !== undefined || !isDurable(assembled)) return [];
  const surfaces = piiSurfacesOf(assembled);
  return surfaces.length === 0
    ? []
    : [
        violation(
          "pii.secret-required",
          `${assembled.name}: ${surfaces.join(", ")} keep real values in a durable database — name the key that seals them in @DatabaseStorage({ …, piiSecret: secret("AGBOSS_PII_SECRET") })`,
          [assembled.name],
        ),
      ];
}
