import { describe, expect, it } from "vitest";
import { createSqliteTurnStore } from "../src/turns/index.js";
import { executionVersions } from "../src/run/versions.js";
import { routeTo, fakeDeps, runText } from "./helpers.js";

describe("config versions", () => {
  it("#116: the flow's routers and their texts are part of the versions", async () => {
    const deps = await fakeDeps({});
    const [main] = deps.routers;
    if (main === undefined) throw new Error("test router missing");
    const base = executionVersions(deps);

    const reworded = executionVersions({
      ...deps,
      routers: [
        {
          ...main,
          instructions: "Choose well.",
        },
      ],
    });
    const otherModel = executionVersions({
      ...deps,
      routers: [{ ...main, model: "typesafe/jev-2" }],
    });

    expect(reworded.promptVersion).not.toBe(base.promptVersion);
    expect(otherModel.modelVersion).not.toBe(base.modelVersion);
  });

  it("#1318: the operational limits are in no hash: a profile tunes them and a paused run resumes", async () => {
    const deps = await fakeDeps({});
    const base = executionVersions(deps);
    const [name] = Object.keys(deps.config.agents);
    if (name === undefined) throw new Error("test agent missing");
    const agent = deps.config.agents[name];
    if (agent === undefined) throw new Error("test agent missing");
    const tuned = executionVersions({
      ...deps,
      maxSteps: 3,
      config: {
        ...deps.config,
        defaults: { ...deps.config.defaults, tools: { maxToolCalls: 99, maxResultSize: 1024 } },
        agents: { ...deps.config.agents, [name]: { ...agent, maxToolCalls: 99, maxRetries: 7 } },
      },
    });

    expect(tuned).toEqual(base);
  });

  it("#1318: a model change is still a change", async () => {
    const deps = await fakeDeps({});
    const base = executionVersions(deps);
    const [name] = Object.keys(deps.config.agents);
    const agent = name === undefined ? undefined : deps.config.agents[name];
    if (name === undefined || agent === undefined) throw new Error("test agent missing");
    const moved = executionVersions({
      ...deps,
      config: {
        ...deps.config,
        agents: { ...deps.config.agents, [name]: { ...agent, model: "other/model" } },
      },
    });

    expect(moved.configHash).not.toBe(base.configHash);
    expect(moved.modelVersion).not.toBe(base.modelVersion);
  });

  it("AC2: every run is labelled with the declared version and the config hash", async () => {
    const deps = await fakeDeps({
      "test/router": [routeTo("alpha-agent")],
      "test/alpha": ["ok"],
    });

    const result = await runText("Hi", deps);

    const [turn] = await deps.turns.byIds([result.turnId]);
    expect(turn?.configVersion).toBe("1.0.0");
    expect(turn?.configHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("AC2: the same version with other content is drift, told by the build's registration (#1465)", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    const register = (buildId: string, configHash: string) =>
      store.registerBuild({
        application: "app",
        buildId,
        snapshotHash: "snap",
        snapshotFormatVersion: 2,
        payload: "{}",
        workflowConfigs: { b: { version: "1.0.0", configHash } },
      });

    expect((await register("one", "h1")).drift).toEqual([]);
    expect((await register("one", "h1")).drift).toEqual([]);
    expect((await register("two", "h2")).drift).toEqual([
      { workflow: "b", version: "1.0.0", configHash: "h2" },
    ]);
  });
});
