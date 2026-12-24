/** #1617: every code the deployment rules answer is a code of the CLI, with what it means and what to do. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEPLOY_CODES } from "../../src/cli/cli-codes-deploy.js";

const rules = new URL("../../../agboss/src/deploy/", import.meta.url);
const command = ["deploy.ts", "cli/deploy-files.ts"].map(
  (file) => new URL(`../../src/${file}`, import.meta.url),
);

describe("#1617: the codes of agboss deploy", () => {
  it("the catalog has the codes the rules and the command answer, and no other", () => {
    const sources = [
      ...readdirSync(rules).map((file) => readFileSync(new URL(file, rules), "utf8")),
      ...command.map((file) => readFileSync(file, "utf8")),
    ];
    const answered = sources.flatMap((text) =>
      [...text.matchAll(/"(deploy\.[a-z-]+)"/gu)].map((match) => match[1] ?? ""),
    );
    // the fallback of a failure with no problem in it, which no rule answers
    const codes = new Set(answered.filter((code) => code !== "deploy.failed"));

    expect(DEPLOY_CODES.map(({ code }) => code).sort()).toEqual([...codes].sort());
  });

  it("each says what it means and what to do; what is not verified, a path and a kept file are not the language's", () => {
    for (const { code, means, fix } of DEPLOY_CODES) {
      expect(means.length, code).toBeGreaterThan(20);
      expect(fix?.length ?? 0, code).toBeGreaterThan(10);
    }
    expect(
      DEPLOY_CODES.filter(({ kind }) => kind !== "language").map(({ code, kind }) => [code, kind]),
    ).toEqual([
      ["deploy.workload-not-checked", "unverified"],
      ["deploy.pre-stop-not-timed", "unverified"],
      ["deploy.probe-not-checked", "unverified"],
      ["deploy.sqlite-path-unknown", "unverified"],
      ["deploy.role-not-verified", "unverified"],
      ["deploy.replicas-not-verified", "unverified"],
      ["deploy.grace-not-verified", "unverified"],
      ["deploy.wake-query-not-verified", "unverified"],
      ["deploy.workload-not-recognised", "unverified"],
      ["deploy.workload-repeated", "unverified"],
      ["deploy.scale-target-not-verified", "unverified"],
      ["deploy.overrides-not-applied", "unverified"],
      ["deploy.path-not-found", "usage"],
      ["deploy.output-exists", "conflict"],
    ]);
  });
});
