import { parse } from "yaml";
import type { GeneratedFile } from "../../src/deploy/index.js";

/** The generated YAML files, parsed by a YAML library that is not ours, by their path. */
export const manifestDocuments = (
  files: readonly GeneratedFile[],
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    files
      .filter(({ path }) => path.endsWith(".yaml"))
      .map(({ path, content }) => [path, parse(content) as unknown]),
  );
