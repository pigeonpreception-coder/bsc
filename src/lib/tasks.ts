import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import * as Sentry from "@sentry/nextjs";
import { SupabaseClient } from "@supabase/supabase-js";
import { createAnthropicClient, CLAUDE_MODEL } from "./anthropic";
import { createNotification } from "./notifications";
import { computeAutoStatus } from "./scorecard";

// For one call, its retries included. The library's own limit is 10 minutes,
// longer than the nightly job may run in all, so one stuck call would leave
// everyone after it without tasks.
const AI_CALL_TIMEOUT_MS = 60_000;

const showScore = (score: number | null | undefined) => (score == null ? "not measured yet" : `${score}%`);

// ─── Types ───────────────────────────────────────────────────

type TaskInput = {
  task_title: string;
  task_description: string;
  task_priority: "high" | "medium" | "low";
  linked_objective: string;
  linked_kpi: string;
};

const TASK_TOOL = {
  name: "submit_tasks",
  description: "Submit the daily task list.",
  input_schema: {
    type: "object" as const,
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            task_title: { type: "string" },
            task_description: { type: "string" },
            task_priority: { type: "string", enum: ["high", "medium", "low"] },
            linked_objective: { type: "string" },
            linked_kpi: { type: "string" },
          },
          required: ["task_title", "task_description", "task_priority", "linked_objective", "linked_kpi"],
        },
      },
    },
    required: ["tasks"],
  },
};

// ─── Rollover Unfinished Tasks ───────────────────────────────

export async function rolloverUnfinishedTasks(
  supabase: SupabaseClient,
  userId: string,
  tenantId: string
): Promise<number> {
  const today = new Date().toISOString().split("T")[0];

  // Find all unfinished tasks from yesterday or earlier
  const { data: unfinished, error: unfinishedError } = await supabase
    .from("daily_tasks")
    .select("*")
    .eq("user_id", userId)
    .eq("tenant_id", tenantId)
    .lt("task_date", today)
    .neq("status", "completed");
  if (unfinishedError) throw unfinishedError;

  if (unfinished.length === 0) return 0;

  // rollover_count differs per task, so the update itself
  // stays per-row — but the rollover_exceeded dedup-check-then-insert
  // doesn't need to (see below): collect candidates here, resolve them in
  // one batch after the loop instead of one SELECT COUNT + INSERT per task.
  const candidateAlerts: { tenant_id: string; position_id: string | null; alert_type: string; alert_message: string }[] = [];

  for (const task of unfinished) {
    const newRollover = (task.rollover_count ?? 0) + 1;
    // status is left alone: work in progress must not read as not started to
    // whoever assigned the task. The due date they set stays in original_date.
    const { error: rolloverError } = await supabase
      .from("daily_tasks")
      .update({
        task_date: today,
        rollover_count: newRollover,
      })
      .eq("id", task.id);
    if (rolloverError) throw rolloverError;

    if (newRollover >= 3) {
      candidateAlerts.push({
        tenant_id: tenantId,
        position_id: task.position_id,
        alert_type: "rollover_exceeded",
        alert_message: `Task "${task.task_title}" has been incomplete for ${newRollover} days`,
      });
    }
  }

  if (candidateAlerts.length > 0) {
    const { data: existingAlerts } = await supabase
      .from("performance_alerts")
      .select("alert_message")
      .eq("tenant_id", tenantId)
      .eq("alert_type", "rollover_exceeded")
      .eq("is_read", false)
      .in(
        "alert_message",
        candidateAlerts.map((a) => a.alert_message),
      );

    const existingMessages = new Set((existingAlerts ?? []).map((a) => a.alert_message));
    const newAlerts = candidateAlerts.filter((a) => !existingMessages.has(a.alert_message));
    if (newAlerts.length > 0) {
      const { error: alertsError } = await supabase.from("performance_alerts").insert(newAlerts);
      if (alertsError) throw alertsError;
    }
  }

  return unfinished.length;
}

// ─── Generate Daily Tasks ────────────────────────────────────

export async function generateDailyTasks(
  supabase: SupabaseClient,
  userId: string,
  tenantId: string,
  positionId: string
): Promise<number> {
  const today = new Date().toISOString().split("T")[0];

  // Check if already generated today
  const { count: existingCount, error: existingError } = await supabase
    .from("task_generation_log")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("generation_date", today);
  if (existingError) throw existingError;

  if (existingCount && existingCount > 0) return 0;

  // Rollover first
  const rolledOver = await rolloverUnfinishedTasks(supabase, userId, tenantId);

  // Load position info
  // Every read below feeds the prompt, so each one throws on error: the model
  // would otherwise be shown an empty scorecard and invent KPIs to match.
  const { data: position, error: positionError } = await supabase
    .from("org_positions")
    .select("*")
    .eq("id", positionId)
    .maybeSingle();
  if (positionError) throw positionError;

  if (!position) return 0;

  // Load individual scorecard, or office/dept if there is none
  const { data: scorecardLinks, error: linksError } = await supabase
    .from("position_scorecards")
    .select("scorecard_id, scorecard_scope")
    .eq("position_id", positionId)
    .order("created_at", { ascending: false });
  if (linksError) throw linksError;

  const scId = (scorecardLinks.find((l) => l.scorecard_scope === "individual") ?? scorecardLinks[0])?.scorecard_id;

  if (!scId) return 0;

  // Load BSC rows
  const { data: savedRows, error: bscRowsError } = await supabase
    .from("scorecard_rows")
    .select(
      "perspective, strategic_objective, kpi, actual, target, unit, lower_is_better, key_initiatives, measurement_frequency",
    )
    .eq("scorecard_id", scId);
  if (bscRowsError) throw bscRowsError;

  // Nothing to base tasks on: the model would make up KPIs of its own
  if (savedRows.length === 0) return 0;

  // Worked out here, as on the scorecard page: the saved status can be out of date
  const bscRows = savedRows.map((r) => ({
    ...r,
    status: computeAutoStatus(r.actual, r.target, r.lower_is_better ?? false, r.unit),
  }));

  // Load performance score
  const { data: perfScore, error: perfScoreError } = await supabase
    .from("performance_scores")
    .select("own_performance_score, composite_performance_score")
    .eq("position_id", positionId)
    .maybeSingle();
  if (perfScoreError) throw perfScoreError;

  // Load rolled-over tasks
  const { data: rolledOverTasks, error: rolledOverError } = await supabase
    .from("daily_tasks")
    .select("task_title, task_description, rollover_count")
    .eq("user_id", userId)
    .eq("task_date", today)
    .gt("rollover_count", 0);
  if (rolledOverError) throw rolledOverError;

  // Load plan info. A tenant can have more than one active plan: the newest wins.
  const { data: plan, error: planError } = await supabase
    .from("strategic_plans")
    .select("period_start, period_end")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (planError) throw planError;

  const kpiFigures = (status: string) =>
    bscRows
      .filter((r) => r.status === status)
      .map((r) => ({ kpi: r.kpi, actual: r.actual, target: r.target, unit: r.unit, lower_is_better: r.lower_is_better }));

  const fullName = [position.first_name, position.surname].filter(Boolean).join(" ") || position.job_title;

  const systemPrompt = `You are an AI performance coach embedded in a corporate Balanced Scorecard platform.
Generate a specific, actionable daily task list for a corporate employee based on their BSC and current performance.

RULES:
- Generate between 5 and 10 tasks for today
- Tasks must be specific and actionable — not vague
- Tasks must directly link to the user's BSC objectives and KPIs
- Off Track KPIs get HIGH priority tasks, At Risk get MEDIUM, On Track get LOW
- Tasks must match the user's authority level:
  * Executive: strategic reviews, stakeholder engagement, decision-making
  * Department Manager: team oversight, operational reviews, reporting
  * Section Supervisor: team coordination, process execution, quality checks
  * Individual Staff: specific daily deliverables, data entry, reports
- Do NOT generate vague tasks. Be specific like "Review Q3 sales pipeline and update CRM with 5 new prospects"
- Call submit_tasks with the result.`;

  const userPrompt = `User: ${fullName}
Job Title: ${position.job_title}
Role Level: ${position.position_type}
Department: ${position.office_department_name}
Today's Date: ${today}
${plan ? `Strategic Plan Period: ${plan.period_start} to ${plan.period_end}` : ""}

THEIR BALANCED SCORECARD:
${JSON.stringify(bscRows, null, 2)}

CURRENT PERFORMANCE SCORES:
- Own BSC Score: ${showScore(perfScore?.own_performance_score)}
- Composite Score: ${showScore(perfScore?.composite_performance_score)}
- Off Track KPIs: ${JSON.stringify(kpiFigures("off_track"))}
- At Risk KPIs: ${JSON.stringify(kpiFigures("at_risk"))}

ROLLED-OVER TASKS FROM PREVIOUS DAYS:
${JSON.stringify(rolledOverTasks)}

Generate today's task list now. Call submit_tasks.`;

  const anthropic = createAnthropicClient();
  const response = await anthropic.messages.create(
    {
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      tools: [TASK_TOOL],
      tool_choice: { type: "tool", name: "submit_tasks" },
      messages: [{ role: "user", content: `${systemPrompt}\n\n${userPrompt}` }],
    },
    { signal: AbortSignal.timeout(AI_CALL_TIMEOUT_MS) },
  );

  const toolUse = response.content.find((block) => block.type === "tool_use");
  if (!toolUse || toolUse.type !== "tool_use") throw new Error("The AI service returned no task list.");

  const tasks = (toolUse.input as { tasks: TaskInput[] }).tasks;

  // Insert tasks
  const taskInserts = tasks.map((t) => ({
    tenant_id: tenantId,
    user_id: userId,
    position_id: positionId,
    linked_objective: t.linked_objective,
    linked_kpi: t.linked_kpi,
    task_title: t.task_title,
    task_description: t.task_description,
    task_priority: t.task_priority,
    status: "untouched" as const,
    task_date: today,
    original_date: today,
    rollover_count: 0,
  }));

  if (taskInserts.length > 0) {
    const { error: tasksError } = await supabase.from("daily_tasks").insert(taskInserts);
    if (tasksError) throw tasksError;
  }

  // Log generation
  const { error: logError } = await supabase.from("task_generation_log").insert({
    tenant_id: tenantId,
    user_id: userId,
    generation_date: today,
    tasks_generated: tasks.length,
    tasks_rolled_over: rolledOver,
    ai_prompt_summary: `Generated ${tasks.length} tasks for ${fullName} (${position.position_type})`,
  });
  if (logError) throw logError;

  return tasks.length;
}

// ─── Weekly Advisory ─────────────────────────────────────────

/** Returns the new advisory's text, or "" when there was nothing to do: the
 * position is gone, or already has an advisory for this week. */
export async function generateWeeklyAdvisory(
  supabase: SupabaseClient,
  tenantId: string,
  positionId: string,
  companyName: string
): Promise<string> {
  // This week's Monday, worked out the same way as the dashboard that reads it
  const weekStart = new Date();
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  const weekStartStr = weekStart.toISOString().split("T")[0];

  // Checked before the AI call, so a re-run neither pays for nor emails a second one
  const { data: existing, error: existingError } = await supabase
    .from("weekly_advisories")
    .select("id")
    .eq("position_id", positionId)
    .eq("week_start", weekStartStr)
    .limit(1)
    .maybeSingle();
  if (existingError) throw existingError;

  if (existing) return "";

  const { data: position, error: positionError } = await supabase
    .from("org_positions")
    .select("*")
    .eq("id", positionId)
    .maybeSingle();
  if (positionError) throw positionError;

  if (!position) return "";

  const fullName = [position.first_name, position.surname].filter(Boolean).join(" ") || position.job_title;

  // Get current and last week scores
  const { data: currentScore, error: currentScoreError } = await supabase
    .from("performance_scores")
    .select("own_performance_score, composite_performance_score")
    .eq("position_id", positionId)
    .maybeSingle();
  if (currentScoreError) throw currentScoreError;

  const lastWeek = new Date();
  lastWeek.setDate(lastWeek.getDate() - 7);
  const { data: lastWeekHistory, error: historyError } = await supabase
    .from("performance_history")
    .select("composite_performance_score")
    .eq("position_id", positionId)
    .lte("snapshot_date", lastWeek.toISOString().split("T")[0])
    .order("snapshot_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (historyError) throw historyError;

  const thisWeekScore = currentScore?.composite_performance_score ?? null;
  const lastWeekScore = lastWeekHistory?.composite_performance_score ?? null;
  const trend =
    thisWeekScore === null || lastWeekScore === null
      ? "unknown, there are not two scores to compare"
      : thisWeekScore > lastWeekScore
        ? "improving"
        : thisWeekScore < lastWeekScore
          ? "declining"
          : "stable";

  // Load BSC for top/at-risk KPIs
  const { data: posScorecard, error: posScorecardError } = await supabase
    .from("position_scorecards")
    .select("scorecard_id")
    .eq("position_id", positionId)
    .limit(1)
    .maybeSingle();
  if (posScorecardError) throw posScorecardError;

  let topKpi = "N/A", atRiskKpi = "N/A";
  if (posScorecard) {
    const { data: rows, error: rowsError } = await supabase
      .from("scorecard_rows")
      .select("kpi, actual, target, unit, lower_is_better")
      .eq("scorecard_id", posScorecard.scorecard_id)
      .order("sort_order", { ascending: true });
    if (rowsError) throw rowsError;

    const kpiWithStatus = (status: string) =>
      rows.find((r) => computeAutoStatus(r.actual, r.target, r.lower_is_better ?? false, r.unit) === status)?.kpi;
    topKpi = kpiWithStatus("on_track") ?? "N/A";
    atRiskKpi = kpiWithStatus("off_track") ?? kpiWithStatus("at_risk") ?? "N/A";
  }

  const prompt = `You are a senior business performance advisor.
Write a brief (4–6 sentences) personalised weekly advisory note for ${fullName}, 
${position.job_title} at ${companyName}.

Last week's performance score: ${showScore(lastWeekScore)}
This week's score: ${showScore(thisWeekScore)}
Trend: ${trend}
Top performing KPI: ${topKpi}
Most at-risk KPI: ${atRiskKpi}

Write in a professional but direct tone.
Acknowledge what's going well, flag the most urgent performance risk, 
and give one specific strategic action they should prioritise this week.
Do not use bullet points. Write in paragraph form.`;

  const anthropic = createAnthropicClient();
  const response = await anthropic.messages.create(
    {
      model: CLAUDE_MODEL,
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    },
    { signal: AbortSignal.timeout(AI_CALL_TIMEOUT_MS) },
  );

  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { type: "text"; text: string }).text)
    .join("");
  // A blank row would count as this week's advisory and block a re-run
  if (!text.trim()) throw new Error("The AI service returned an empty advisory.");

  // Save advisory
  const { error: advisoryError } = await supabase.from("weekly_advisories").insert({
    tenant_id: tenantId,
    position_id: positionId,
    advisory_text: text,
    week_start: weekStartStr,
  });
  // Unique violation: an overlapping run saved this week's advisory first
  if (advisoryError?.code === "23505") return "";
  // Checked (not just for consistency): the notification below says "your
  // advisory is ready" — sending that after a failed insert would tell
  // someone to go look at an advisory that doesn't exist.
  if (advisoryError) throw advisoryError;

  if (position.user_id) {
    const { data: positionUser } = await supabase.from("users").select("email").eq("id", position.user_id).maybeSingle();

    await createNotification(supabase, {
      tenantId,
      userId: position.user_id,
      type: "weekly_advisory_ready",
      message: "Your weekly performance advisory is ready.",
      link: "/dashboard",
      email: positionUser?.email ? { to: positionUser.email, subject: "Your weekly performance advisory is ready" } : null,
    });
  }

  return text;
}

// ─── Cron Runs ───────────────────────────────────────────────

/** True when the AI service refused the account itself (bad key, no credit),
 * so every further call would fail the same way. */
export function isAiAccountError(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) return false;
  return [401, 402, 403].includes(err.status ?? 0) || /credit balance|billing|usage limits/i.test(err.message);
}

/** Supabase errors are plain objects, which String() turns into "[object Object]".
 * An AI service error's own message is the whole response body with its request
 * id, so the same failure would read differently for every person. */
export function errorMessage(err: unknown): string {
  const source = err instanceof Anthropic.APIError ? ((err.error as { error?: unknown } | undefined)?.error ?? err) : err;
  const message = (source as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : String(err);
}

/** The tenant's suspended and deactivated users, who may still hold a position. */
export async function loadInactiveUserIds(supabase: SupabaseClient, tenantId: string): Promise<Set<string>> {
  const { data, error } = await supabase.from("users").select("id").eq("tenant_id", tenantId).neq("status", "active");
  if (error) throw error;
  return new Set(data.map((u) => u.id as string));
}

export type FailedPositions = { failed: number; not_attempted: number; error: string };

/**
 * Runs `work` for one tenant's positions in turn. One person's failure doesn't
 * stop the others, unless the AI account itself was refused. Failures reach
 * Sentry as a single event per tenant; returns null when there were none.
 */
export async function runForEachPosition<P extends { id: string }>(
  job: string,
  tenantId: string,
  positions: P[],
  work: (position: P) => Promise<void>,
): Promise<FailedPositions | null> {
  const failedIds: string[] = [];
  const messages = new Set<string>();
  let firstError: unknown;
  let attempted = 0;

  for (const position of positions) {
    attempted++;
    try {
      await work(position);
    } catch (err) {
      if (failedIds.length === 0) firstError = err;
      failedIds.push(position.id);
      messages.add(errorMessage(err));
      if (isAiAccountError(err)) break;
    }
  }

  if (failedIds.length === 0) return null;

  const notAttempted = positions.length - attempted;
  Sentry.captureException(firstError, {
    extra: { context: job, tenantId, failedPositionIds: failedIds, notAttempted, messages: [...messages] },
  });
  return { failed: failedIds.length, not_attempted: notAttempted, error: [...messages].join("; ") };
}
