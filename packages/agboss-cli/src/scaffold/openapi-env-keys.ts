import { secretsOf, type AuthModel } from "./openapi-auth.js";
import type { Names } from "./names.js";
import { awsEnvKeys } from "./openapi-aws.js";
import type { ProjectNeeds } from "./openapi-project.js";

/** One key of the application's `defineEnv`, with the `@agboss/core` import it needs. */
export interface EnvKey {
  readonly key: string;
  readonly source: string;
  readonly import: "env" | "secret";
}

/** The process variables of the secrets: each credential, an OAuth 2 client id, an AWS key id. */
export const secretVariablesOf = (auth: readonly AuthModel[]): string[] =>
  secretsOf(auth).flatMap((a) => [
    a.variable,
    ...(a.oauth === undefined ? [] : [a.oauth.idVariable]),
    ...(a.aws === undefined ? [] : [a.aws.idVariable]),
  ]);

const secretKeyOf = (a: AuthModel): EnvKey => ({
  key: a.key,
  source: `secret(${JSON.stringify(a.variable)})`,
  import: "secret",
});

/** The environment keys the client reads: a secret per credential, the SQLite path of a new storage. */
export function envKeysOf(
  auth: readonly AuthModel[],
  storage: Names | undefined,
  baseUrl: ProjectNeeds["baseUrl"] | undefined,
): EnvKey[] {
  const secrets: EnvKey[] = secretsOf(auth).flatMap((a) => [
    ...(a.aws === undefined ? [secretKeyOf(a)] : awsEnvKeys(a.aws, a)),
    ...(a.oauth === undefined
      ? []
      : [
          {
            key: a.oauth.idKey,
            source: `env(${JSON.stringify(a.oauth.idVariable)})`,
            import: "env" as const,
          },
          {
            key: a.oauth.urlKey,
            source: `env(${JSON.stringify(a.oauth.urlVariable)}, { default: ${JSON.stringify(a.oauth.tokenUrl)} })`,
            import: "env" as const,
          },
        ]),
  ]);
  const url: EnvKey[] =
    baseUrl === undefined
      ? []
      : [
          {
            key: baseUrl.key,
            source: `env(${JSON.stringify(baseUrl.variable)}, { default: ${JSON.stringify(baseUrl.default)} })`,
            import: "env",
          },
        ];
  if (storage === undefined) return [...url, ...secrets];
  const source = `env("AGBOSS_SQLITE_PATH", { default: ".agboss/${storage.kebab}.sqlite" })`;
  return [...url, ...secrets, { key: "sqlitePath", source, import: "env" as const }];
}
