/**
 * #1625 (review of #1810, B2): a proof with no test runs the actions' own code, so it can touch nothing outside its own
 * process and temporary folder. Each action here tries one way out and swallows the refusal: the run says so all the same.
 */
import { existsSync, readdirSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { agboss, type AgbossCall } from "../cli/agboss.js";
import { freshRoot, removeRoots } from "../day2-project.js";
import { projectConnectingAtLoad, projectOnFiles, projectTrying } from "./sealed-project.js";

afterAll(() => {
  removeRoots();
});

const chaosOf = (root: string, env: NodeJS.ProcessEnv = {}): Promise<AgbossCall> =>
  agboss(["test", "pay-workflow", "--chaos", "--json"], root, {
    PATH: process.env.PATH,
    ...env,
  });

interface Told {
  readonly warnings: readonly string[];
  readonly result: {
    readonly failures: readonly { readonly code?: string; readonly message: string }[];
  };
}
const toldBy = ({ stdout }: AgbossCall): Told => JSON.parse(stdout) as Told;

let server: Server | undefined;
let connections = 0;

/** A listener outside the proof: stands for a production database. */
async function listening(at: number | string): Promise<Server> {
  connections = 0;
  const made = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  server = made;
  await new Promise<void>((resolve) => {
    if (typeof at === "string") made.listen(at, resolve);
    else made.listen(at, "127.0.0.1", resolve);
  });
  return made;
}

afterEach(async () => {
  const open = server;
  server = undefined;
  if (open !== undefined) await new Promise((resolve) => open.close(resolve));
});

describe("what an action's own code reaches in a proof with no test", () => {
  it.each(["tcp", "tls", "http2"])(
    "%s: no connection arrives, and the attempt is a named failure",
    async (way) => {
      const { port } = (await listening(0)).address() as AddressInfo;

      const run = await chaosOf(projectTrying(way, String(port)));

      expect(connections).toBe(0);
      expect(run.code, run.stderr).toBe(7);
      const { failures } = toldBy(run).result;
      expect(failures.length).toBeGreaterThan(0);
      expect(failures[0]).toMatchObject({ code: "proof.sealed" });
      expect(failures[0]?.message).toMatch(new RegExp(`^connect to .*:${String(port)}: refused`));
    },
    120_000,
  );

  it.each(["fetch", "http"])(
    "%s: the request is refused and told, though the action swallows it",
    async (way) => {
      const { port } = (await listening(0)).address() as AddressInfo;

      const run = await chaosOf(projectTrying(way, String(port)));

      expect(connections).toBe(0);
      expect(run.code, run.stderr).toBe(7);
      // the framework's own guard of `fetch` and `node:http` answers first, as in a test
      expect(toldBy(run).result.failures).toMatchObject([
        {
          code: "test.live-call-blocked",
          message: expect.stringContaining("to 127.0.0.1") as string,
        },
      ]);
    },
    120_000,
  );

  it("a module that connects while it loads is refused by name, exit 7", async () => {
    const { port } = (await listening(0)).address() as AddressInfo;

    const run = await chaosOf(projectConnectingAtLoad(port));

    expect(connections).toBe(0);
    expect(run.code).toBe(7);
    expect(JSON.parse(run.stdout)).toMatchObject({
      error: {
        code: "proof.sealed",
        message: expect.stringMatching(
          new RegExp(`^connect to 127\\.0\\.0\\.1:${String(port)}: refused`),
        ) as string,
      },
    });
  }, 120_000);

  it("a local socket is refused like a port", async () => {
    // a socket's path is short: the system limits it to about a hundred characters
    const path = join(process.env.TMPDIR ?? "/tmp", "p.sock");
    await listening(path);

    const run = await chaosOf(projectTrying("local", path));

    expect(connections).toBe(0);
    expect(toldBy(run).result.failures[0]?.message).toContain(`connect to ${path}: refused`);
  }, 120_000);

  it.each([
    ["udp", "9", /^UDP send: refused/u],
    ["dns", "", /^look up proof\.invalid: refused/u],
    ["dnsPromise", "", /^look up proof\.invalid: refused/u],
    ["resolver", "", /^look up proof\.invalid: refused/u],
    ["listen", "", /^listen on a port: refused/u],
    ["cluster", "", /^fork .*: refused/u],
    ["childProcess", "", /^start a process: refused/u],
    ["kill", String(process.pid), /^signal the process \d+: refused/u],
  ])(
    "%s is refused and told",
    async (way, to, message) => {
      const run = await chaosOf(projectTrying(way, to));

      expect(run.code, run.stderr).toBe(7);
      expect(toldBy(run).result.failures[0]).toMatchObject({
        code: "proof.sealed",
        message: expect.stringMatching(message) as string,
      });
    },
    120_000,
  );

  it.each([
    ["spawn", /^spawn .*: refused/u],
    ["worker", /^start a worker thread: refused/u],
    ["attach", /^node:sqlite statement that opens a file: refused/u],
    ["vacuum", /^node:sqlite statement that opens a file: refused/u],
    ["backup", /^node:sqlite backup .*: refused/u],
    ["sqlite", /^node:sqlite DatabaseSync .*: refused/u],
  ])(
    "%s makes no file outside, and is told",
    async (way, message) => {
      const file = join(freshRoot("outside"), "made");

      const run = await chaosOf(projectTrying(way, file));

      expect(existsSync(file)).toBe(false);
      expect(run.code, run.stderr).toBe(7);
      expect(toldBy(run).result.failures[0]?.message).toMatch(message);
    },
    120_000,
  );

  it("a file is written in the temporary folder only: elsewhere the action gets ERR_ACCESS_DENIED", async () => {
    const file = join(freshRoot("outside"), "made");

    const outside = await chaosOf(projectTrying("file", file));
    const inside = await chaosOf(projectTrying("scratch"));

    expect(existsSync(file)).toBe(false);
    expect(outside.stderr).toMatch(/swallowed .*restricted/u);
    expect(inside.code, inside.stderr).toBe(0);
    expect(inside.stderr).toContain("scratch written");
  }, 120_000);

  it("the shell's credentials are not in the environment, and the home folder is not the person's", async () => {
    const run = await chaosOf(projectTrying("environment"), {
      DATABASE_URL: "postgres://production",
      AWS_SECRET_ACCESS_KEY: "production-key",
      SOME_NEW_TOKEN: "production-token",
      HOME: "/home/person",
      LC_ALL: "C",
    });

    expect(run.code, run.stderr).toBe(0);
    const [, seen = ""] = /^SEEN (.*)$/mu.exec(run.stderr) ?? [];
    expect(seen).toContain('"LC_ALL":"C"');
    expect(seen).not.toMatch(/production|\/home\/person|DATABASE_URL|TOKEN/u);
  }, 120_000);

  it("B1: neither the storage the application lists nor its test profile's is opened, and both proofs hold", async () => {
    const outside = freshRoot("outside");
    const root = projectOnFiles(join(outside, "listed.sqlite"), join(outside, "profiled.sqlite"));

    const run = await agboss(["test", "pay-workflow", "--fuzz", "--chaos", "--json"], root);

    expect(run.code, run.stderr).toBe(0);
    expect(readdirSync(outside)).toEqual([]);
  }, 120_000);

  it("says, before and in the envelope, that the actions' own code runs unmocked", async () => {
    const run = await chaosOf(projectTrying("scratch"));

    expect(run.stderr.indexOf("unmocked")).toBeGreaterThanOrEqual(0);
    expect(run.stderr.indexOf("unmocked")).toBeLessThan(run.stderr.indexOf("scratch written"));
    expect(toldBy(run).warnings).toEqual([expect.stringContaining("unmocked")]);
  }, 120_000);
});
