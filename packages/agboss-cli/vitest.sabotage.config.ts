import { mergeConfig } from "vitest/config";
import { sabotagePlugin } from "../agboss/vitest.sabotage.config.js";
import base from "./vitest.config.js";

/** The vitest of one sabotage of the CLI's source analysis (#1457): the same run as `vitest.config.ts`, with the sabotage applied as the file loads. */
export default mergeConfig(base, {
  plugins: [sabotagePlugin],
  test: { coverage: { enabled: false } },
});
