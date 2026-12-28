/** #1664: `agboss build` ends on a certificate that is not the judge's as the build runs it, and tells of a judge nobody certified. */
import { beforeEach, expect, it, vi } from "vitest";
import type { AssembledApplication } from "@agboss/core/internal";
import type { CommandContext } from "../src/cli/context.js";
import { asFixture } from "../../agboss/tests/helpers/as-fixture.js";

const certificateProblemsOf = vi.fn();
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  certificateProblemsOf: (...args: unknown[]) => certificateProblemsOf(...args) as unknown,
}));
const { certificateWarningsOf } = await import("../src/build-certificates.js");

const assembled = asFixture<AssembledApplication>({});
const context = asFixture<CommandContext>({ io: { env: { TONE: "polite" } } });
const problem = (judge: string, refusal: string) => ({ judge, refusal, workflow: "desk-workflow" });

beforeEach(() => certificateProblemsOf.mockReset().mockResolvedValue([]));

it("certificates that fit, or an application without live judges, tell nothing", async () => {
  expect(await certificateWarningsOf(context, assembled, "production")).toEqual([]);
  expect(certificateProblemsOf).toHaveBeenCalledWith(
    assembled,
    { processEnv: { TONE: "polite" } },
    expect.any(Date),
  );
});

it("a judge nobody certified is a warning that names the command", async () => {
  certificateProblemsOf.mockResolvedValue([problem("tone-judge", "no-certificate")]);

  const [warning] = await certificateWarningsOf(context, assembled, "production");

  expect(warning).toContain("tone-judge for desk-workflow (no-certificate)");
  expect(warning).toContain("agboss eval certify");
});

it.each(["other-criteria", "other-model", "too-old"])("%s ends the build", async (refusal) => {
  certificateProblemsOf.mockResolvedValue([
    problem("new-judge", "no-certificate"),
    problem("tone-judge", refusal),
  ]);

  const failed = certificateWarningsOf(context, assembled, "production");

  await expect(failed).rejects.toMatchObject({
    ...{ kind: "language", code: "build.judge-certificate" },
    message: `profile production: the certificate is not the judge's as this build runs it: tone-judge for desk-workflow (${refusal})`,
    advice: { hint: expect.stringContaining("agboss eval certify") as string },
  });
});

it("names the file that holds no certificate and joins multiple drifted problems", async () => {
  const detail = "file:///desk/tone-judge.json is missing";
  certificateProblemsOf.mockResolvedValue([
    { ...problem("tone-judge", "invalid-certificate"), detail },
    problem("fact-judge", "other-model"),
  ]);

  await expect(certificateWarningsOf(context, assembled, "production")).rejects.toMatchObject({
    message: `profile production: the certificate is not the judge's as this build runs it: tone-judge for desk-workflow (invalid-certificate: ${detail}), fact-judge for desk-workflow (other-model)`,
  });
});
