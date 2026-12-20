import { describe, it } from "vitest";
import type { TestApp } from "../../src/testing/test-app.js";

/** #1690: `allTenants` is typed on `TestApp.listPauses`; the old calls still compile. */
declare const app: TestApp;

describe("TestApp.listPauses scope (#1690)", () => {
  it("takes no scope, one tenantId or allTenants: true, never both", () => {
    void app.listPauses();
    void app.listPauses({ status: undefined, limit: 3 });
    void app.listPauses({ tenantId: "t1" });
    void app.listPauses({ allTenants: true });
    void app.listPauses({ allTenants: true, pauseId: "p1", includePauseIds: true });
    // @ts-expect-error both at once
    void app.listPauses({ tenantId: "t1", allTenants: true });
    // @ts-expect-error allTenants is only ever true
    void app.listPauses({ allTenants: false });
  });
});
