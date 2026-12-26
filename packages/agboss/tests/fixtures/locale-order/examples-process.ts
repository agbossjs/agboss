/**
 * Prints `snapshotHash` and each workflow's `configHash` for an example application under the
 * process locale (#1757). Imports the built `@agboss/core/internal` so decorator symbols match the
 * example's `@agboss/core` import.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applicationOf, describedDataOf } from "../../../dist/internal.js";

const [, , relativeFile = "", exportName = ""] = process.argv;
const target = path.resolve(import.meta.dirname, relativeFile);
const loaded = (await import(pathToFileURL(target).href)) as Readonly<Record<string, unknown>>;
const appClass = loaded[exportName];
if (typeof appClass !== "function") {
  throw new Error(`Export ${exportName} not found in ${target}`);
}

const assembled = await applicationOf(appClass as never);
const data = describedDataOf(assembled, "base");
const { locale } = new Intl.Collator().resolvedOptions();
const configHashes = Object.fromEntries(data.workflows.map((one) => [one.name, one.configHash]));

process.stdout.write(
  `\n${JSON.stringify({ locale, snapshotHash: data.snapshotHash, configHashes })}\n`,
);
