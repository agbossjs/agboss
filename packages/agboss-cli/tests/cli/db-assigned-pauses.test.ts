/**
 * #1520: `agboss db check` lists the open pauses that name assignees, by their keys and with what to do: one an earlier build
 * opened for a chat's or a team's id, given as a person, can be answered by nobody and would otherwise wait in silence.
 */
import { describe, expect, it, vi } from "vitest";
import { PauseRespondent, type ListedPause } from "@agboss/core";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import * as localSurface from "../../src/operator/local-surface.js";
import {
  assignedPausesIn,
  assignedPausesTold,
  MAX_LISTED,
  sayAssigned,
} from "../../src/db-assigned-pauses.js";

const pause = (key: string, over: Partial<ListedPause> = {}): ListedPause =>
  ({
    pauseKey: key,
    tenantId: "acme",
    target: "refund-tool-approval",
    respondent: PauseRespondent.Delegate,
    assignees: ["-1001234567890"],
    ...over,
  }) as ListedPause;

/** A surface of the given pages; the queries it was asked are kept. */
function surfaceOf(...pages: readonly (readonly ListedPause[])[]) {
  const asked: unknown[] = [];
  return {
    asked,
    listPauses: (query: { readonly cursor?: string }) => {
      asked.push(query);
      const at = Number(query.cursor ?? 0);
      const isLast = at === pages.length - 1;
      return Promise.resolve({
        items: pages[at] ?? [],
        ...(isLast ? {} : { nextCursor: String(at + 1) }),
      });
    },
  };
}

describe("the open pauses that name assignees", () => {
  it("are read page by page in every tenant; one that names nobody or a group only, and an owner's, are not among them", async () => {
    const surface = surfaceOf(
      [
        pause("p1", { channel: "ops-channel" }),
        pause("p2", { assignees: undefined }),
        pause("p3", { assignees: undefined, assigneeGroups: ["-100"] }),
      ],
      [pause("p4", { respondent: PauseRespondent.Owner }), pause("p5", { tenantId: "beta" })],
    );

    const found = await assignedPausesIn(surface);

    expect(found).toEqual({
      items: [
        {
          pauseKey: "p1",
          tenantId: "acme",
          target: "refund-tool-approval",
          channel: "ops-channel",
          assignees: ["-1001234567890"],
        },
        {
          pauseKey: "p5",
          tenantId: "beta",
          target: "refund-tool-approval",
          assignees: ["-1001234567890"],
        },
      ],
      more: false,
    });
    expect(surface.asked).toEqual([
      { allTenants: true, status: "pending", limit: 100 },
      { allTenants: true, status: "pending", limit: 100, cursor: "1" },
    ]);
  });

  it("stops at the most it lists and says there are more", async () => {
    const page = (from: number) =>
      Array.from({ length: 100 }, (_, index) => pause(`p${String(from + index)}`));
    const surface = surfaceOf(page(0), page(100), page(200));

    const found = await assignedPausesIn(surface);

    expect(found.items).toHaveLength(MAX_LISTED);
    expect(found.more).toBe(true);
    expect(surface.asked).toHaveLength(2);
  });

  it("each is told with its assignees, after what to do; nothing is said when there are none", () => {
    const said: string[] = [];
    const context = { say: (line: string) => said.push(line) } as Pick<
      CommandContext,
      "say"
    > as CommandContext;

    sayAssigned(context, { items: [], more: false });
    expect(said).toEqual([]);

    const item = { pauseKey: "p1", tenantId: "acme", target: "refund", assignees: ["-100", "U1"] };
    sayAssigned(context, { items: [{ ...item, channel: "ops-channel" }, item], more: true });
    expect(said[0]).toMatch(/^2\+ open pause\(s\) name assignees: only a person named there/);
    expect(said[0]).toContain("agboss pauses reassign <pauseId> --assignee-group <id>");
    expect(said.slice(1)).toEqual([
      "  p1  refund (ops-channel)  -100, U1",
      "  p1  refund  -100, U1",
    ]);
  });

  it("opens the local operator surface with registersBuild: false and closes it", async () => {
    const close = vi.fn(() => Promise.resolve());
    const openSpy = vi.spyOn(localSurface, "openLocalOperatorSurface").mockResolvedValue(
      asFixture<Awaited<ReturnType<typeof localSurface.openLocalOperatorSurface>>>({
        mode: "local",
        listPauses: () => Promise.resolve({ items: [] }),
        close,
      }),
    );
    const said: string[] = [];
    const context = { say: (line: string) => said.push(line) } as Pick<
      CommandContext,
      "say"
    > as CommandContext;

    try {
      expect(await assignedPausesTold(context)).toEqual({ items: [], more: false });
      expect(openSpy).toHaveBeenCalledWith(context, { registersBuild: false });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
    }
  });
});
