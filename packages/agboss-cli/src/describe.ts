import {
  describeAssembledApplication,
  describedDataOf,
  scheduleTimesOf,
} from "@agboss/core/internal";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import { textOption, type CommandHandler } from "./cli/context.js";
import { checkReportOf, type StartReport } from "./cli/check-report.js";
import { readStatsFile } from "./cli/stats-input.js";

/**
 * Puts each start's expected lines (#1550) after the block of its `Worst case of one <start> call`: the
 * lines that follow it indented deeper than its header.
 */
export function withExpected(
  lines: readonly string[],
  starts: readonly StartReport[],
): readonly string[] {
  const out = [...lines];
  for (const one of starts) {
    const header = out.findIndex((line) => line.trim() === `Worst case of one ${one.start} call`);
    if (header < 0 || one.expectedLines === undefined) continue;
    const indent = (out[header] ?? "").length - (out[header] ?? "").trimStart().length;
    let end = header + 1;
    while (
      end < out.length &&
      (out[end] ?? "").length - (out[end] ?? "").trimStart().length > indent
    )
      end += 1;
    out.splice(end, 0, ...one.expectedLines.map((line) => `${" ".repeat(indent)}${line}`));
  }
  return out;
}

/**
 * `agboss describe [--output <file>] [--profile <p>] [--json]` — the whole application (#268 AC4): its
 * tree of workflows, starts and children, implementations, model providers, channels and budgets,
 * then every workflow in the order it runs them (the listed ones, then their child
 * workflows); no API key or network needed. `--output` writes the description (JSON) to a file and
 * says only where (#1494: a large output never floods an agent's context).
 */
export const handle: CommandHandler = async (context) => {
  const profile = textOption(context.values, "profile");
  const output = textOption(context.values, "output");
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, profile);
  const data = () => describedDataOf(assembled, profile ?? "base");
  if (output !== undefined) {
    const file = resolve(context.io.cwd, output);
    const text = `${JSON.stringify(data(), null, 2)}\n`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    context.say(
      `described ${loaded.path.shown}: ${output} (${String(Buffer.byteLength(text))} bytes)`,
    );
    return { result: { output, bytes: Buffer.byteLength(text) } };
  }
  const statsPath = textOption(context.values, "stats");
  if (!context.json) {
    const lines = describeAssembledApplication(assembled, {
      source: loaded.path.shown,
      profile: profile ?? "base",
      scheduleTimes: await scheduleTimesOf(assembled),
    });
    // --stats (#1550): what ran, right under each start's worst case; without it nothing is read
    (statsPath === undefined
      ? lines
      : withExpected(lines, checkReportOf(assembled, readStatsFile(context, statsPath)).starts)
    ).forEach(context.say);
    return {};
  }
  if (statsPath === undefined) return { result: data() };
  const { starts } = checkReportOf(assembled, readStatsFile(context, statsPath));
  return {
    result: {
      ...data(),
      expected: starts.flatMap((one) => (one.expected === undefined ? [] : [one.expected])),
    },
  };
};
