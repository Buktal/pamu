// Unit tests for bounded Claude bridge PlanTracker step retention across TodoWrite, TaskCreate, and TaskUpdate.
import { describe, expect, test } from "bun:test";
import { MAX_PLAN_STEPS, PlanTracker } from "@/turn/plan";

describe("PlanTracker bounded step retention", () => {
  test("bounds TodoWrite lists and evicts completed steps before active ones", () => {
    const tracker = new PlanTracker();
    const todos = Array.from({ length: MAX_PLAN_STEPS + 20 }, (_, i) => ({
      id: String(i + 1),
      content: `Step ${i + 1}`,
      status: i < 20 ? "completed" : "pending",
    }));
    const snapshot = tracker.applyToolUse("TodoWrite", { todos });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.length).toBe(MAX_PLAN_STEPS);
    expect(snapshot?.every((step) => step.status === "pending")).toBe(true);
    expect(snapshot?.[0]?.id).toBe("21");
  });

  test("bounds incremental TaskCreate and TaskUpdate insertions to MAX_PLAN_STEPS", () => {
    const tracker = new PlanTracker();
    let last: ReturnType<PlanTracker["applyToolUse"]> = null;
    for (let i = 1; i <= MAX_PLAN_STEPS + 15; i += 1) {
      last = tracker.applyToolUse("TaskCreate", {
        subject: `Task ${i}`,
        status: i <= 5 ? "completed" : "in_progress",
      });
    }
    expect(last?.length).toBe(MAX_PLAN_STEPS);
    // Completed steps 1..5 were evicted first, followed by oldest active steps 6..15.
    expect(last?.[0]?.content).toBe("Task 16");

    const updated = tracker.applyToolUse("TaskUpdate", {
      taskId: "extra-task",
      subject: "Late inserted task",
      status: "pending",
    });
    expect(updated?.length).toBe(MAX_PLAN_STEPS);
    expect(updated?.[updated.length - 1]?.id).toBe("extra-task");
  });
});
