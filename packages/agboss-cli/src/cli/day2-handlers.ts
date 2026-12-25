import type { CommandHandler } from "./context.js";

/** The handlers of the Day-2 commands (#1625, #1664) and of `agboss deploy` (#1617), each loaded when its command is run. */
export const DAY2_HANDLERS: Readonly<Record<string, () => Promise<CommandHandler>>> = {
  experiments: async () => (await import("../experiments.js")).handle,
  inspect: async () => (await import("../inspect/inspect.js")).handle,
  rename: async () => (await import("../refactor/rename.js")).handle,
  remove: async () => (await import("../refactor/remove.js")).handle,
  test: async () => (await import("../test/test-cli.js")).handle,
  reflect: async () => (await import("../reflect.js")).handle,
  deploy: async () => (await import("../deploy.js")).handle,
  "mcp-cli": async () => (await import("../mcp-cli/handle.js")).handle,
};
