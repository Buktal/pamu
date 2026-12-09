/**
 * Behavior tests for thread-level execution plan summary derivation and active step targeting.
 */
import { describe, expect, test } from "bun:test";
import type { ExecutionPlan } from "@pamu/contracts";
import { summarizeExecutionPlan } from "@/features/threads/turn/ExecutionPlanCapsule";

describe("executionPlanModel", () => {
  test("returns null when thread has no plan or an empty step list", () => {
    expect(summarizeExecutionPlan(null)).toBeNull();
    expect(
      summarizeExecutionPlan({
        explanation: "Empty",
        steps: [],
        updatedAt: 1000,
      }),
    ).toBeNull();
  });

  test("tracks in-progress counts and points activeStepId to the first in_progress step", () => {
    const plan: ExecutionPlan = {
      explanation: "Roll out turn items",
      updatedAt: 2000,
      steps: [
        { id: "s1", content: "Schema", status: "completed" },
        { id: "s2", content: "Adapters", status: "completed" },
        { id: "s3", content: "Tool UI", status: "in_progress" },
        { id: "s4", content: "Verification", status: "pending" },
      ],
    };

    expect(summarizeExecutionPlan(plan)).toEqual({
      completedCount: 2,
      totalCount: 4,
      allCompleted: false,
      activeStepIndex: 2,
      activeStepId: "s3",
    });
  });

  test("preserves completed status (e.g. 7/7) without hiding the plan capsule", () => {
    const plan: ExecutionPlan = {
      explanation: null,
      updatedAt: 3000,
      steps: [
        { id: "s1", content: "Inspect", status: "completed" },
        { id: "s2", content: "Ship", status: "completed" },
      ],
    };

    expect(summarizeExecutionPlan(plan)).toEqual({
      completedCount: 2,
      totalCount: 2,
      allCompleted: true,
      activeStepIndex: -1,
      activeStepId: null,
    });
  });
});
