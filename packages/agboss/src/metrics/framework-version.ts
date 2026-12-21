import { frameworkPackageJson } from "../package-json.js";

/** The framework's own version, as its `package.json` says; `unknown` when it names none. */
export const versionOf = (): string => {
  const parsed = frameworkPackageJson();
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? parsed.version
      : undefined;
  return typeof version === "string" ? version : "unknown";
};
