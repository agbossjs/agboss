import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileError } from "../../src/config/profile-error.js";
import { TestEnvironment, type TestWithOptions } from "../../src/testing/environment.js";
import { TestSetupError } from "../../src/testing/errors.js";
import { testModule } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { ListedStoresApplication } from "./fixtures/listed-stores/listed-stores.application.js";
import { StampWorkflow } from "./fixtures/listed-stores/workflow.js";

/** #1625: `agboss test --profile <list>` reaches the tests as `AGBOSS_TEST_PROFILE`: the profile of each that names none. */

/** What the ledger's TTL is by profile: `models-only` sets nine hours, the application lists seven. */
const ttlOf = async (options: TestWithOptions = {}): Promise<unknown> => {
  const { assembled } = await TestEnvironment.of(ListedStoresApplication, options);
  return assembled.storage?.database?.meta.ledgerEntriesTtl;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AGBOSS_TEST_PROFILE", () => {
  it("is the profile of a test that names none", async () => {
    expect(await ttlOf()).toBe(hours(7));

    vi.stubEnv("AGBOSS_TEST_PROFILE", "models-only");

    expect(await ttlOf()).toBe(hours(9));
  });

  it("gives way to the profile a test names, and is none when it is empty", async () => {
    vi.stubEnv("AGBOSS_TEST_PROFILE", "models-only");
    expect(await ttlOf({ profile: "with-storage" })).toBe(hours(7));

    vi.stubEnv("AGBOSS_TEST_PROFILE", " ");
    expect(await ttlOf()).toBe(hours(7));
  });

  it("never says which database a test on the listed stores opens: the test names its profile itself", async () => {
    vi.stubEnv("AGBOSS_TEST_PROFILE", "with-storage");

    // nor through the variables a profile sets, which a driver's path may read: no part of it applies
    await expect(ttlOf({ storage: "listed" })).rejects.toThrow(
      /AGBOSS_TEST_PROFILE.*storage: "listed".*profile: "test"/u,
    );
    await expect(ttlOf({ storage: "listed" })).rejects.toBeInstanceOf(TestSetupError);
    expect(await ttlOf({ storage: "listed", profile: "models-only" })).toBe(hours(9));

    vi.stubEnv("AGBOSS_TEST_PROFILE", "");
    expect(await ttlOf({ storage: "listed" })).toBe(hours(7));
  });

  it("is refused like any other when the application has none of the name", async () => {
    vi.stubEnv("AGBOSS_TEST_PROFILE", "ghost");

    await expect(ttlOf()).rejects.toThrow(ProfileError);
  });

  it("is not a module's, which has no profiles of its own", async () => {
    vi.stubEnv("AGBOSS_TEST_PROFILE", "models-only");

    // an unknown profile would be refused here
    const module = await testModule({
      components: [StampWorkflow],
      budgets: TEST_BUDGETS,
      modelProvider: TestModelProvider,
    });

    expect(module.app.settings).toBeDefined();
    await module.close();
  });
});
