import { parse } from "yaml";

/** The meaning of a policy file (`gates.yaml`): its parsed value, so a reformatting or a comment is no change (#1466). */
export const policyOfYaml = (text: string): unknown => parse(text, { schema: "core" }) as unknown;
