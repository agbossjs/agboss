/**
 * #1624 AC6: `agboss help --json` describes every new command and subcommand (its examples go through `parseCommand` in
 * command-completeness.test.ts, which walks every leaf), and `agboss explain <code>` explains every new CLI error code.
 */
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import { OPERATOR_CODES } from "../../src/cli/cli-codes-operator.js";
import { agboss, envelope } from "./agboss.js";

const NEW: Readonly<Record<string, readonly string[]>> = {
  pauses: ["list", "answer", "reassign", "timeout"],
  threads: ["cancel", "stop", "pause", "unpause", "history"],
  reflect: ["summary", "hotspots", "anomalies", "sample", "score"],
  executions: [
    "list",
    "get",
    "audit",
    "outbound",
    "watch",
    "pending-outbound",
    "fork",
    "feedback",
    "settle-outbound",
    "export",
    "stats",
  ],
  db: ["status", "check", "migrate"],
  health: [],
  doctor: [],
};

interface Described {
  readonly name?: string;
  readonly examples?: readonly { readonly command: string }[];
  readonly subcommands?: readonly Described[];
  readonly exitCodes?: readonly { readonly code: number }[];
  readonly mutates?: string;
}

describe("AC6: agboss help --json", () => {
  it.each(Object.entries(NEW))(
    "AC6: %s is described, each subcommand with examples, exit codes and a mutation class",
    async (name, verbs) => {
      const call = await agboss(["help", name, "--json"], process.cwd());

      expect(call.code, call.stderr).toBe(0);
      const described = envelope(call).result as Described;
      expect((described.subcommands ?? []).map((sub) => sub.name)).toEqual(
        verbs.map((verb) => `${name} ${verb}`),
      );
      for (const verb of verbs) {
        const sub = described.subcommands?.find((one) => one.name === `${name} ${verb}`);
        expect(sub?.examples?.length, `${name} ${verb}`).toBeGreaterThan(0);
        expect(sub?.exitCodes?.length, `${name} ${verb}`).toBeGreaterThan(0);
        expect(sub?.mutates, `${name} ${verb}`).toBeDefined();
      }
    },
  );

  it("AC6: the mutating commands say what they write; the reads say read-only", () => {
    const mutates = (name: string, verb: string): string | undefined =>
      COMMANDS[name]?.subcommands?.[verb]?.mutates;

    expect(mutates("pauses", "list")).toBe("read-only");
    expect(mutates("pauses", "reassign")).toBe("writes-external");
    expect(mutates("threads", "history")).toBe("read-only");
    expect(mutates("threads", "stop")).toBe("writes-store");
    expect(mutates("executions", "get")).toBe("read-only");
    expect(mutates("executions", "feedback")).toBe("writes-store");
    expect(mutates("executions", "fork")).toBe("writes-state");
    expect(mutates("db", "migrate")).toBe("writes-store");
    expect((COMMANDS.health as { mutates?: string } | undefined)?.mutates).toBe("read-only");
  });
});

describe("AC6: agboss explain", () => {
  it.each(OPERATOR_CODES.map((one) => [one.code, one.kind] as const))(
    "AC6: explains %s as a %s failure",
    async (code, kind) => {
      const call = await agboss(["explain", code, "--json"], process.cwd());

      expect(call.code, call.stderr).toBe(0);
      expect(JSON.stringify(envelope(call).result)).toContain(kind);
    },
  );

  it("AC6: the codes the db commands end with are explained, with the exit code of their kind", async () => {
    const codes = [
      "db.migration-pending",
      "db.stop-required",
      "db.schema-too-new",
      "db.schema-incompatible",
      "db.migration-incomplete",
    ];

    for (const code of codes) {
      const call = await agboss(["explain", code, "--json"], process.cwd());
      expect(call.code, code).toBe(0);
      expect(JSON.stringify(envelope(call).result), code).toContain("6");
    }
  });
});
