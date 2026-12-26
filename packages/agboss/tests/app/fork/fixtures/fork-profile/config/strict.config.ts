import { defineConfig } from "../../../../../../src/index.js";

export default defineConfig({
  workflows: {
    "fork-profile-workflow": {
      prompts: { "profile-agent": "Answer in one short sentence." },
    },
  },
});
