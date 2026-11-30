export type RunStatus = "queued" | "running" | "done" | "stuck" | "error" | "timeout" | "limited" | "cancelled";

export interface TokenCounts {
  calls: number;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

export interface Run {
  id: number;
  task_id: number;
  attempt: number;
  status: RunStatus;
  instructions: string;
  timeout_min: number;
  resumed_from_run_id: number | null;
  session_id: string | null;
  run_dir: string | null;
  summary: string | null;
  error: string | null;
  exit_code: number | null;
  resets_at: string | null;
  account_name: string | null;
  // Tokens the run used, from Claude Code's session files, once it has ended.
  token_usage: { total: TokenCounts; models: Record<string, TokenCounts> } | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  queue_position: number | null;
}

export interface Task {
  id: number;
  title: string;
  prompt: string;
  type: string | null;
  priority: number;
  model: string;
  effort: string;
  source: "ui" | "api" | "slack";
  source_label: string;
  slack_url: string | null;
  created_at: string;
  latest_run: Run;
  runs: Run[];
  // Why the task can't be continued (its conversation was deleted), or null if it can.
  continue_blocked: string | null;
  // Its latest attempt failed (error, stuck or timed out) and it can be continued.
  can_retry: boolean;
}

export interface TaskListItem {
  id: number;
  title: string;
  type: string | null;
  priority: number;
  model: string;
  effort: string;
  created_at: string;
  source_label: string;
  can_retry: boolean;
  latest_run: Pick<
    Run,
    "id" | "attempt" | "status" | "summary" | "error" | "created_at" | "started_at" | "ended_at" | "resets_at" | "queue_position"
  >;
}

export interface RetryResult {
  retried: number[];
  skipped: { id: number; reason: string }[];
}

export function retryTasks(taskIds: number[]): Promise<RetryResult> {
  return api<RetryResult>("/api/tasks/retry", { method: "POST", body: { task_ids: taskIds } });
}

export interface TimelineEntry {
  at: string | null;
  kind: "prompt" | "text" | "thinking" | "tool_use" | "tool_result";
  text?: string;
  tool?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
}

export interface ApiKey {
  id: number;
  name: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface Settings {
  max_concurrency: number;
  default_model: string;
  default_effort: string;
  default_priority: number;
  default_timeout_min: number;
  keep_weekly_pct: number;
  keep_5h_pct: number;
  alert_channel: string;
  public_url: string;
  alert_statuses: string[];
  alert_pause_after_min: number;
  alert_pause_every_min: number;
  alert_no_accounts: boolean;
  alert_account_repair: boolean;
}

export interface Account {
  id: number;
  name: string;
  config_dir: string;
  enabled: boolean;
  role: "main" | "fallback";
  is_main: boolean;
  // Claude's usual folder, which can't be removed.
  is_default: boolean;
  folder_exists: boolean;
  state: string;
  next: boolean;
  // Its share of new runs this hour, in proportion to its plan, or null when it has none.
  share_pct: number | null;
  // Runs at once Arjun aims for on it this hour.
  target_runs: number;
  // Percent of the week (and of the 5-hour window) Arjun can still use, less than 0 when it's into
  // what's left to the owner. Null without that limit.
  spare_week_pct: number | null;
  spare_5h_pct: number | null;
  // What a fallback leaves its owner by the weekly reset: their expected use, and the buffer.
  owner_week_pct: number;
  keep_week_pct: number;
  // A fallback owner's usual week, and the days of readings it's learned from (0: still a guess).
  owner_usual_week_pct: number | null;
  learned_days: number | null;
  running: number;
  plan_tier: string | null;
  plan_size: number;
  plan_size_set: number | null;
  plan_size_auto: number;
  limited_until: string | null;
  login_error: string | null;
  // When the saved login ends for good; soon is within the few days a Slack heads-up is sent.
  login_ends_at: string | null;
  login_ends_soon: boolean;
  five_hour_pct: number | null;
  // False when the plan has only the weekly limit (verified Ultra).
  five_hour_limit: boolean;
  five_hour_resets_at: string | null;
  seven_day_pct: number | null;
  seven_day_resets_at: string | null;
  // False when the plan has only the 5-hour limit (Enterprise).
  weekly_limit: boolean;
  usage_checked_at: string | null;
  usage_error: string | null;
}

export interface Plugin {
  source: string;
  dir: string;
  name: string | null;
  version: string | null;
  commit: string | null;
  committed_at: string | null;
  checked_at: string | null;
  error: string | null;
}

export interface Tools {
  plugins: Plugin[];
  mytribe: { email: string | null; roles: string[]; checked_at: string | null; error: string | null };
  slack: { configured: boolean; user: string | null; team: string | null; checked_at: string | null; error: string | null };
}

export interface Meta {
  models: string[];
  efforts: string[];
  defaults: { model: string; effort: string; priority: number; timeout_min: number };
}

export interface QueueStatus {
  running: number;
  queued: number;
  max_concurrency: number;
  queue_paused: boolean;
  paused_until: string | null;
  paused_reason: string | null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setOnUnauthorized(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? "GET";
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    // Every change is sent as JSON; the server rejects anything else from the browser.
    headers: method === "GET" ? {} : { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/auth/login") onUnauthorized();
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return data as T;
}
