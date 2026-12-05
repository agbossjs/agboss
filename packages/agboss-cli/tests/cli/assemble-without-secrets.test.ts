/** #1466 decision 97 — what a command that only reads the application assembles without any secret. */
import { describe, expect, it, vi } from "vitest";

const applicationOf = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("@agboss/core/internal", async (original) => ({
  ...(await original<typeof import("@agboss/core/internal")>()),
  applicationOf,
}));

const { assembleApplication } = await import("../../src/cli/cli-application.js");

const context = { command: "eval surfaces", io: { env: { A: "b" } } } as never;
const application = { name: "App" };
const loaded = { application } as never;

describe("assembleApplication", () => {
  it("asks for the secrets of a running instance by default", async () => {
    await assembleApplication(context, loaded, "prod");
    expect(applicationOf).toHaveBeenLastCalledWith(
      application,
      { profile: "prod", processEnv: { A: "b" } },
      "agboss eval surfaces",
    );
  });

  it("asks for none of them with withoutSecrets: no idempotency key, no PII secret", async () => {
    await assembleApplication(context, loaded, "prod", { withoutSecrets: true });
    expect(applicationOf).toHaveBeenLastCalledWith(
      application,
      { profile: "prod", processEnv: { A: "b" }, withoutIdempotencyKeys: true },
      "agboss eval surfaces",
    );
  });
});
