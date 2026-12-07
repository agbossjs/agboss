/**
 * #996 AC2: recording a first cassette works on day 0 — the cassette sits next to the test file,
 * the provider key comes from `.env`, and the recording may reach its model providers' hosts and
 * nothing else; a replay and a CI run read no file and open no host.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { VcrMode, type VcrConfig } from "../../src/testing/index.js";
import { cassetteFileOf } from "../../src/testing/vcr.js";
import { recordingHostsOf, vcrEnvOf } from "../../src/testing/vcr-recording.js";
import { EvalDeskApplication } from "../flow/fixtures/eval-desk.fixture.js";

const cwd = mkdtempSync(join(tmpdir(), "vcr-recording-"));
const cassettes = join(cwd, "cassettes");

beforeAll(() => {
  mkdirSync(cassettes);
  writeFileSync(join(cwd, ".env"), "EVAL_DESK_API_KEY=from-the-file\nOTHER=1\n");
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const record: VcrConfig = { cassetteName: "day-zero", dir: cassettes, mode: VcrMode.Record };
const file = cassetteFileOf(record);

describe("#996 AC2: Day-0 VCR", () => {
  it("a cassette goes next to the test file in __snapshots__ unless the test says where", () => {
    expect(cassetteFileOf({ cassetteName: "desk" })).toBe(
      join(dirname(import.meta.filename), "__snapshots__", "desk.cassette.json"),
    );
    expect(cassetteFileOf({ cassetteName: "desk", dir: "elsewhere" })).toBe(
      join("elsewhere", "desk.cassette.json"),
    );
  });

  it("a recording reads the keys of .env that the process does not set; the process wins", () => {
    const env = vcrEnvOf(record, { OTHER: "from-the-process" }, cwd);

    expect(env.EVAL_DESK_API_KEY).toBe("from-the-file");
    expect(env.OTHER).toBe("from-the-process");
  });

  it("a replay, and any run under CI, read no file", () => {
    const replay = { ...record, mode: VcrMode.Replay };

    expect(vcrEnvOf(replay, {}, cwd)).toEqual({});
    expect(vcrEnvOf(record, { CI: "true", AGBOSS_VCR_RECORD_IN_CI: "1" }, cwd)).toEqual({
      CI: "true",
      AGBOSS_VCR_RECORD_IN_CI: "1",
    });
  });

  it("Auto with no cassette records, so it reads .env; with one it replays", () => {
    const auto = { cassetteName: "auto", dir: cassettes };
    const autoFile = cassetteFileOf(auto);

    expect(vcrEnvOf(auto, {}, cwd).OTHER).toBe("1");
    writeFileSync(autoFile, "{}");
    expect(vcrEnvOf(auto, {}, cwd)).toEqual({});
  });

  it("a recording may reach the hosts of the application's model providers, and only those", async () => {
    const { workflows } = await applicationOf(EvalDeskApplication);

    expect(recordingHostsOf(workflows, { EVAL_DESK_API_KEY: "k" })).toEqual(["eval-desk.test"]);
  });
});
