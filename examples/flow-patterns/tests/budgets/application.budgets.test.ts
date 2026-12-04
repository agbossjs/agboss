import { describe, expect, it } from "vitest";
import { usd } from "@agboss/core/units";
import {
  CreditExecutionBudget,
  TopicResearchExecutionBudget,
} from "../../src/budgets/application.budgets.js";

describe("budgets (#261): the credit desk's own execution budget, the tenant's day", () => {
  it("a budget's maxSpend() is a plain method", () => {
    expect(new CreditExecutionBudget().maxSpend()).toBe(usd(0.05));
  });

  it("the recursive topic research spends from one pass: its cap is the larger one", () => {
    expect(new TopicResearchExecutionBudget().maxSpend()).toBe(usd(2));
  });
});
