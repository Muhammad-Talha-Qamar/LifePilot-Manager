import { describe, expect, it } from "vitest";
import {
  compactToolResultForModel,
  messageAfterPartialTools,
  shouldFallbackModel,
} from "./agent";
import type { Task } from "@/types";
import type { ScheduleQueryResult } from "./types";

describe("shouldFallbackModel", () => {
  it("falls back on 413/429/5xx and TPM messages", () => {
    expect(shouldFallbackModel({ status: 413, message: "Request too large" })).toBe(true);
    expect(shouldFallbackModel({ status: 429, message: "rate limit" })).toBe(true);
    expect(shouldFallbackModel({ status: 503, message: "unavailable" })).toBe(true);
    expect(
      shouldFallbackModel(
        new Error(
          "413 Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000"
        )
      )
    ).toBe(true);
    expect(shouldFallbackModel(new Error("stream interrupted"))).toBe(true);
  });

  it("does not fall back on user abort", () => {
    expect(shouldFallbackModel(new DOMException("Aborted", "AbortError"))).toBe(false);
  });
});

describe("compactToolResultForModel", () => {
  it("keeps schedule/task context compact for the model", () => {
    const fat: ScheduleQueryResult = {
      period: { kind: "today", label: "Today", from: "2026-12-12", to: "2026-12-12" },
      timezone: "UTC",
      tasks: Array.from({ length: 40 }, (_, i): Task => ({
        id: `t${i}`,
        user_id: "u",
        title: `Task ${i}`,
        description: "x".repeat(500),
        status: "todo",
        priority: i === 0 ? "urgent" : "medium",
        due_date: "2026-12-12",
        due_time: null,
        category: null,
        project_id: null,
        checklist_id: null,
        tags: [],
        estimated_minutes: 30,
        completed_at: null,
        created_at: "2026-12-12T00:00:00Z",
        updated_at: "2026-12-12T00:00:00Z",
      })),
      overdue_tasks: [],
      events: [],
      projects: [],
      completed_omitted: 0,
      estimated_minutes: 100,
    };

    const compact = compactToolResultForModel("query_schedule", fat) as {
      tasks: unknown[];
    };
    expect(compact.tasks).toHaveLength(12);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(fat).length / 2);
    expect(JSON.stringify(compact)).not.toContain("xxxxx");
  });
});

describe("messageAfterPartialTools", () => {
  it("summarizes schedule results and asks the user to wait and retry", () => {
    const message = messageAfterPartialTools(
      [
        {
          name: "query_schedule",
          arguments: {},
          success: true,
          result: {
            period: { kind: "today", label: "Today", from: "2026-12-12", to: "2026-12-12" },
            timezone: "UTC",
            tasks: [
              {
                id: "t1",
                user_id: "u",
                title: "Do homework",
                description: null,
                status: "todo",
                priority: "urgent",
                due_date: "2026-12-12",
                due_time: null,
                category: null,
                project_id: null,
                checklist_id: null,
                tags: [],
                estimated_minutes: 30,
                completed_at: null,
                created_at: "2026-12-12T00:00:00Z",
                updated_at: "2026-12-12T00:00:00Z",
              } satisfies Task,
            ],
            overdue_tasks: [],
            events: [],
            projects: [],
            completed_omitted: 0,
            estimated_minutes: 30,
          } satisfies ScheduleQueryResult,
        },
      ],
      "429 rate limit"
    );
    expect(message).toMatch(/Do homework/i);
    expect(message).toMatch(/urgent/i);
    expect(message).toMatch(/wait a moment and retry/i);
  });
});
