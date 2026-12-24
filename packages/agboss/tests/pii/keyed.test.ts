/** #120: the application's PII key — one token per value on every instance, a policy's own key wins. */
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { createAppWithoutPiiKey } from "./without-pii-key.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { replyWith, testWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { withInstancePiiKeys } from "../../src/testing/pii-parts.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { execute } from "../helpers/flow.js";
import { runTokenOf } from "../helpers/tokens.js";
import { requestText } from "./boundary.helpers.js";
import { KeyedAgent, KeyedApplication, KeyedStart, UnkeyedApplication } from "./keyed.fixture.js";
import { PII_KEY_VARIABLE } from "./pii.fixture.js";

const APP_KEY = "shared-app-key";
const OWN_KEY = "own-policy-key";
const MESSAGE = { text: "EMP-0042 at ann@acme.io, +1 555 123 4567, from zoe-7" };
const EXECUTION = { execution: { userId: "zoe-7" } };

beforeAll(() => {
  vi.stubEnv("PII_APP_KEY", APP_KEY);
  vi.stubEnv(PII_KEY_VARIABLE, OWN_KEY);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const instances = testWith(KeyedApplication, { storage: "listed", instances: 2 });
const ownKeys = testWith(
  KeyedApplication,
  withInstancePiiKeys({ storage: "listed", instances: 2 }),
);

describe("#120: the application's secret", () => {
  instances(
    "two instances give one value one token — a project's detector, a sensitive field",
    async ({ apps, mockModel }) => {
      const agent = mockModel(KeyedAgent).thenReturnAlways(replyWith("ok"));
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");

      await execute(first, KeyedStart, MESSAGE, EXECUTION);
      await execute(second, KeyedStart, MESSAGE, EXECUTION);

      const [one, two] = agent.requests.map(requestText);
      const employee = runTokenOf("employee-token", "EMP-0042", APP_KEY);
      const author = runTokenOf("user-id", "zoe-7", APP_KEY);
      // computed apart from the code: the tokens of the application's key at the default tenant
      expect(employee).toBe("<employee-token:38e27c416dcfb1ff>");
      expect(author).toBe("<user-id:6459d9e0870581c2>");
      expect(one).toContain(employee);
      expect(two).toContain(employee);
      expect(one).toContain(author);
      expect(two).toContain(author);
      expect(one).toContain(runTokenOf("phone", "+1 555 123 4567", APP_KEY));
    },
  );

  ownKeys(
    "instances that would make keys of their own still use the application's: no execution key (#334)",
    async ({ apps, mockModel }) => {
      const agent = mockModel(KeyedAgent).thenReturnAlways(replyWith("ok"));
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");

      await execute(first, KeyedStart, MESSAGE, EXECUTION);
      await execute(second, KeyedStart, MESSAGE, EXECUTION);

      const author = runTokenOf("user-id", "zoe-7", APP_KEY);
      expect(agent.requests.map((request) => requestText(request).includes(author))).toEqual([
        true,
        true,
      ]);
    },
  );

  instances("a policy's own key wins over the application's", async ({ apps, mockModel }) => {
    const agent = mockModel(KeyedAgent).thenReturn(replyWith("ok"));
    const [first] = apps;
    if (first === undefined) throw new Error("an instance");

    await execute(first, KeyedStart, MESSAGE, EXECUTION);

    const sent = requestText(agent.onlyRequest);
    expect(sent).toContain(runTokenOf("email", "ann@acme.io", OWN_KEY));
    expect(sent).not.toContain(runTokenOf("email", "ann@acme.io", APP_KEY));
  });
});

describe("#120: a missing application key", () => {
  it("fails the start with [pii.secret-required] when something tokenizes, naming what does", async () => {
    const failure = await createAppWithoutPiiKey(UnkeyedApplication, {
      processEnv: {},
      gateway: createScriptedGateway(new ScriptBook()),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.GraphRules);
    expect((failure as ConfigError.GraphRules).violations).toEqual([
      expect.objectContaining({
        code: "pii.secret-required",
        message:
          'unkeyed-application: policy employee-token-pii-policy, policy app-key-pii-policy, field KeyedExecutionContext.userId make tokens with the application\'s PII secret — name it in @DatabaseStorage({ …, piiSecret: secret("AGBOSS_PII_SECRET") }), or give each policy its own secret',
      }),
    ]);
  });
});
