import OpenAI from "openai";
import { formatInTimeZone } from "date-fns-tz";
import {
  DEFAULT_TIMEZONE,
  getCloudAiApiKey,
  getCloudAiBaseUrl,
  getOpenAIFallbackModel,
  getOpenAIModel,
  isOpenAIConfigured,
} from "@/lib/config";
import type { AuthContext } from "@/lib/data/auth";
import {
  getChecklistItems,
  getPreferences,
  getProductivitySummary,
  listChecklists,
  listEvents,
  listProjects,
  listTasks,
} from "@/lib/data/repository";
import { listMemories } from "@/lib/data/memories";
import {
  type AgentMode,
  isWriteTool,
  modeAllowsTool,
  modeSystemAddon,
  suggestFollowUps,
  toolActivityLabel,
} from "./agent-mode";
import { blocksFromToolCalls } from "./blocks";
import {
  interpretationBlock,
  resolveInterpretation,
} from "./interpretation";
import { rewriteIntent } from "./intent";
import { runLocalCommand } from "./local-agent";
import {
  lastTurnSummary,
  pendingRequestSummary,
  pruneContext,
  trimMessagesForModel,
} from "./conversation-context";
import {
  formatMemoriesForPrompt,
  retrieveRelevantMemories,
} from "./memory";
import { executeTool, TOOL_DEFINITIONS } from "./tools";
import type { Project, Task, UserMemory } from "@/types";
import type {
  AgentStep,
  AssistantBlock,
  Board,
  ConversationContext,
  ScheduleQueryResult,
} from "./types";
import { emptyContext } from "./types";
import { understandInput } from "./understand";
import { applyUndoEntry, snapshotForUndo, undoEntryFor } from "./undo";
import { friendlyFailure, humanizeError } from "./user-messages";

/** Attach Google-like "I think you mean" block when local NLU corrected spelling. */
function attachInterpretation(
  userMessage: string,
  blocks: AssistantBlock[]
): AssistantBlock[] {
  if (blocks.some((block) => block.type === "interpretation")) return blocks;
  const decision = resolveInterpretation(userMessage);
  // Clarifications short-circuit inside the local agent before writes.
  if (decision.clarification) return blocks;
  const block = interpretationBlock(decision);
  return block ? [block, ...blocks] : blocks;
}

const MAX_TOOL_ROUNDS = 12;
const REQUEST_TIMEOUT_MS = 45000;

export type AgentStreamEvent =
  | { type: "status"; status: "thinking" | "working" }
  | { type: "delta"; text: string }
  | { type: "tool"; name: string; label: string; status: "running" | "done" | "error" };

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AgentResult {
  message: string;
  blocks: AssistantBlock[];
  context: ConversationContext;
  toolCalls: {
    name: string;
    arguments: Record<string, unknown>;
    success: boolean;
    result: unknown;
    error?: string;
  }[];
  mode: "model" | "local";
  agentMode: AgentMode;
  followUps: string[];
  openaiConfigured: boolean;
  demoFallback?: boolean;
  error?: string;
}

function buildSystemPrompt(
  auth: AuthContext,
  timezone: string,
  context: ConversationContext,
  agentMode: AgentMode = "agent",
  customInstructions?: string,
  memoryBlock?: string,
  density: "normal" | "minimal" = "normal"
): string {
  const now = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd HH:mm zzz");
  const focus = context.focus
    ? `${context.focus.kind} “${context.focus.label}” (${context.focus.id})`
    : "none";
  const tasks = (context.lastTasks ?? [])
    .slice(0, density === "minimal" ? 3 : 5)
    .map((task, index) => `${index + 1}. ${task.title} (${task.id})`)
    .join("\n");
  const memoriesSection =
    density === "minimal"
      ? ""
      : memoryBlock?.trim()
        ? `\n${memoryBlock.trim()}\n`
        : "";
  const custom =
    customInstructions?.trim() && density !== "minimal"
      ? `\n## User custom instructions\n${customInstructions.trim().slice(0, 600)}\n`
      : "";

  // Keep the cloud prompt lean for Groq free-tier TPM (~8k). Phrasebook dumps
  // were pushing single requests over the limit even before tool results.
  if (density === "minimal") {
    return `You are LifePilot, a task-manager assistant. Use tools for real data; never invent records. Reply in plain English.

User: ${auth.profile.full_name ?? auth.email}
Timezone: ${timezone}
Now: ${now}
${modeSystemAddon(agentMode)}
Focus: ${focus}
Last project: ${context.lastProject ? `${context.lastProject.name} (${context.lastProject.id})` : "none"}
Last turn: ${lastTurnSummary(context.lastTurn)}
Pending: ${pendingRequestSummary(context.pendingRequest)}
Recent tasks:
${tasks || "none"}

Rules: questions→query tools (not create); "it/that"→focus/last tasks; task titles must be short action phrases (e.g. Do homework); deletes need confirmation; schedule periods use query_schedule; never claim success without a tool result.`;
  }

  return `You are LifePilot — a sharp, practical task-manager assistant. Own NLU and tool calling from the raw user text. Talk clearly and concretely; no jargon about APIs/tools.

## Behavior
- Greetings/chat/help → short natural reply; do not invent tasks.
- Lookups/questions ("is it urgent?", "what's left today") → query/search tools; do not create.
- Clear remember/schedule/list requests → create/update with tools.
- Negation ("don't add…") → do not create. Tentative "I might…" → ask before saving.
- "I gotta finish X" → complete existing work, not create "finish X".
- Plan/prioritize → query_schedule first, then ordered subtasks with time + priority + one next action. Plans are not saved until the user asks.
- Task titles: clean action phrases ("Do homework", "Buy milk") — never "the task of…", "remind me to…".
- Mentally fix typos; never lecture about spelling. Ambiguous dates → one short question.

User: ${auth.profile.full_name ?? auth.email}
Timezone: ${timezone}
Now: ${now}
${modeSystemAddon(agentMode)}${custom}
## Context (temporary)
Focus: ${focus}
Last project: ${context.lastProject ? `${context.lastProject.name} (${context.lastProject.id})` : "none"}
Last checklist: ${context.lastChecklist ? `${context.lastChecklist.title} (${context.lastChecklist.id})` : "none"}
Last turn: ${lastTurnSummary(context.lastTurn)}
Pending: ${pendingRequestSummary(context.pendingRequest)}
Recent tasks:
${tasks || "none"}
${memoriesSection}
## Hard rules
1. Never invent tasks/events/projects/deadlines — only tool results count.
2. Period questions (today/tomorrow/this week/next month/overdue/no deadline) → query_schedule.
3. Tasks without deadlines are not due today; skip completed as unfinished.
4. Resolve "it/that/the second one" from Focus/last tasks; ask if several matches.
5. Corrections update the focused record — do not duplicate.
6. Deletes require confirmation + confirmed=true.
7. After writes, report only what tools verified.
8. Memories/preferences only when the user explicitly asks to save/forget.`;
}

async function loadRelevantMemoryBlock(
  auth: AuthContext,
  userMessage: string
): Promise<{ block: string; memories: UserMemory[] }> {
  const all = await listMemories(auth);
  const retrieved = retrieveRelevantMemories(all, userMessage);
  return {
    block: formatMemoriesForPrompt(retrieved),
    memories: retrieved.all,
  };
}

async function loadBoard(auth: AuthContext): Promise<Board> {
  const prefs = await getPreferences(auth);
  const timezone = prefs.timezone || auth.profile.timezone || DEFAULT_TIMEZONE;
  const [tasks, projects, checklists, events] = await Promise.all([
    listTasks({ limit: 200 }, auth),
    listProjects(auth),
    listChecklists(auth),
    listEvents({ limit: 200 }, auth),
  ]);
  const withItems = await Promise.all(
    checklists.map(async (checklist) => ({
      ...checklist,
      items: await getChecklistItems(checklist.id, auth),
    }))
  );
  return {
    tasks,
    projects,
    checklists: withItems,
    events,
    timezone,
    weekStartsOn: prefs.week_starts_on ?? 1,
    now: new Date(),
    defaultDuration: prefs.default_task_duration_minutes ?? 45,
    workStart: prefs.preferred_working_hours_start,
    workEnd: prefs.preferred_working_hours_end,
  };
}

function rememberUndo(
  context: ConversationContext,
  name: string,
  args: Record<string, unknown>,
  before: unknown,
  result: unknown
) {
  const entry = undoEntryFor(name, args, before, result);
  if (!entry) return;
  context.undo = [entry, ...(context.undo ?? [])].slice(0, 8);
}

async function trackedTool(
  name: string,
  args: Record<string, unknown>,
  auth: AuthContext,
  context: ConversationContext
) {
  if (name === "undo_last_change") {
    const entry = context.undo?.[0];
    if (!entry) {
      return { success: false, result: null, error: "There is nothing to undo in this conversation." };
    }
    const applied = await applyUndoEntry(entry, auth);
    if (!applied.success) return applied;
    context.undo = context.undo!.slice(1);
    return {
      success: true,
      result: { undone: entry.label, result: applied.result },
      error: undefined,
    };
  }
  const before = await snapshotForUndo(name, args, auth);
  const executed = await executeTool(name, args, auth);
  if (executed.success) {
    rememberUndo(context, name, args, before, executed.result);
    absorbRecord(context, name, executed.result);
  }
  return executed;
}

function absorbRecord(context: ConversationContext, name: string, result: unknown) {
  if (!result || typeof result !== "object") return;
  if (name === "create_task" || name === "update_task" || name === "complete_task" || name === "get_task") {
    const task = result as Task;
    if (!task.id || !task.title) return;
    context.focus = { kind: "task", id: task.id, label: task.title, detail: task.due_date };
    context.lastTasks = [
      { id: task.id, title: task.title },
      ...(context.lastTasks ?? []).filter((item) => item.id !== task.id),
    ].slice(0, 20);
  }
  if (name === "create_project" || name === "update_project") {
    const project = result as Project;
    if (!project.id || !project.name) return;
    context.focus = {
      kind: "project",
      id: project.id,
      label: project.name,
      detail: project.deadline,
    };
    context.lastProject = { id: project.id, name: project.name };
  }
  if (name === "move_tasks_to_project") {
    const payload = result as { project?: Project; updated?: Task[] };
    if (payload.project?.id && payload.project.name) {
      context.focus = {
        kind: "project",
        id: payload.project.id,
        label: payload.project.name,
        detail: payload.project.deadline,
      };
      context.lastProject = { id: payload.project.id, name: payload.project.name };
    }
    if (Array.isArray(payload.updated)) {
      for (const task of payload.updated.slice(0, 8)) {
        if (!task.id || !task.title) continue;
        context.lastTasks = [
          { id: task.id, title: task.title },
          ...(context.lastTasks ?? []).filter((item) => item.id !== task.id),
        ].slice(0, 20);
      }
    }
  }
  if (
    name === "create_checklist" ||
    name === "add_checklist_items" ||
    name === "complete_checklist_items"
  ) {
    const payload = result as {
      checklist?: { id: string; title: string };
      all_items?: { id: string; title: string }[];
      items?: { id: string; title: string }[];
    };
    if (!payload.checklist) return;
    context.lastChecklist = { id: payload.checklist.id, title: payload.checklist.title };
    context.focus = { kind: "checklist", id: payload.checklist.id, label: payload.checklist.title };
    const items = payload.all_items ?? payload.items ?? [];
    if (items.length && "is_completed" in (items[0] ?? {})) {
      context.lastItems = items.map((item) => ({
        id: item.id,
        title: item.title,
        checklist_id: payload.checklist!.id,
      }));
    }
  }
  if (name === "query_schedule") {
    const schedule = result as ScheduleQueryResult;
    if (Array.isArray(schedule.tasks)) {
      context.lastTasks = schedule.tasks.slice(0, 20).map((task) => ({
        id: task.id,
        title: task.title,
      }));
    }
  }
}

function contextLines(context: ConversationContext): ConversationContext {
  return pruneContext({
    ...emptyContext(),
    ...context,
    lastTasks: context.lastTasks ?? [],
    lastItems: context.lastItems ?? [],
    undo: context.undo ?? [],
  });
}

function toolLabel(name: string): string {
  const labels: Record<string, string> = {
    create_task: "creating a task",
    update_task: "updating a task",
    complete_task: "completing a task",
    delete_task: "deleting a task",
    create_checklist: "creating a checklist",
    update_checklist: "updating a checklist",
    manage_checklist_items: "updating checklist items",
    add_checklist_items: "adding checklist items",
    complete_checklist_items: "completing checklist items",
    delete_checklist: "deleting a checklist",
    create_project: "creating a project",
    update_project: "updating a project",
    delete_project: "deleting a project",
    move_tasks_to_project: "moving tasks into a project",
    create_event: "saving an event",
    update_event: "updating an event",
    delete_event: "deleting an event",
    undo_last_change: "undoing the last change",
    query_schedule: "checking your schedule",
    search_records: "searching your saved items",
  };
  return labels[name] ?? "that change";
}

type StreamToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

function errorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

/** Primary model failures that should retry on the configured fallback model. */
export function shouldFallbackModel(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return false;
  const status = errorStatus(error);
  // 404: model missing. 413: TPM / request too large. 429: rate limit. 5xx: upstream.
  if (status === 404 || status === 413 || status === 429) return true;
  if (typeof status === "number" && status >= 500 && status <= 599) return true;
  if (error instanceof OpenAI.NotFoundError) return true;
  return /404|413|429|rate.?limit|model[_ ]?not[_ ]?found|does not exist|request too large|tokens per minute|\bTPM\b|5\d\d|internal server|service unavailable|overloaded|stream|ECONNRESET|ECONNREFUSED|socket hang up|premature close|incomplete|network/i.test(
    errorMessage(error)
  );
}

function compactTaskForModel(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    due_date: task.due_date,
    project_id: task.project_id,
  };
}

/** Shrink tool payloads sent back into the model context (UI still gets full results). */
export function compactToolResultForModel(name: string, result: unknown): unknown {
  if (result == null) return result;

  if (name === "query_schedule" && typeof result === "object") {
    const schedule = result as ScheduleQueryResult;
    return {
      period: schedule.period,
      timezone: schedule.timezone,
      estimated_minutes: schedule.estimated_minutes,
      completed_omitted: schedule.completed_omitted,
      tasks: (schedule.tasks ?? []).slice(0, 12).map(compactTaskForModel),
      overdue_tasks: (schedule.overdue_tasks ?? []).slice(0, 6).map(compactTaskForModel),
      events: (schedule.events ?? []).slice(0, 6).map((event) => ({
        id: event.id,
        title: event.title,
        start_at: event.start_at,
        end_at: event.end_at,
      })),
      projects: (schedule.projects ?? []).slice(0, 5).map((project) => ({
        id: project.id,
        name: project.name,
        deadline: project.deadline,
        status: project.status,
      })),
    };
  }

  if (name === "list_tasks" && Array.isArray(result)) {
    return (result as Task[]).slice(0, 15).map(compactTaskForModel);
  }

  if (name === "list_events" && Array.isArray(result)) {
    return (result as { id: string; title: string; start_at?: string; end_at?: string }[])
      .slice(0, 8)
      .map((event) => ({
        id: event.id,
        title: event.title,
        start_at: event.start_at,
        end_at: event.end_at,
      }));
  }

  if (name === "search_records" && typeof result === "object") {
    const payload = result as Record<string, unknown>;
    const trimList = (value: unknown, map: (item: Record<string, unknown>) => unknown) =>
      Array.isArray(value)
        ? value.slice(0, 8).map((item) => map(item as Record<string, unknown>))
        : value;
    return {
      ...payload,
      tasks: trimList(payload.tasks, (task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date,
      })),
      projects: trimList(payload.projects, (project) => ({
        id: project.id,
        name: project.name,
        deadline: project.deadline,
      })),
      checklists: trimList(payload.checklists, (checklist) => ({
        id: checklist.id,
        title: checklist.title,
      })),
      events: trimList(payload.events, (event) => ({
        id: event.id,
        title: event.title,
        start_at: event.start_at,
      })),
    };
  }

  if (name === "get_productivity_summary" && typeof result === "object") {
    const summary = result as Record<string, unknown>;
    const slimTasks = (value: unknown) =>
      Array.isArray(value)
        ? value.slice(0, 8).map((item) => compactTaskForModel(item as Task))
        : value;
    return {
      ...summary,
      today_tasks: slimTasks(summary.today_tasks),
      overdue_tasks: slimTasks(summary.overdue_tasks),
      upcoming_events: Array.isArray(summary.upcoming_events)
        ? summary.upcoming_events.slice(0, 8)
        : summary.upcoming_events,
    };
  }

  try {
    const encoded = JSON.stringify(result);
    if (encoded.length <= 2200) return result;
    return {
      truncated: true,
      note: "Result truncated for model context; UI still has the full data.",
      preview: encoded.slice(0, 1600),
    };
  } catch {
    return { note: "Result omitted (could not serialize)." };
  }
}

function compactChatMessages(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  aggressive = false
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const maxToolChars = aggressive ? 900 : 1800;
  const maxSystemChars = aggressive ? 2500 : 4500;
  const maxTextChars = aggressive ? 600 : 1200;
  const compacted = messages.map((message) => {
    if (message.role === "system" && typeof message.content === "string") {
      if (message.content.length <= maxSystemChars) return message;
      return {
        ...message,
        content:
          message.content.slice(0, maxSystemChars) +
          "\n\n[System prompt truncated for model size limits.]",
      };
    }
    if (message.role === "tool" && typeof message.content === "string") {
      if (message.content.length <= maxToolChars) return message;
      return {
        ...message,
        content: JSON.stringify({
          truncated: true,
          preview: message.content.slice(0, maxToolChars - 80),
        }),
      };
    }
    if (
      (message.role === "user" || message.role === "assistant") &&
      typeof message.content === "string" &&
      message.content.length > maxTextChars
    ) {
      return {
        ...message,
        content: `${message.content.slice(0, maxTextChars - 24)}\n…[trimmed]`,
      };
    }
    return message;
  });

  if (!aggressive) return compacted;

  // Drop older user/assistant turns; keep system + latest user + current tool round.
  const system = compacted.filter((message) => message.role === "system");
  const tools = compacted.filter((message) => message.role === "tool");
  const assistantsWithTools = compacted.filter(
    (message) =>
      message.role === "assistant" &&
      Array.isArray((message as { tool_calls?: unknown[] }).tool_calls) &&
      ((message as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) > 0
  );
  const users = compacted.filter((message) => message.role === "user");
  const latestUser = users.length ? [users[users.length - 1]] : [];
  const latestAssistantTools = assistantsWithTools.length
    ? [assistantsWithTools[assistantsWithTools.length - 1]]
    : [];
  return [...system, ...latestUser, ...latestAssistantTools, ...tools.slice(-4)];
}

function summarizeScheduleForUser(result: ScheduleQueryResult): string {
  const label = result.period?.label ?? "your schedule";
  const tasks = result.tasks ?? [];
  const overdue = result.overdue_tasks ?? [];
  const events = result.events ?? [];
  if (!tasks.length && !overdue.length && !events.length) {
    return `I checked ${label}: nothing open showed up.`;
  }
  const lines: string[] = [`Here's what I found for ${label}:`];
  if (overdue.length) {
    lines.push(
      `Overdue (${overdue.length}): ${overdue
        .slice(0, 5)
        .map((task) => task.title)
        .join(", ")}${overdue.length > 5 ? "…" : ""}`
    );
  }
  if (tasks.length) {
    lines.push(
      `Tasks (${tasks.length}): ${tasks
        .slice(0, 8)
        .map((task) =>
          task.priority === "urgent" || task.priority === "high"
            ? `${task.title} (${task.priority})`
            : task.title
        )
        .join(", ")}${tasks.length > 8 ? "…" : ""}`
    );
  }
  if (events.length) {
    lines.push(
      `Events (${events.length}): ${events
        .slice(0, 5)
        .map((event) => event.title)
        .join(", ")}${events.length > 5 ? "…" : ""}`
    );
  }
  const urgent = [...overdue, ...tasks].filter(
    (task) => task.priority === "urgent" || task.priority === "high"
  );
  if (urgent.length) {
    lines.push(
      `Urgent/high priority: ${urgent
        .slice(0, 5)
        .map((task) => task.title)
        .join(", ")}.`
    );
  } else if (tasks.length || overdue.length) {
    lines.push("Nothing marked urgent or high priority in that view.");
  }
  return lines.join("\n");
}

const RATE_LIMIT_RETRY_NOTE =
  "I hit a temporary AI rate limit finishing the reply — wait a moment and retry if you need more detail.";

/** After tools succeed but the model fails to finish, surface the tool results helpfully. */
export function messageAfterPartialTools(
  calls: AgentResult["toolCalls"],
  rawError: string
): string {
  const succeeded = calls.filter((call) => call.success);
  const schedule = succeeded.find((call) => call.name === "query_schedule");
  if (schedule?.result && typeof schedule.result === "object") {
    return `${summarizeScheduleForUser(schedule.result as ScheduleQueryResult)}\n\n${RATE_LIMIT_RETRY_NOTE}`;
  }

  const listed = succeeded.find((call) => call.name === "list_tasks");
  if (listed && Array.isArray(listed.result)) {
    const tasks = listed.result as Task[];
    const urgent = tasks.filter((task) => task.priority === "urgent" || task.priority === "high");
    if (!tasks.length) {
      return "I checked your tasks and nothing matched. Wait a moment and retry with a different filter if needed.";
    }
    const headline = urgent.length
      ? `Urgent/high: ${urgent
          .slice(0, 5)
          .map((task) => task.title)
          .join(", ")}.`
      : `I found ${tasks.length} task(s); none are marked urgent/high.`;
    return `${headline}\n\n${RATE_LIMIT_RETRY_NOTE}`;
  }

  const searched = succeeded.find((call) => call.name === "search_records");
  if (searched?.result && typeof searched.result === "object") {
    const payload = searched.result as { tasks?: Task[] };
    const tasks = payload.tasks ?? [];
    if (tasks.length) {
      return `I found: ${tasks
        .slice(0, 5)
        .map((task) => `${task.title}${task.priority ? ` (${task.priority})` : ""}`)
        .join(", ")}.\n\n${RATE_LIMIT_RETRY_NOTE}`;
    }
  }

  const writes = succeeded.filter((call) => isWriteTool(call.name));
  const reads = succeeded.filter((call) => !isWriteTool(call.name));
  if (writes.length) {
    return `I completed ${writes.map((call) => toolLabel(call.name)).join(", ")}, but the AI reply step hit a rate limit (${humanizeError(rawError)}). Your saved changes above should still be there — wait a moment and retry if you need a fuller summary.`;
  }
  if (reads.length) {
    return `I looked that up (${reads.map((call) => toolLabel(call.name)).join(", ")}), but the AI reply step hit a rate limit before I could finish explaining. ${humanizeError(rawError)} Wait a moment and retry if the cards above aren't enough.`;
  }
  return `${humanizeError(rawError)} Nothing was changed. Wait a moment and retry.`;
}

function isRateLimitError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 429 || status === 413) return true;
  return /429|413|rate.?limit|request too large|tokens per minute|\bTPM\b/i.test(
    errorMessage(error)
  );
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function streamChatCompletion(
  client: OpenAI,
  params: Omit<OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, "stream">,
  options: {
    onDelta?: (text: string) => void;
    signal?: AbortSignal;
  }
): Promise<{
  content: string;
  tool_calls: StreamToolCall[];
  model: string;
}> {
  const run = async (
    model: string,
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]
  ) => {
    const stream = await client.chat.completions.create(
      {
        ...params,
        model,
        messages,
        stream: true,
      },
      { signal: options.signal }
    );

    let content = "";
    const toolCalls = new Map<number, StreamToolCall>();

    try {
      for await (const chunk of stream) {
        if (options.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const delta = chunk.choices[0]?.delta;
        if (!delta) continue;

        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          options.onDelta?.(delta.content);
        }

        if (delta.tool_calls) {
          for (const part of delta.tool_calls) {
            const existing = toolCalls.get(part.index) ?? {
              id: "",
              type: "function" as const,
              function: { name: "", arguments: "" },
            };
            if (part.id) existing.id = part.id;
            if (part.function?.name) existing.function.name += part.function.name;
            if (part.function?.arguments) {
              existing.function.arguments += part.function.arguments;
            }
            toolCalls.set(part.index, existing);
          }
        }
      }
    } catch (streamError) {
      // Incomplete/broken streams should trigger fallback when possible.
      if (
        !(streamError instanceof DOMException && streamError.name === "AbortError") &&
        shouldFallbackModel(streamError)
      ) {
        throw streamError;
      }
      if (streamError instanceof DOMException && streamError.name === "AbortError") {
        throw streamError;
      }
      // Treat unexpected stream failures as fallback-eligible.
      throw streamError;
    }

    return {
      content,
      tool_calls: [...toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => call)
        .filter((call) => call.id && call.function.name),
      model,
    };
  };

  try {
    return await run(params.model, params.messages);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;

    // Brief pause + one retry on 429/413 before switching models (free-tier TPM window).
    let primaryError = error;
    if (isRateLimitError(error) && params.model) {
      try {
        console.warn(
          `[ai/agent] model "${params.model}" rate-limited (${errorMessage(error).slice(0, 120)}); short retry`
        );
        await sleep(700, options.signal);
        return await run(
          params.model,
          compactChatMessages(params.messages, true)
        );
      } catch (retryError) {
        if (retryError instanceof DOMException && retryError.name === "AbortError") {
          throw retryError;
        }
        primaryError = retryError;
      }
    }

    const fallback = getOpenAIFallbackModel();
    if (
      !fallback ||
      params.model === fallback ||
      !shouldFallbackModel(primaryError)
    ) {
      throw primaryError;
    }
    const status = errorStatus(primaryError);
    const msg = errorMessage(primaryError);
    // 413/TPM / 429: use aggressively compacted context on openai/gpt-oss-20b.
    const preferAggressive =
      status === 413 ||
      status === 429 ||
      /413|429|request too large|tokens per minute|\bTPM\b|rate.?limit/i.test(msg);
    console.warn(
      `[ai/agent] model "${params.model}" failed (${msg.slice(0, 160)}); falling back to "${fallback}"`
    );
    try {
      return await run(
        fallback,
        compactChatMessages(params.messages, preferAggressive)
      );
    } catch (fallbackError) {
      if (
        fallbackError instanceof DOMException &&
        fallbackError.name === "AbortError"
      ) {
        throw fallbackError;
      }
      if (shouldFallbackModel(fallbackError)) {
        console.warn(
          `[ai/agent] fallback "${fallback}" still failing (${errorMessage(fallbackError).slice(0, 120)}); retrying with compacted context`
        );
        await sleep(500, options.signal);
        return await run(fallback, compactChatMessages(params.messages, true));
      }
      throw fallbackError;
    }
  }
}

export async function runAgent(
  messages: ChatMessage[],
  auth: AuthContext,
  options?: {
    context?: ConversationContext;
    confirm?: { tool: string; args: Record<string, unknown> };
    dismissPending?: boolean;
    agentMode?: AgentMode;
    customInstructions?: string;
    onEvent?: (event: AgentStreamEvent) => void;
    signal?: AbortSignal;
  }
): Promise<AgentResult> {
  const context = contextLines(options?.context ?? {});
  const openaiConfigured = isOpenAIConfigured();
  const toolCalls: AgentResult["toolCalls"] = [];
  const agentSteps: AgentStep[] = [];
  const agentMode: AgentMode = options?.agentMode ?? "agent";
  const prefs = await getPreferences(auth);
  const timezone = prefs.timezone || auth.profile.timezone || DEFAULT_TIMEZONE;
  const emit = options?.onEvent;
  const signal = options?.signal;
  const userMessage =
    [...(messages ?? [])].reverse().find((message) => message.role === "user")?.content ?? "";
  const memoryPack = await loadRelevantMemoryBlock(auth, userMessage);
  const memoryBlock = memoryPack.block;

  const finish = (
    message: string,
    extra: Partial<AgentResult> = {}
  ): AgentResult => {
    const baseBlocks = [...(extra.blocks ?? [])];
    if (agentSteps.length) {
      baseBlocks.unshift({
        type: "steps",
        title: agentMode === "plan" ? "Plan investigation" : "Agent activity",
        steps: agentSteps,
      });
    }
    const followUps =
      extra.followUps ??
      suggestFollowUps({
        userMessage,
        assistantMessage: message,
        toolNames: toolCalls.map((call) => call.name),
        agentMode,
      });
    if (followUps.length) {
      baseBlocks.push({ type: "followups", suggestions: followUps });
    }
    return {
      message,
      blocks: baseBlocks,
      context,
      toolCalls,
      mode: extra.mode ?? (openaiConfigured ? "model" : "local"),
      agentMode,
      followUps,
      openaiConfigured,
      demoFallback: extra.demoFallback,
      error: extra.error,
    };
  };

  const ensureNotAborted = () => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
  };

  emit?.({ type: "status", status: "thinking" });

  if (options?.dismissPending) {
    context.pending = null;
    context.pendingInterpretation = null;
    return finish("Cancelled. I did not change anything.");
  }

  // Resolve a pending "Did you mean …?" before the model or local path acts.
  if (context.pendingInterpretation) {
    const answer = userMessage.trim().toLowerCase();
    if (/^(?:yes|yeah|yep|yup|sure|correct|right|exactly|please|ok|okay|do it|go ahead|confirm)\b/.test(answer)) {
      const accepted = context.pendingInterpretation.acceptedText;
      context.pendingInterpretation = null;
      return runAgent(
        [...messages.slice(0, -1), { role: "user", content: accepted }],
        auth,
        { ...options, context }
      );
    }
    if (/^(?:no|nope|nah|cancel|never ?mind|wrong|incorrect)\b/.test(answer)) {
      context.pendingInterpretation = null;
      return finish("Got it — I left everything as it is. Tell me what you meant.");
    }
    // Rephrased — drop the pending ask and continue with the new text.
    context.pendingInterpretation = null;
  }

  // Ambiguous spelling (e.g. "next weak") — ask before any tools run.
  {
    const decision = resolveInterpretation(userMessage);
    if (decision.clarification) {
      context.pendingInterpretation = {
        question: decision.clarification,
        acceptedText: decision.interpreted.replace(/\.$/, ""),
      };
      const block = interpretationBlock(decision);
      return finish(decision.clarification, {
        blocks: block ? [block] : [],
        mode: openaiConfigured ? "model" : "local",
      });
    }
  }

  if (options?.confirm) {
    if (agentMode !== "agent") {
      return finish("Switch to Agent mode to confirm deletes. Nothing was changed.");
    }
    const allowed = new Set([
      "delete_task",
      "delete_checklist",
      "delete_project",
      "delete_event",
    ]);
    if (!allowed.has(options.confirm.tool)) {
      return finish("That confirmation is not for a delete, so I did not change anything.", {
        error: "unsupported_confirm",
      });
    }
    emit?.({ type: "status", status: "working" });
    const executed = await trackedTool(
      options.confirm.tool,
      { ...options.confirm.args, confirmed: true },
      auth,
      context
    );
    toolCalls.push({
      name: options.confirm.tool,
      arguments: options.confirm.args,
      success: executed.success,
      result: executed.result,
      error: executed.error,
    });
    context.pending = null;
    if (!executed.success) {
      return finish(friendlyFailure("delete that", executed.error), {
        error: executed.error,
      });
    }
    return finish("Deleted.", {
      blocks: [{ type: "notice", tone: "success", text: "Deleted." }],
    });
  }

  const runTool = async (name: string, args: Record<string, unknown>) => {
    if (!modeAllowsTool(agentMode, name)) {
      const blocked = {
        success: false as const,
        result: null,
        error:
          agentMode === "plan"
            ? "Plan mode is read-only. Switch to Agent mode to make changes."
            : "Ask mode is read-only. Switch to Agent mode to make changes.",
      };
      emit?.({
        type: "tool",
        name,
        label: toolActivityLabel(name),
        status: "error",
      });
      agentSteps.push({
        name,
        label: toolActivityLabel(name),
        status: "error",
      });
      return blocked;
    }

    const label = toolActivityLabel(name);
    emit?.({ type: "tool", name, label, status: "running" });
    const step: AgentStep = { name, label, status: "running" };
    agentSteps.push(step);

    const executed = await trackedTool(name, args, auth, context);
    step.status = executed.success ? "done" : "error";
    emit?.({
      type: "tool",
      name,
      label,
      status: executed.success ? "done" : "error",
    });
    return executed;
  };

  const runLocal = async (demoFallback: boolean): Promise<AgentResult> => {
    emit?.({ type: "status", status: "working" });

    // Plan mode without cloud model: describe the interpreted action, don't write.
    if (agentMode === "plan") {
      const understood = understandInput(userMessage);
      const rewritten =
        understood.kind === "command" ? understood.text : rewriteIntent(userMessage);
      return finish(
        [
          "Plan mode — I won't change anything yet.",
          "",
          `Interpreted request: ${rewritten || userMessage}`,
          "",
          "Suggested steps:",
          "1. Confirm the records involved (search / schedule check).",
          "2. Apply the create / update / complete actions in Agent mode.",
          "3. Verify the result and offer undo if needed.",
          "",
          "Say /agent and repeat the request (or tap Agent) when you want me to execute.",
        ].join("\n"),
        { mode: "local", demoFallback }
      );
    }

    const board = await loadBoard(auth);
    board.memories = memoryPack.memories;
    ensureNotAborted();
    const local = await runLocalCommand(userMessage, context, board, async (name, args) => {
      ensureNotAborted();
      if (agentMode === "ask" && isWriteTool(name)) {
        return {
          success: false,
          result: null,
          error: "Ask mode is read-only. Switch to Agent mode to make changes.",
        };
      }
      const executed = await runTool(name, args);
      toolCalls.push({
        name,
        arguments: args,
        success: executed.success,
        result: executed.result,
        error: executed.error,
      });
      return executed;
    });
    const undo = context.undo;
    Object.assign(context, local.context);
    context.undo = undo;

    if (
      agentMode === "ask" &&
      toolCalls.some((call) => isWriteTool(call.name) && !call.success)
    ) {
      return finish(
        `${local.message}\n\n(Ask mode is read-only — switch to Agent to make changes.)`,
        {
          blocks: attachInterpretation(userMessage, local.blocks),
          mode: "local",
          demoFallback,
        }
      );
    }

    return finish(local.message, {
      blocks: attachInterpretation(userMessage, local.blocks),
      mode: "local",
      demoFallback,
    });
  };

  if (!openaiConfigured) {
    return runLocal(true);
  }

  const client = new OpenAI({
    apiKey: getCloudAiApiKey(),
    baseURL: getCloudAiBaseUrl(),
    timeout: REQUEST_TIMEOUT_MS,
    // Avoid SDK auto-retries that burn Groq TPM before our explicit 120b→20b fallback.
    maxRetries: 0,
  });

  const availableTools = TOOL_DEFINITIONS.filter((tool) =>
    modeAllowsTool(agentMode, tool.function.name)
  );
  const history = trimMessagesForModel(messages);
  const openaiMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: buildSystemPrompt(
        auth,
        timezone,
        context,
        agentMode,
        options?.customInstructions,
        memoryBlock
      ),
    },
    ...history.map((message) => ({
      role: message.role as "user" | "assistant",
      content: message.content,
    })),
  ];

  try {
    let model = getOpenAIModel();
    const primaryModel = model;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      ensureNotAborted();
      emit?.({ type: "status", status: round === 0 ? "thinking" : "working" });

      const streamed = await streamChatCompletion(
        client,
        {
          model,
          messages: openaiMessages,
          tools: availableTools as unknown as OpenAI.Chat.Completions.ChatCompletionTool[],
          tool_choice: "auto",
          // Slightly warmer than pure deterministic for natural conversation;
          // still low enough for reliable tool choice and factual replies.
          temperature: 0.35,
        },
        {
          signal,
          onDelta: (text) => emit?.({ type: "delta", text }),
        }
      );
      // Stick with the model that succeeded (primary or 20b fallback).
      // Once on fallback, shrink the system prompt for later rounds to stay under TPM.
      if (streamed.model !== primaryModel && model === primaryModel) {
        openaiMessages[0] = {
          role: "system",
          content: buildSystemPrompt(
            auth,
            timezone,
            context,
            agentMode,
            options?.customInstructions,
            memoryBlock,
            "minimal"
          ),
        };
      }
      model = streamed.model;

      if (!streamed.content && !streamed.tool_calls.length) {
        return finish("I didn't get a usable reply just now. Your data was not changed.", {
          error: "empty_completion",
        });
      }

      if (!streamed.tool_calls.length) {
        return finish(streamed.content.trim() || "Done.", {
          blocks: attachInterpretation(
            userMessage,
            blocksFromToolCalls(toolCalls, timezone)
          ),
          mode: "model",
        });
      }

      openaiMessages.push({
        role: "assistant",
        content: streamed.content || null,
        tool_calls: streamed.tool_calls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: {
            name: call.function.name,
            arguments: call.function.arguments,
          },
        })),
      });

      emit?.({ type: "status", status: "working" });

      for (const call of streamed.tool_calls) {
        ensureNotAborted();
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }

        const executed = await runTool(call.function.name, args);
        toolCalls.push({
          name: call.function.name,
          arguments: args,
          success: executed.success,
          result: executed.result,
          error: executed.error,
        });

        openaiMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({
            success: executed.success,
            result: compactToolResultForModel(call.function.name, executed.result),
            error: executed.error,
          }),
        });
      }

      // Next completion includes tool schemas + results — shrink prompt/history so
      // the follow-up stays under Groq free-tier TPM (~8k).
      openaiMessages[0] = {
        role: "system",
        content: buildSystemPrompt(
          auth,
          timezone,
          context,
          agentMode,
          options?.customInstructions,
          memoryBlock,
          "minimal"
        ),
      };
      const systemMsg = openaiMessages[0];
      const latestUserMsg = [...openaiMessages]
        .reverse()
        .find((message) => message.role === "user");
      const toolRound = openaiMessages.filter(
        (message) =>
          message.role === "tool" ||
          (message.role === "assistant" &&
            Array.isArray((message as { tool_calls?: unknown[] }).tool_calls) &&
            ((message as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) > 0)
      );
      openaiMessages.length = 0;
      openaiMessages.push(systemMsg);
      if (latestUserMsg) openaiMessages.push(latestUserMsg);
      // Keep only the latest assistant tool_calls + matching tool messages.
      const lastAssistantIdx = toolRound
        .map((message, index) => ({ message, index }))
        .filter(
          ({ message }) =>
            message.role === "assistant" &&
            Array.isArray((message as { tool_calls?: unknown[] }).tool_calls)
        )
        .at(-1)?.index;
      if (typeof lastAssistantIdx === "number") {
        openaiMessages.push(...toolRound.slice(lastAssistantIdx));
      }
    }

    const succeeded = toolCalls.filter((call) => call.success);
    const failed = toolCalls.filter((call) => !call.success);
    let message: string;
    if (succeeded.length && failed.length) {
      message = `I made some progress (${succeeded.map((call) => toolLabel(call.name)).join(", ")}), but I had to stop before finishing everything. Please tell me what you'd like me to continue with.`;
    } else if (succeeded.length) {
      message = `I finished ${succeeded.map((call) => toolLabel(call.name)).join(", ")}, then had to stop. Tell me if you need anything else.`;
    } else {
      message = "I had to stop before finishing, and nothing was changed.";
    }
    return finish(message, {
      blocks: attachInterpretation(
        userMessage,
        blocksFromToolCalls(toolCalls, timezone)
      ),
      error: "max_rounds",
      mode: "model",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      const succeeded = toolCalls.filter((call) => call.success);
      return finish(
        succeeded.length
          ? `I stopped as requested. Some earlier changes may already be saved (${succeeded.map((call) => toolLabel(call.name)).join(", ")}).`
          : "I stopped as requested. Nothing new was saved from this reply.",
        {
          blocks: attachInterpretation(
            userMessage,
            blocksFromToolCalls(toolCalls, timezone)
          ),
          error: "aborted",
          mode: "model",
        }
      );
    }
    const raw = error instanceof Error ? error.message : "AI request failed";
    console.error("[ai/agent]", raw);

    // If tools already ran (e.g. schedule check), return their results helpfully
    // instead of swallowing them under a generic "AI unavailable" line.
    if (toolCalls.some((call) => call.success)) {
      return finish(messageAfterPartialTools(toolCalls, raw), {
        blocks: attachInterpretation(
          userMessage,
          blocksFromToolCalls(toolCalls, timezone)
        ),
        error: raw,
        mode: "model",
      });
    }

    // Local NLU is fallback-only: use it only when the Groq/cloud API is
    // unreachable (or otherwise failed) before any tool calls ran.
    if (userMessage.trim()) {
      try {
        const local = await runLocal(true);
        return {
          ...local,
          message: `${local.message}`,
          error: raw,
          demoFallback: true,
        };
      } catch (fallbackError) {
        console.error("[ai/agent] local fallback failed", fallbackError);
      }
    }

    return finish(`${humanizeError(raw)} Nothing was changed.`, {
      blocks: attachInterpretation(
        userMessage,
        blocksFromToolCalls(toolCalls, timezone)
      ),
      error: raw,
      mode: "model",
    });
  }
}

export async function generateDailyBriefing(auth: AuthContext): Promise<string> {
  const summary = await getProductivitySummary(auth);
  const fallback = [
    `You have ${summary.today_tasks.length} task(s) due today`,
    `${summary.overdue_tasks.length} overdue`,
    `and ${summary.upcoming_events.length} upcoming event(s).`,
    summary.overdue_tasks.length
      ? `Prioritize: ${summary.overdue_tasks
          .slice(0, 3)
          .map((task) => task.title)
          .join(", ")}.`
      : "No overdue work.",
  ].join(" ");

  if (!isOpenAIConfigured()) {
    return `${fallback} The language model is not configured, so this briefing is built from saved records.`;
  }

  try {
    const result = await runAgent(
      [
        {
          role: "user",
          content:
            "Write a concise daily briefing from my saved records. Call query_schedule for today and mention overdue work separately. Do not invent tasks.",
        },
      ],
      auth
    );
    return result.message || fallback;
  } catch {
    return fallback;
  }
}
