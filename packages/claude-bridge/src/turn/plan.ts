// Execution plan state tracker for Claude's TodoWrite, TaskCreate, and TaskUpdate tools.
// Maintains a bounded ordered step list across tool calls within the session and produces
// normalized PlanStep snapshots for Pamu's `planUpdated` event.
import type { PlanStep, PlanStepStatus } from "@pamu/contracts";
import { asRecord } from "@/util";

/** Maximum execution plan steps retained in memory per session to prevent unbounded growth. */
export const MAX_PLAN_STEPS = 256;

/**
 * Stateful execution plan tracker reconciling Claude's full-list TodoWrite
 * and incremental TaskCreate/TaskUpdate tool calls into bounded ordered PlanStep lists.
 */
export class PlanTracker {
  private steps: PlanStep[] = [];
  private nextId = 1;

  // Normalizes native Claude task status strings into Pamu's three-state PlanStepStatus.
  private normalizeStatus(raw: unknown): PlanStepStatus {
    if (typeof raw !== "string") return "pending";
    switch (raw.trim().toLowerCase()) {
      case "completed":
      case "done":
        return "completed";
      case "in_progress":
      case "inprogress":
      case "running":
        return "in_progress";
      default:
        return "pending";
    }
  }

  // Applies one tool call if it mutates the task/todo plan, returning the updated step list when changed.
  applyToolUse(
    toolName: string,
    input: Record<string, unknown> | undefined,
  ): PlanStep[] | null {
    if (!input) return null;
    const normalized = toolName.trim().toLowerCase();
    if (normalized === "todowrite") {
      return this.applyTodoWrite(input);
    }
    if (normalized === "taskcreate") {
      return this.applyTaskCreate(input);
    }
    if (normalized === "taskupdate") {
      return this.applyTaskUpdate(input);
    }
    return null;
  }

  // Replaces the current plan with the items declared in a TodoWrite tool call.
  private applyTodoWrite(input: Record<string, unknown>): PlanStep[] | null {
    if (!Array.isArray(input.todos)) return null;
    const next: PlanStep[] = [];
    for (const [index, entry] of input.todos.entries()) {
      const record = asRecord(entry);
      if (!record) continue;
      const content =
        (typeof record.content === "string" && record.content.trim()) ||
        (typeof record.subject === "string" && record.subject.trim()) ||
        "";
      if (!content) continue;
      const id =
        typeof record.id === "string" && record.id.trim()
          ? record.id.trim()
          : String(index + 1);
      next.push({
        id,
        content,
        status: this.normalizeStatus(record.status),
      });
    }
    this.steps = next;
    this.trimToCap();
    // Keep sequential ID allocation above existing TodoWrite entries so subsequent TaskCreate calls do not collide.
    let maxNumeric = this.steps.length;
    for (const step of this.steps) {
      const numeric = Number(step.id);
      if (Number.isInteger(numeric) && numeric > maxNumeric) {
        maxNumeric = numeric;
      }
    }
    this.nextId = Math.max(this.nextId, maxNumeric + 1);
    return this.snapshot();
  }

  // Appends a newly created task step from TaskCreate and assigns a stable sequential ID.
  private applyTaskCreate(input: Record<string, unknown>): PlanStep[] | null {
    const content =
      (typeof input.subject === "string" && input.subject.trim()) ||
      (typeof input.content === "string" && input.content.trim()) ||
      (typeof input.description === "string" && input.description.trim()) ||
      "";
    if (!content) return null;
    const explicitId =
      typeof input.id === "string" && input.id.trim()
        ? input.id.trim()
        : typeof input.taskId === "string" && input.taskId.trim()
          ? input.taskId.trim()
          : null;
    const id = explicitId ?? String(this.nextId++);
    // Keep sequential counter above any explicit numeric ID to prevent collisions.
    const numeric = Number(id);
    if (Number.isInteger(numeric) && numeric >= this.nextId) {
      this.nextId = numeric + 1;
    }
    this.steps.push({
      id,
      content,
      status: this.normalizeStatus(input.status),
    });
    this.trimToCap();
    return this.snapshot();
  }

  // Updates or deletes an existing step referenced by TaskUpdate.
  private applyTaskUpdate(input: Record<string, unknown>): PlanStep[] | null {
    const rawId = input.taskId ?? input.id;
    const taskId =
      typeof rawId === "string"
        ? rawId.trim()
        : typeof rawId === "number"
          ? String(rawId)
          : "";
    if (!taskId) return null;
    const idx = this.steps.findIndex((step) => step.id === taskId);
    const rawStatus =
      typeof input.status === "string" ? input.status.trim().toLowerCase() : "";
    if (rawStatus === "deleted") {
      if (idx === -1) return null;
      this.steps.splice(idx, 1);
      return this.snapshot();
    }
    const updatedContent =
      (typeof input.subject === "string" && input.subject.trim()) ||
      (typeof input.content === "string" && input.content.trim()) ||
      undefined;
    if (idx === -1) {
      if (!updatedContent) return null;
      this.steps.push({
        id: taskId,
        content: updatedContent,
        status: this.normalizeStatus(input.status),
      });
      this.trimToCap();
      return this.snapshot();
    }
    const existing = this.steps[idx];
    this.steps[idx] = {
      id: existing.id,
      content: updatedContent ?? existing.content,
      status:
        input.status !== undefined
          ? this.normalizeStatus(input.status)
          : existing.status,
    };
    return this.snapshot();
  }

  // Enforces `MAX_PLAN_STEPS` by evicting the oldest completed step first, falling back to oldest overall.
  private trimToCap() {
    while (this.steps.length > MAX_PLAN_STEPS) {
      const completedIdx = this.steps.findIndex(
        (step) => step.status === "completed",
      );
      this.steps.splice(completedIdx !== -1 ? completedIdx : 0, 1);
    }
  }

  // Returns a shallow copy of the current ordered step list.
  private snapshot(): PlanStep[] {
    return this.steps.map((step) => ({ ...step }));
  }
}
