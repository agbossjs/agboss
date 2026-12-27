/**
 * #860 (mutation shard `a2a-direct`): how a card's direct-reply skill and its message retention are
 * read — a card without capabilities, without the skills extension or its skills, skills given as a
 * list, a call that names no skill of a card of two; a retention that is no text, no duration, zero:
 * the default 15 min.
 */
import type { AgentCard } from "@a2a-js/sdk";
import { describe, expect, it } from "vitest";
import { A2APeerKind, type A2ARemotePeer } from "../../../src/a2a/client/a2a-card.js";
import {
  callPeerOf,
  DEFAULT_MESSAGE_RETENTION,
  onUnknownOf,
} from "../../../src/a2a/client/a2a-call-peer.js";
import { recordComponent, type ComponentMeta } from "../../../src/components/metadata.js";
import type { ServiceEffectClass } from "../../../src/components/service-effect.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { A2A_MESH_EXTENSION, A2A_SKILLS_EXTENSION } from "../../../src/a2a/a2a-extension-uris.js";
import { hours, seconds } from "../../../src/units/index.js";

const PEER: A2ARemotePeer = {
  kind: A2APeerKind.AGBoss,
  idempotencyRetention: hours(24),
  mesh: true,
};

/** A card of `skills`, its extensions' params as given (`undefined`: none of that uri). */
const cardOf = (options: {
  readonly skills?: readonly string[];
  readonly declared?: unknown;
  readonly retention?: unknown;
  readonly capabilities?: false;
}): AgentCard => {
  const extensions = [
    ...(options.declared === undefined
      ? []
      : [{ uri: A2A_SKILLS_EXTENSION, params: options.declared }]),
    ...(options.retention === undefined
      ? []
      : [{ uri: A2A_MESH_EXTENSION, params: { messageIdempotencyRetention: options.retention } }]),
  ];
  return {
    skills: (options.skills ?? ["ask"]).map((id) => ({ id })),
    ...(options.capabilities === false ? {} : { capabilities: { extensions } }),
  } as AgentCard;
};

const SIGNATURE = { application: "caller-application", hasTenant: false };
const MESSAGE = { skills: { ask: { reply: "message" } } };
const retentionOf = (card: AgentCard, skill?: string) =>
  callPeerOf({ card, peer: PEER }, skill, "ask-application", SIGNATURE).peer.idempotencyRetention;

describe("#1619: only the caller says who deduplicates", () => {
  it("an agent whose card says that it does, not declared an AGBoss application: a foreign peer, the mesh as it was", () => {
    const card = cardOf({ declared: MESSAGE, retention: "PT90S" });

    expect(callPeerOf({ card, peer: PEER }, "ask", undefined)).toEqual({
      peer: { kind: A2APeerKind.Foreign, idempotencyRetention: undefined, mesh: true },
      isUntrusted: true,
    });
    const foreign: A2ARemotePeer = {
      kind: A2APeerKind.Foreign,
      idempotencyRetention: undefined,
      mesh: false,
    };
    // a card that promises nothing: no declaration is missing
    for (const application of [undefined, "ask-application"])
      expect(callPeerOf({ card, peer: foreign }, "ask", application, SIGNATURE)).toEqual({
        peer: foreign,
        isUntrusted: false,
      });
    expect(callPeerOf({ card, peer: PEER }, "ask", "ask-application", SIGNATURE).isUntrusted).toBe(
      false,
    );
    // declared, and its calls not signed: the agent may know no repeat of them
    expect(callPeerOf({ card, peer: PEER }, "ask", "ask-application")).toEqual(
      callPeerOf({ card, peer: PEER }, "ask", undefined, SIGNATURE),
    );
  });

  it("a call whose resends rest on its signature says how it is signed, for a message skill and a task skill", () => {
    for (const card of [cardOf({ declared: MESSAGE }), cardOf({})])
      expect(callPeerOf({ card, peer: PEER }, "ask", "ask-application", SIGNATURE).signature).toBe(
        SIGNATURE,
      );
  });
});

describe("#860: whether a card's skill answers with a direct message", () => {
  it("not for a card without capabilities, without the skills extension, of no params, or one that lists no skills", () => {
    expect([
      retentionOf(cardOf({ capabilities: false }), "ask"),
      retentionOf(cardOf({}), "ask"),
      retentionOf(cardOf({ declared: {} }), "ask"),
      retentionOf(cardOf({ declared: null }), "ask"),
    ]).toEqual([hours(24), hours(24), hours(24), hours(24)]);
  });

  it("not for skills given as a list: they name no skill", () => {
    const card = cardOf({ skills: ["0"], declared: { skills: [{ reply: "message" }] } });

    expect(retentionOf(card, "0")).toBe(hours(24));
  });

  it("a call that names no skill of a card of two: the agent chooses, so the shorter retention holds if one answers so", () => {
    const skills = ["ask", "pay"];
    const cards = {
      none: cardOf({
        skills,
        declared: { skills: { ask: { reply: "task" } } },
        retention: "PT90S",
      }),
      one: cardOf({ skills, declared: MESSAGE, retention: "PT90S" }),
      // a direct reply kept longer than a task's id: the task's holds
      longer: cardOf({ skills, declared: MESSAGE, retention: "PT172800S" }),
    };

    expect(retentionOf(cards.none)).toBe(hours(24));
    expect(retentionOf(cards.one)).toBe(seconds(90));
    expect(retentionOf(cards.longer)).toBe(hours(24));
    expect(retentionOf(cards.one, "pay")).toBe(hours(24));
  });
});

describe("#860: the message retention a card declares", () => {
  it("a duration's milliseconds", () => {
    expect(retentionOf(cardOf({ declared: MESSAGE, retention: "PT90S" }), "ask")).toBe(seconds(90));
  });

  it("the default for one that is no text, no duration, or zero", () => {
    const defaults = [["PT90S"], 90_000, "90 s", "PT0S"].map((retention) =>
      retentionOf(cardOf({ declared: MESSAGE, retention }), "ask"),
    );

    expect(defaults).toEqual([
      DEFAULT_MESSAGE_RETENTION,
      DEFAULT_MESSAGE_RETENTION,
      DEFAULT_MESSAGE_RETENTION,
      DEFAULT_MESSAGE_RETENTION,
    ]);
  });

  it("keeps the message retention when every skill replies directly, even when longer than the task retention, and marks task skills trusted", () => {
    const taskCall = callPeerOf(
      { card: cardOf({}), peer: PEER },
      "ask",
      "ask-application",
      SIGNATURE,
    );
    expect(taskCall.isUntrusted).toBe(false);

    const allMessageLonger = cardOf({ declared: MESSAGE, retention: "PT172800S" });
    expect(retentionOf(allMessageLonger, "ask")).toBe(hours(48));
    expect(retentionOf(allMessageLonger)).toBe(hours(48));
  });
});

describe("#1843: onUnknownOf", () => {
  const agentWith = (effect: ServiceEffectClass | undefined) => {
    const cls = class {
      readonly effect = effect;
    };
    recordComponent(
      cls,
      asFixture<ComponentMeta>({ kind: "a2a-agent", meta: { name: "a", effect } }),
    );
    return cls;
  };

  it("returns fail only for a2a-agent classes with pure, reads, or writes-idempotent effects", () => {
    const pureTool = class {
      readonly tag = "tool";
    };
    recordComponent(
      pureTool,
      asFixture<ComponentMeta>({ kind: "tool", meta: { name: "t", effect: "read-only" } }),
    );
    const nonFunctionAgent = { tag: "not-a-function" };
    recordComponent(
      nonFunctionAgent,
      asFixture<ComponentMeta>({ kind: "a2a-agent", meta: { name: "obj", effect: "pure" } }),
    );

    expect(onUnknownOf(agentWith("pure"))).toBe("fail");
    expect(onUnknownOf(agentWith("reads"))).toBe("fail");
    expect(onUnknownOf(agentWith("writes-idempotent"))).toBe("fail");
    expect(onUnknownOf(agentWith("writes-external"))).toBe("hold");
    expect(onUnknownOf(agentWith(undefined))).toBe("hold");
    expect(onUnknownOf(pureTool)).toBe("hold");
    expect(onUnknownOf(nonFunctionAgent)).toBe("hold");
    expect(
      onUnknownOf(
        class {
          readonly plain = true;
        },
      ),
    ).toBe("hold");
    expect(onUnknownOf("not-a-function")).toBe("hold");
    expect(onUnknownOf(undefined)).toBe("hold");
  });
});
