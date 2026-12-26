/**
 * #1626: what an option selects locally it selects remotely, or the command refuses it before anything is sent. Every option of
 * the operator commands (`tests/cli/option-reach.ts`) is given with `--remote`: the request then says what it says, or there is
 * no request and a typed refusal. An option that is dropped would change more than the operator named.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "../cli/agboss.js";
import { ERASE, EXECUTIONS, HOLDS, PAUSES, REST, SCHEDULES, THREADS } from "../cli/option-reach.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-remote-reach-"));

interface Asked {
  /** The requests, each as its method, its address, who is expected to act and its body. */
  readonly sent: readonly string[];
  readonly code: string | undefined;
}

/** One call with `--remote`, against a control plane that notes the request and has no answer. */
async function asked(argv: readonly string[]): Promise<Asked> {
  const sent: string[] = [];
  const answer: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    const expected = ["actor", "org"].map((who) => headers.get(`x-agboss-expected-${who}`) ?? "");
    sent.push(
      [
        init?.method,
        decodeURIComponent(typeof url === "string" ? url : JSON.stringify(url)),
        ...expected,
        typeof init?.body === "string" ? init.body : JSON.stringify(init?.body),
      ].join(" "),
    );
    return Promise.resolve(new Response("{}", { status: 500 }));
  };
  const call = await agboss(
    [...argv, "--remote", "http://127.0.0.1:9", "--json"],
    CWD,
    { AGBOSS_REMOTE_TOKEN: "token" },
    false,
    { fetch: answer },
  );
  const { error } = envelope(call) as { readonly error?: { readonly code: string } };
  return { sent, code: error?.code };
}

describe("#1626: with --remote no option is dropped", () => {
  const table = { ...HOLDS, ...SCHEDULES, ...PAUSES, ...THREADS, ...EXECUTIONS, ...ERASE, ...REST };
  // `executions fork` is hybrid: `--remote` only fetches source records while overrides execute locally (#1621 AC3)
  const remoteCommands = Object.entries(table).filter(([command]) => command !== "executions fork");

  it.each(remoteCommands)("agboss %s", async (command, { base, reaches }) => {
    const words = command.split(" ");
    const before = await asked([...words, ...base]);
    for (const [option, { given, instead }] of Object.entries(reaches)) {
      const flag = `--${option}`;
      if (base.includes(flag)) continue;
      const { sent, code } = await asked([...words, ...(instead ?? base), flag, ...given]);

      if (sent.length === 0) expect(code, `${flag}: refused`).toMatch(/^remote\..*unsupported$/u);
      else {
        const without = instead === undefined ? before : await asked([...words, ...instead]);
        expect(sent, `${flag}: the request says it`).not.toEqual(without.sent);
      }
    }
  });
});
