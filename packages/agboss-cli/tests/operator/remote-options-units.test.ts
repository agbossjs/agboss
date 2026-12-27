/**
 * Unit tests for surviving mutants in `src/operator/remote-options.ts`.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import {
  assertRemoteSafe,
  baseOf,
  placePartsOf,
  refuseRemote,
  remoteTargetOf,
  remoteUrlOf,
  tellIgnoredRemote,
} from "../../src/operator/remote-options.js";

const ctxOf = (
  values: CommandContext["values"] = {},
  options: {
    readonly command?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly remote?: CommandContext["io"]["remote"];
  } = {},
): { readonly context: CommandContext; readonly warned: string[] } => {
  const warned: string[] = [];
  const context = asFixture<CommandContext>({
    command: options.command ?? "holds list",
    values,
    positionals: [],
    json: false,
    io: {
      env: options.env ?? {},
      cwd: "/tmp",
      stdinIsTTY: false,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      ...(options.remote === undefined ? {} : { remote: options.remote }),
    },
    say: () => undefined,
    warn: (line: string) => warned.push(line),
  });
  return { context, warned };
};

const cliErrorOf = (fn: () => unknown): CliError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected CliError");
};

describe("remote-options URL & env validation", () => {
  it("treats empty AGBOSS_REMOTE_URL as undefined and checks loopback and trailing slashes", () => {
    expect(remoteUrlOf(ctxOf({}, { env: { AGBOSS_REMOTE_URL: "" } }).context)).toBeUndefined();
    expect(
      remoteUrlOf(ctxOf({}, { env: { AGBOSS_REMOTE_URL: "https://a.example" } }).context),
    ).toBe("https://a.example");
    expect(baseOf("http://localhost:8080///", false)).toBe("http://localhost:8080/control/v1");
    expect(baseOf("http://[::1]:8080/control/v1/", false)).toBe("http://[::1]:8080/control/v1");
    expect(baseOf("https://a.example/prefix/control/v1", false)).toBe(
      "https://a.example/prefix/control/v1",
    );
    expect(baseOf("http://10.0.0.1:8080", true)).toBe("http://10.0.0.1:8080/control/v1");
  });

  it("refuses invalid, credentialed, and insecure URLs with exact messages and hints", () => {
    const bad = cliErrorOf(() => baseOf("ftp://agents.example", false));
    expect([bad.code, bad.message, bad.advice.hint]).toEqual([
      "remote.url-invalid",
      "--remote is an http(s) URL, such as https://agents.acme.internal",
      undefined,
    ]);
    expect("hint" in bad.advice).toBe(false);
    const cred = cliErrorOf(() => baseOf("https://u:p@agents.example", false));
    expect(cred.message).toBe(
      "--remote has no credentials, query or fragment: the token goes by --token-env, --token-file or --token-stdin",
    );
    const insecure = cliErrorOf(() => baseOf("http://agents.example", false));
    expect([insecure.code, insecure.message, insecure.advice.hint]).toEqual([
      "remote.insecure-url",
      "--remote is plain http to a host that is not this machine: the token would travel in the clear",
      "use https, or --allow-insecure-http if the network is private",
    ]);
  });

  it("assertRemoteSafe checks --token-env grammar strictly and ignores env URL for mcp-cli", () => {
    const badVar = cliErrorOf(() => {
      assertRemoteSafe(ctxOf({ "token-env": "1BAD" }).context);
    });
    expect([badVar.code, badVar.message]).toEqual([
      "usage.option-value",
      "option --token-env takes the name of the variable that holds the token, never the token — see agboss help holds list",
    ]);
    const badSuffix = cliErrorOf(() => {
      assertRemoteSafe(ctxOf({ "token-env": "BAD-NAME" }).context);
    });
    expect(badSuffix.code).toBe("usage.option-value");
    expect(() => {
      assertRemoteSafe(
        ctxOf({}, { command: "mcp-cli", env: { AGBOSS_REMOTE_URL: "ftp://bad" } }).context,
      );
    }).not.toThrow();
    expect(() => {
      assertRemoteSafe(
        ctxOf({ remote: "https://a.example", "allow-insecure-http": true }, { command: "mcp-cli" })
          .context,
      );
    }).not.toThrow();
    expect(
      cliErrorOf(() => {
        assertRemoteSafe(ctxOf({ remote: "ftp://bad" }, { command: "mcp-cli" }).context);
      }).code,
    ).toBe("remote.url-invalid");
    const preset = { base: "http://insecure.example/control/v1", token: "tok", flags: [] };
    expect(() => {
      assertRemoteSafe(
        ctxOf({}, { env: { AGBOSS_REMOTE_URL: "http://insecure.example" }, remote: preset })
          .context,
      );
    }).not.toThrow();
  });

  it("remoteTargetOf refuses local-only flags with hints and returns io.remote when preset", async () => {
    const preset = { base: "https://a.example/control/v1", token: "tok", flags: [] };
    expect(await remoteTargetOf(ctxOf({}, { remote: preset }).context)).toBe(preset);
    expect(
      await remoteTargetOf(ctxOf({ profile: "prod" }, { remote: preset }).context, {
        allowLocalOptions: true,
      }),
    ).toBe(preset);
    for (const [name, value] of [
      ["profile", "prod"],
      ["application", "app.ts"],
      ["ephemeral", true],
    ] as const) {
      let caught: CliError | undefined;
      try {
        await remoteTargetOf(ctxOf({ remote: "https://a.example", [name]: value }).context);
      } catch (error) {
        caught = error as CliError;
      }
      expect(caught?.code).toBe("remote.local-option-unsupported");
      expect(caught?.message).toBe(
        `--${name} says which local application to boot: a remote call has none`,
      );
      expect(caught?.advice.hint).toBe("drop it, or drop --remote");
    }
  });

  it("placePartsOf preserves preset remote or local-only and remote flags without false/undefined", () => {
    const preset = {
      base: "https://p.example/control/v1",
      token: "t",
      flags: [["token-env", "TOK"]] as const,
    };
    expect(placePartsOf(ctxOf({}, { remote: preset }).context)).toEqual([
      ["remote", "https://p.example/control/v1"],
      ["token-env", "TOK"],
    ]);
    expect(
      placePartsOf(
        ctxOf({
          profile: "prod",
          ephemeral: true,
          remote: "https://a.example",
          "token-env": "TOK",
          "token-stdin": false,
          "allow-insecure-http": true,
        }).context,
      ),
    ).toEqual([
      ["profile", "prod"],
      ["application", undefined],
      ["ephemeral", true],
      ["remote", "https://a.example"],
      ["token-env", "TOK"],
      ["allow-insecure-http", true],
    ]);
  });

  it("tellIgnoredRemote warns with sanitized origin+pathname or omits invalid URL, and refuseRemote throws with hint", () => {
    const empty = ctxOf({}, { env: {} });
    tellIgnoredRemote(empty.context, "it acts");
    expect(empty.warned).toEqual([]);

    const valid = ctxOf(
      {},
      { command: "run", env: { AGBOSS_REMOTE_URL: "https://u:p@a.example/x?q=1" } },
    );
    tellIgnoredRemote(valid.context, "it acts", "; hint");
    expect(valid.warned).toEqual([
      "agboss run: AGBOSS_REMOTE_URL (https://a.example/x) is set and ignored: it acts on this project's own application; hint",
    ]);

    const bad = ctxOf({}, { command: "run", env: { AGBOSS_REMOTE_URL: "not-a-url" } });
    tellIgnoredRemote(bad.context, "it acts");
    expect(bad.warned).toEqual([
      "agboss run: AGBOSS_REMOTE_URL is set and ignored: it acts on this project's own application",
    ]);

    const refused = cliErrorOf(() => {
      refuseRemote(
        ctxOf({}, { command: "executions fork", env: { AGBOSS_REMOTE_URL: "https://a.example" } })
          .context,
      );
    });
    expect([refused.code, refused.message, refused.advice.hint]).toEqual([
      "remote.command-unsupported",
      "agboss executions fork does not go to a remote control plane: it acts on this project's application",
      "unset AGBOSS_REMOTE_URL to run it locally",
    ]);
  });
});
