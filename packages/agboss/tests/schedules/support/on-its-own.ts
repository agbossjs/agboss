import type { Class } from "../../../src/components/injection.js";
import {
  testWith,
  type TestWithOptions,
  type WorkflowFixtures,
} from "../../../src/testing/index.js";

/** A test on an application made for it alone, and on the stores it lists: the in-memory SQLite file belongs to the class, so two tests of one would share the rows. */
export const onItsOwn =
  (application: () => Class, options: TestWithOptions) =>
  (name: string, body: (fixtures: WorkflowFixtures) => Promise<void>): void => {
    testWith(application(), { storage: "listed", ...options })(name, body);
  };
