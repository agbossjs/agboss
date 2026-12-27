/**
 * #1624: the checks every operator command shares — the tenant and its scope, the audited actor, the confirmation of
 * what nobody can take back, the one id after the verb, and who calls a pause — each refusal with its code and its
 * words, each accepted form with exactly what it hands on.
 */
import { describe, expect, it } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import {
  actorOf,
  assertConfirmed,
  idArgument,
  pauseCallerOf,
  scopeOf,
  tenantOf,
} from "../../src/cli/operator-options.js";

const contextOf = (
  values: OptionValues = {},
  positionals: readonly string[] = [],
  stdinIsTTY?: boolean,
): CommandContext =>
  asFixture<CommandContext>({
    command: "x",
    values,
    positionals,
    json: true,
    io: { stdinIsTTY },
  });

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
  }
  throw new Error("nothing was refused");
};

describe("tenantOf and scopeOf", () => {
  it("a tenant is the key's text given, none when not given", () => {
    expect(tenantOf(contextOf({ tenant: "acme" }), "pauses list")).toBe("acme");
    expect(tenantOf(contextOf(), "pauses list")).toBeUndefined();
    expect(refusal(() => tenantOf(contextOf({ tenant: "bad\ntenant" }), "pauses list")).code).toBe(
      "usage.option-value",
    );
  });

  it("the scope is one tenant, every tenant, or the default's own (nothing named)", () => {
    expect(scopeOf(contextOf({ tenant: "acme" }), "c")).toStrictEqual({ tenantId: "acme" });
    expect(scopeOf(contextOf({ "all-tenants": true }), "c")).toEqual({ allTenants: true });
    expect(scopeOf(contextOf(), "c")).toStrictEqual({});
  });

  it("both together are usage.option-value naming both options", () => {
    const error = refusal(() =>
      scopeOf(contextOf({ tenant: "acme", "all-tenants": true }), "pauses list"),
    );

    expect(error.code).toBe("usage.option-value");
    expect(error.kind).toBe("usage");
    expect(error.message).toBe(
      "name --tenant <id> or --all-tenants, not both — see agboss help pauses list",
    );
  });
});

describe("actorOf", () => {
  it("the actor with its organisation, without it, or none", () => {
    expect(actorOf(contextOf({ actor: "sre", org: "ops" }), "c")).toEqual({
      id: "sre",
      orgId: "ops",
    });
    expect(actorOf(contextOf({ actor: "sre" }), "c")).toStrictEqual({ id: "sre" });
    expect(actorOf(contextOf(), "c")).toBeUndefined();
  });

  it("an organisation alone, or an id or organisation that is no key's text, is refused", () => {
    expect(refusal(() => actorOf(contextOf({ org: "ops" }), "threads stop")).message).toBe(
      "option --org needs --actor <id> — see agboss help threads stop",
    );
    expect(refusal(() => actorOf(contextOf({ actor: "bad\nid" }), "c")).message).toContain(
      "--actor",
    );
    expect(
      refusal(() => actorOf(contextOf({ actor: "ok", org: "bad\norg" }), "c")).message,
    ).toContain("--org");
  });
});

describe("assertConfirmed", () => {
  it("--dry-run or --yes passes", () => {
    expect(() => {
      assertConfirmed(contextOf({ "dry-run": true }), "threads stop", "stops");
    }).not.toThrow();
    expect(() => {
      assertConfirmed(contextOf({ yes: true }), "threads stop", "stops");
    }).not.toThrow();
  });

  it("neither is usage.confirmation-required with the command that follows and where nobody is asked", () => {
    const error = refusal(() => {
      assertConfirmed(
        contextOf({}, ["stop", "t-42"], false),
        "threads stop",
        "stops a thread for good",
      );
    });

    expect(error.code).toBe("usage.confirmation-required");
    expect(error.kind).toBe("usage");
    expect(error.message).toBe(
      "agboss threads stop stops a thread for good: add --dry-run to see what would change, or --yes to do it (stdin is not a terminal: nothing is asked) — see agboss help threads stop",
    );
    expect(error.advice).toEqual({
      hint: "run it with --dry-run first, then with --yes once it is the change meant",
      nextCommand: "agboss threads stop t-42 --dry-run",
    });
  });

  it("the command that follows keeps the arguments given, one space apart", () => {
    const error = refusal(() => {
      assertConfirmed(
        contextOf({}, ["reassign", "p-1", "extra"], false),
        "pauses reassign",
        "moves",
      );
    });

    expect(error.advice.nextCommand).toBe("agboss pauses reassign p-1 extra --dry-run");
  });

  it("at a terminal the words do not say nothing is asked, and no argument leaves one space", () => {
    const error = refusal(() => {
      assertConfirmed(contextOf({}, ["stop"], true), "threads stop", "stops");
    });

    expect(error.message).toBe(
      "agboss threads stop stops: add --dry-run to see what would change, or --yes to do it — see agboss help threads stop",
    );
    expect(error.advice.nextCommand).toBe("agboss threads stop --dry-run");
  });

  it("never repeats non-boolean yes or dry-run values in the suggested command", () => {
    const error = refusal(() => {
      assertConfirmed(
        contextOf({ yes: "1", "dry-run": "1", tenant: "acme" }, ["stop", "t-42"], false),
        "threads stop",
        "stops",
      );
    });

    expect(error.advice.nextCommand).toBe("agboss threads stop t-42 --tenant acme --dry-run");
  });
});

describe("idArgument", () => {
  it("is the one argument after the verb", () => {
    expect(idArgument(contextOf({}, ["stop", "t-42"]), "threads stop", "threadId")).toBe("t-42");
  });

  it("none, or more than one, is usage.missing-argument naming the command and the argument", () => {
    for (const positionals of [["stop"], ["stop", "a", "b"]]) {
      const error = refusal(() =>
        idArgument(contextOf({}, positionals), "threads stop", "threadId"),
      );

      expect(error.code).toBe("usage.missing-argument");
      expect(error.message).toBe(
        "expected agboss threads stop <threadId> — see agboss help threads stop",
      );
    }
  });

  it("an id that is no key's text is refused naming the argument", () => {
    expect(
      refusal(() => idArgument(contextOf({}, ["stop", "bad\nid"]), "threads stop", "threadId"))
        .message,
    ).toContain("--threadId");
  });
});

describe("pauseCallerOf", () => {
  it("an owner, an actor with or without its organisation, with a tenant or without", () => {
    expect(pauseCallerOf(contextOf({ owner: "alice" }), "c")).toStrictEqual({ ownerId: "alice" });
    expect(pauseCallerOf(contextOf({ "answered-by": "ops-1" }), "c")).toStrictEqual({
      actor: { id: "ops-1" },
    });
    expect(
      pauseCallerOf(contextOf({ "answered-by": "ops-1", org: "ops", tenant: "acme" }), "c"),
    ).toStrictEqual({
      tenantId: "acme",
      actor: { id: "ops-1", orgId: "ops" },
    });
    expect(pauseCallerOf(contextOf({ owner: "alice", tenant: "acme" }), "c")).toStrictEqual({
      tenantId: "acme",
      ownerId: "alice",
    });
    expect(pauseCallerOf(contextOf(), "c")).toStrictEqual({});
    expect(pauseCallerOf(contextOf({ tenant: "acme" }), "c")).toStrictEqual({ tenantId: "acme" });
  });

  it("--answered-by as a JSON actor carries its organisation", () => {
    expect(
      pauseCallerOf(contextOf({ "answered-by": '{"id":"ops-1","orgId":"ops"}' }), "c"),
    ).toStrictEqual({
      actor: { id: "ops-1", orgId: "ops" },
    });
  });

  it("an actor and an owner together, or an organisation without an actor, are refused with their words", () => {
    expect(
      refusal(() => pauseCallerOf(contextOf({ owner: "a", "answered-by": "b" }), "pauses answer"))
        .message,
    ).toBe(
      "pass --answered-by <actor> (a channel's pause) or --owner <ownerId> (an owner's pause), not both — see agboss help pauses answer",
    );
    const orphan = refusal(() => pauseCallerOf(contextOf({ org: "ops" }), "pauses answer"));
    expect(orphan.message).toBe(
      "option --org needs --answered-by <actor> — see agboss help pauses answer",
    );
    expect(orphan.code).toBe("usage.option-value");
    expect(refusal(() => pauseCallerOf(contextOf({ owner: "bad\nowner" }), "c")).message).toContain(
      "--owner",
    );
    expect(
      refusal(() => pauseCallerOf(contextOf({ "answered-by": "ok", org: "bad\norg" }), "c"))
        .message,
    ).toContain("--org");
  });
});
