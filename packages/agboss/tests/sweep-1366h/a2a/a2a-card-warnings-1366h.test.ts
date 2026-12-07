/**
 * #1366: the A2A assembly warnings read the declarations exactly: a skill without tags is named
 * once per untagged start (an export that is no start is skipped, never a crash); an `@A2AAgent`
 * without a price and without an AGBoss `target.application` is an error (#1455), named once.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent } from "../../../src/a2a/a2a-decorator.js";
import { a2aCardWarningsOf } from "../../../src/a2a/a2a-card-warnings.js";
import { contractRuleViolations } from "../../../src/a2a/a2a-rules.js";
import type { ApplicationOptions } from "../../../src/application/application.js";
import { A2AEndpoint } from "../../../src/a2a/a2a-endpoint.decorator.js";
import { A2AClient } from "../../../src/a2a/client/a2a-client.js";
import type { A2AAgentMeta } from "../../../src/a2a/a2a-decorator.js";
import { ComponentOptions } from "../../../src/components/component-options.js";
import type { Class } from "../../../src/components/injection.js";
import { recordComponent } from "../../../src/components/metadata.js";
import { hours, minutes, usd } from "../../../src/units/index.js";
import { RefundWorkflowStart } from "../../a2a/fixtures/contracts.workflow.js";

type Sources = Parameters<typeof a2aCardWarningsOf>[0];

const sourcesOf = (over: Partial<Sources>): Sources => ({
  providers: [],
  budgets: [],
  workflows: [],
  componentOptions: ComponentOptions.none,
  ...over,
});

class NotAStart {
  readonly kind = "not-a-start";
}
class NotAnExpose {
  readonly kind = "not-an-expose";
}

@A2AAgent({ name: "foreign-a2a-agent", url: "http://f.invalid" })
class ForeignAgent extends A2AClient {}

@A2AAgent({ name: "priced-a2a-agent", url: "http://p.invalid", costPerCall: usd(0.01) })
class PricedAgent extends A2AClient {}

@A2AAgent({
  name: "peer-a2a-agent",
  url: "http://b.invalid",
  target: { application: "peer-application", skill: "x" },
})
class PeerAgent extends A2AClient {}

@A2AAgent({ name: "free-a2a-agent", url: "http://z.invalid", costPerCall: usd(0) })
class FreeAgent extends A2AClient {}

@A2AAgent({ name: "second-a2a-agent", url: "http://s.invalid" })
class SecondForeignAgent extends A2AClient {}

@A2AEndpoint({
  name: "tags-a2a-expose",
  version: "1.0.0",
  description: "d",
  ttl: { tasks: hours(24), messages: minutes(15) },
  skills: [RefundWorkflowStart],
})
class UntaggedExpose {}

@A2AEndpoint({
  name: "tagged-a2a-expose",
  version: "1.0.0",
  description: "d",
  ttl: { tasks: hours(24), messages: minutes(15) },
  skills: [{ start: RefundWorkflowStart, tags: ["refunds"] }],
})
class TaggedExpose {}

class ExposeOfNonStart {
  readonly kind = "expose-of-non-start";
}
recordComponent(ExposeOfNonStart, {
  kind: "a2a-endpoint",
  meta: {
    name: "odd-a2a-expose",
    version: "1.0.0",
    description: "d",
    ttl: { tasks: hours(24), messages: minutes(15) },
    skills: [NotAStart],
  },
});

describe("#1366 [a2a.skill-tags]", () => {
  it("names an untagged skill once; an undeclared export and a non-expose are skipped", () => {
    const warnings = a2aCardWarningsOf(
      sourcesOf({
        name: "app",
        endpoints: [UntaggedExpose, TaggedExpose, ExposeOfNonStart, NotAnExpose, ForeignAgent],
      }),
    );
    expect(warnings.map((warning) => warning.code)).toEqual(["a2a.skill-tags"]);
    expect(warnings[0]?.message).toContain("tags-a2a-expose");
  });

  it("no exposes at all: nothing is named", () => {
    expect(a2aCardWarningsOf(sourcesOf({}))).toEqual([]);
    expect(a2aCardWarningsOf(sourcesOf({ endpoints: [] }))).toEqual([]);
  });
});

describe("#1366 [a2a.unpriced-foreign-peer] (an error since #1455)", () => {
  const namedOf = (options: Partial<ApplicationOptions>) =>
    contractRuleViolations(
      { name: "app", workflows: [], ...options } as ApplicationOptions,
      ComponentOptions.none,
    )
      .filter((found) => found.code === "a2a.unpriced-foreign-peer")
      .map((found) => `${found.code}|${found.message.split(" ")[0] ?? ""}`);

  it("names only a foreign agent without a price, each once", () => {
    expect(
      namedOf({
        providers: [
          ForeignAgent,
          PricedAgent,
          PeerAgent,
          NotAnExpose,
          ForeignAgent,
          SecondForeignAgent,
        ],
      }),
    ).toEqual([
      "a2a.unpriced-foreign-peer|foreign-a2a-agent",
      "a2a.unpriced-foreign-peer|second-a2a-agent",
    ]);
  });

  it("an AGBoss peer or a priced agent, even at no cost, is not named", () => {
    expect(namedOf({ providers: [PeerAgent, PricedAgent, FreeAgent] })).toEqual([]);
  });

  it("reads the price as the profiles leave it: a profile's price on an unpriced declared agent is no error", () => {
    class PricedByProfile extends ComponentOptions {
      override a2aAgentMetaOf(agent: Class): A2AAgentMeta | undefined {
        const declared = super.a2aAgentMetaOf(agent);
        return declared === undefined ? undefined : { ...declared, costPerCall: usd(0.01) };
      }
    }

    expect(
      contractRuleViolations(
        {
          name: "app",
          workflows: [],
          providers: [ForeignAgent],
        } as Partial<ApplicationOptions> as ApplicationOptions,
        new PricedByProfile(),
      ),
    ).toEqual([]);
  });

  it("a provider that is no class is never read as an agent, even with a component recorded", () => {
    const fake = { provide: "x" };
    recordComponent(fake, {
      kind: "a2a-agent",
      meta: { name: "fake-a2a-agent", url: "http://x.invalid", deps: [] },
    });
    expect(namedOf({ providers: [fake as never] })).toEqual([]);
  });
});
