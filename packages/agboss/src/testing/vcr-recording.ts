import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { providerBaseUrlOf } from "../models/provider-environment.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";
import type { AssembledWorkflow } from "../workflow.js";
import { testNetworkPolicy, type NetworkPolicy } from "./network-guard.js";
import { cassetteFileOf, vcrModeOf, VcrMode, type VcrConfig } from "./vcr.js";

/**
 * Recording a cassette on a project's first day (#996): `.env` holds the provider keys and a
 * recording may reach the model providers' hosts — and only those. Replaying, and every run under
 * `CI`, reads no file and opens no host.
 */

const isCi = (env: NodeJS.ProcessEnv): boolean =>
  env.CI !== undefined && !["", "0", "false"].includes(env.CI.toLowerCase());

/** Whether a mode calls real models (a recording): `Record`, `RecordStale`, `UpdateMissing`, `Auto` with no cassette. */
export function isRecording(mode: VcrMode, cassette: string): boolean {
  return (
    mode === VcrMode.Record ||
    mode === VcrMode.RecordStale ||
    mode === VcrMode.UpdateMissing ||
    (mode === VcrMode.Auto && !fs.existsSync(cassette))
  );
}

/**
 * The process variables of a VCR test: with a recording mode and no `CI`, the keys of the project's
 * `.env` (in the working directory) that the process does not set; otherwise the process's own.
 * A variable of the process always wins over the file.
 */
export function vcrEnvOf(
  config: VcrConfig | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  if (config === undefined || isCi(env)) return env;
  if (!isRecording(vcrModeOf(config, env), cassetteFileOf(config))) return env;
  const file = path.join(cwd, ".env");
  if (!fs.existsSync(file)) return env;
  const fromFile = parseEnv(fs.readFileSync(file, "utf8"));
  return { ...fromFile, ...env };
}

/**
 * The hosts a recording may reach: those of the application's `@ModelProvider`s' base URLs. A tool's
 * or an MCP server's host stays blocked, and a replay reaches none.
 */
export function recordingHostsOf(
  workflows: readonly AssembledWorkflow[],
  env: NodeJS.ProcessEnv,
): readonly string[] {
  const hosts = workflows
    .flatMap((workflow) => workflow.modelProviders)
    .flatMap((provider) => {
      const url = providerBaseUrlOf(modelProviderOf(provider), { env });
      return url === "" ? [] : [new URL(url).hostname];
    });
  return [...new Set(hosts)];
}

/** A test's network policy: its `allowNetwork`, and — while it records — its model providers' hosts. */
export function networkPolicyOf(
  options: {
    readonly allowNetwork?: readonly string[] | undefined;
    readonly seal?: boolean | undefined;
    readonly vcr?: VcrConfig | undefined;
  },
  workflows: readonly AssembledWorkflow[],
  env: NodeJS.ProcessEnv,
  book: { report(failure: Error): Error },
): NetworkPolicy {
  const { vcr } = options;
  const recording = vcr !== undefined && isRecording(vcrModeOf(vcr, env), cassetteFileOf(vcr));
  const hosts = recording ? recordingHostsOf(workflows, env) : [];
  return testNetworkPolicy([...(options.allowNetwork ?? []), ...hosts], book, options.seal);
}
