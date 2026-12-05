/**
 * #812 AC5: what an application's A2A side says on its card, checked at assembly from the
 * declarations — `[a2a.endpoint-description-required]` (an error: a blank description),
 * `[a2a.skill-tags]` (a warning) and `[a2a.unpriced-foreign-peer]` (an error since #1455).
 */
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import { A2AAgent } from "../../src/a2a/a2a-decorator.js";
import { A2AEndpoint, type A2AEndpointOptions } from "../../src/a2a/a2a-endpoint.decorator.js";
import { A2AClient } from "../../src/a2a/client/a2a-client.js";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import { usd, hours, minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  BillingDeskA2AAgent,
  RefundWorkflow,
  RefundWorkflowStart,
} from "./fixtures/contracts.workflow.js";

@A2AAgent({ name: "weather-a2a-agent", url: "http://weather.invalid" })
class WeatherA2AAgent extends A2AClient {}

@A2AAgent({ name: "paid-a2a-agent", url: "http://paid.invalid", costPerCall: usd(0.01) })
class PaidA2AAgent extends A2AClient {}

function applicationWith(
  expose: Partial<A2AEndpointOptions>,
  providers: readonly (typeof WeatherA2AAgent)[] = [],
) {
  @A2AEndpoint({
    name: "card-a2a-expose",
    version: "1.0.0",
    description: "A card",
    ttl: { tasks: hours(24), messages: minutes(15) },
    skills: [RefundWorkflowStart],
    ...expose,
  })
  class CardA2AExpose {}

  @Application({
    name: "card-application",
    version: "1.0.0",
    workflows: [RefundWorkflow],
    providers,
    budgets: TEST_BUDGETS,
    endpoints: [CardA2AExpose],
  })
  class CardApplication {}
  return CardApplication;
}

const warningsOf = async (application: ReturnType<typeof applicationWith>): Promise<string[]> => {
  const assembled = await applicationOf(application, { withoutIdempotencyKeys: true });
  return assemblyWarningsOf({ ...assembled }).map(
    (warning) => `[${warning.code}] ${warning.message}`,
  );
};

describe("#812 AC5: [a2a.endpoint-description-required]", () => {
  it.each(["", "   "])("a blank description (%j) is refused at assembly", async (description) => {
    const built = applicationOf(applicationWith({ description }), { withoutIdempotencyKeys: true });

    await expect(built).rejects.toBeInstanceOf(ConfigError.GraphRules);
    await expect(built).rejects.toThrow(
      /\[a2a\.endpoint-description-required\] card-a2a-expose has no description/,
    );
  });

  it("a description assembles", async () => {
    await expect(
      applicationOf(applicationWith({}), { withoutIdempotencyKeys: true }),
    ).resolves.toBeDefined();
  });
});

describe("#812 AC5: [a2a.skill-tags] (a warning)", () => {
  const tagWarnings = (warnings: readonly string[]) =>
    warnings.filter((warning) => warning.startsWith("[a2a.skill-tags]"));

  it("a skill with no tags is named; its card says the application's name", async () => {
    const warnings = await warningsOf(applicationWith({}));

    expect(tagWarnings(warnings)).toEqual([
      expect.stringContaining(
        "card-a2a-expose lists the skill refund-workflow-start with no tags — its card says [card-application]",
      ),
    ]);
  });

  it("an empty list counts as no tags; a tag gives no warning", async () => {
    const empty = await warningsOf(
      applicationWith({ skills: [{ start: RefundWorkflowStart, tags: [] }] }),
    );
    const tagged = await warningsOf(
      applicationWith({ skills: [{ start: RefundWorkflowStart, tags: ["refunds"] }] }),
    );

    expect(tagWarnings(empty)).toHaveLength(1);
    expect(tagWarnings(tagged)).toEqual([]);
  });
});

describe("#812 AC5: [a2a.unpriced-foreign-peer] (an error since #1455: a budget guarantee rests on it)", () => {
  it("a foreign agent with no price is refused at assembly, and named", async () => {
    const built = applicationOf(applicationWith({}, [WeatherA2AAgent]), {
      withoutIdempotencyKeys: true,
    });

    await expect(built).rejects.toBeInstanceOf(ConfigError.GraphRules);
    await expect(built).rejects.toThrow(
      /\[a2a\.unpriced-foreign-peer\] .*weather-a2a-agent calls a peer that is not an AGBoss application/,
    );
  });

  it("not for a priced one (even at no cost), or for an AGBoss peer's", async () => {
    await expect(
      applicationOf(applicationWith({}, [PaidA2AAgent]), { withoutIdempotencyKeys: true }),
    ).resolves.toBeDefined();
    await expect(
      applicationOf(applicationWith({}, [BillingDeskA2AAgent]), { withoutIdempotencyKeys: true }),
    ).resolves.toBeDefined();
  });
});
