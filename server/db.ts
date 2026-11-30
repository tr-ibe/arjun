import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { savedSessionIds } from "./session_cleanup.js";

export type RunStatus =
  | "queued"
  | "running"
  | "done"
  | "stuck"
  | "error"
  | "timeout"
  | "limited"
  | "cancelled";

export interface TaskRow {
  id: number;
  title: string;
  prompt: string;
  type: string | null;
  priority: number;
  model: string;
  effort: string;
  source: "ui" | "api" | "slack";
  api_key_id: number | null;
  created_at: string;
}

export interface RunRow {
  id: number;
  task_id: number;
  attempt: number;
  status: RunStatus;
  instructions: string;
  timeout_min: number;
  resumed_from_run_id: number | null;
  session_id: string | null;
  run_dir: string | null;
  pid: number | null;
  summary: string | null;
  error: string | null;
  exit_code: number | null;
  resets_at: string | null;
  account_id: number | null;
  // When this run's Claude conversation was deleted from disk. Its task can't be continued after that.
  history_removed_at: string | null;
  // The tokens the run used, per model, as JSON (run_usage.ts). Null until it ends, or if Claude saved none.
  token_usage: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

// A Claude login. Each one lives in its own config folder. The mains take runs before the fallbacks;
// `position` is the order they were added in.
export interface AccountRow {
  id: number;
  name: string;
  config_dir: string;
  role: "main" | "fallback";
  position: number;
  enabled: number;
  limited_until: string | null;
  login_error: string | null;
  login_error_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  seven_day_pct: number | null;
  seven_day_resets_at: string | null;
  usage_checked_at: string | null;
  usage_error: string | null;
  // The rate-limit tier saved with the login, and a plan size set in Settings over the one it implies.
  plan_tier: string | null;
  plan_size: number | null;
  // When the saved login ends for good, from the login itself.
  login_ends_at: string | null;
  created_at: string;
}

export interface ApiKeyRow {
  id: number;
  name: string;
  key_prefix: string;
  key_hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(join(config.dataDir, "arjun.db"));
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    key_prefix   TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id         INTEGER PRIMARY KEY,
    title      TEXT NOT NULL,
    prompt     TEXT NOT NULL,
    type       TEXT,
    priority   INTEGER NOT NULL,
    model      TEXT NOT NULL,
    effort     TEXT NOT NULL,
    source     TEXT NOT NULL,
    api_key_id INTEGER REFERENCES api_keys(id),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id                  INTEGER PRIMARY KEY,
    task_id             INTEGER NOT NULL REFERENCES tasks(id),
    attempt             INTEGER NOT NULL,
    status              TEXT NOT NULL,
    instructions        TEXT NOT NULL,
    timeout_min         REAL NOT NULL,
    resumed_from_run_id INTEGER REFERENCES runs(id),
    session_id          TEXT,
    run_dir             TEXT,
    pid                 INTEGER,
    summary             TEXT,
    error               TEXT,
    exit_code           INTEGER,
    resets_at           TEXT,
    created_at          TEXT NOT NULL,
    started_at          TEXT,
    ended_at            TEXT
  );

  -- Claude logins, tried in position order. limited_until is set when Claude says the limit was hit;
  -- login_error when a run found the login no longer works. The rest is the last usage reading.
  CREATE TABLE IF NOT EXISTS accounts (
    id                  INTEGER PRIMARY KEY,
    name                TEXT NOT NULL UNIQUE,
    config_dir          TEXT NOT NULL UNIQUE,
    position            INTEGER NOT NULL,
    enabled             INTEGER NOT NULL DEFAULT 1,
    limited_until       TEXT,
    login_error         TEXT,
    login_error_at      TEXT,
    five_hour_pct       REAL,
    five_hour_resets_at TEXT,
    seven_day_pct       REAL,
    seven_day_resets_at TEXT,
    usage_checked_at    TEXT,
    usage_error         TEXT,
    created_at          TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- A Slack thread and the task that holds its conversation, one to one.
  CREATE TABLE IF NOT EXISTS slack_threads (
    task_id   INTEGER PRIMARY KEY REFERENCES tasks(id),
    channel   TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    permalink TEXT,
    UNIQUE (channel, thread_ts)
  );

  -- Every Slack message handed to a run, so one Slack delivers twice is handled once.
  CREATE TABLE IF NOT EXISTS slack_messages (
    channel    TEXT NOT NULL,
    ts         TEXT NOT NULL,
    run_id     INTEGER NOT NULL REFERENCES runs(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (channel, ts)
  );

  -- Every usage reading of every account, so routing can learn how much a run uses and how each
  -- fallback's owner uses their account through the week. Kept for LEARN_DAYS and a bit.
  CREATE TABLE IF NOT EXISTS usage_readings (
    account_id          INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    at                  TEXT NOT NULL,
    five_hour_pct       REAL,
    five_hour_resets_at TEXT,
    seven_day_pct       REAL,
    seven_day_resets_at TEXT
  );

  CREATE INDEX IF NOT EXISTS usage_readings_at ON usage_readings(at);
  CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id);
  CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
  CREATE INDEX IF NOT EXISTS runs_started ON runs(started_at);
  CREATE INDEX IF NOT EXISTS tasks_type ON tasks(type);
`);

// Columns added after the first release.
const runColumns = (db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name);
if (!runColumns.includes("account_id")) db.exec("ALTER TABLE runs ADD COLUMN account_id INTEGER REFERENCES accounts(id)");
if (!runColumns.includes("token_usage")) db.exec("ALTER TABLE runs ADD COLUMN token_usage TEXT");
if (!runColumns.includes("history_removed_at")) {
  db.exec("ALTER TABLE runs ADD COLUMN history_removed_at TEXT");
  // Conversations deleted before Arjun kept track: any finished run whose session file is already gone.
  const saved = savedSessionIds(join(config.claudeConfigDir, "projects"));
  const finished = db
    .prepare(
      `SELECT id, session_id FROM runs
        WHERE session_id IS NOT NULL AND started_at IS NOT NULL AND status NOT IN ('queued', 'running')`,
    )
    .all() as { id: number; session_id: string }[];
  const mark = db.prepare("UPDATE runs SET history_removed_at = ? WHERE id = ?");
  const at = new Date().toISOString();
  db.transaction(() => {
    for (const r of finished) if (!saved.has(r.session_id)) mark.run(at, r.id);
  })();
}
const accountColumns = (db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
if (!accountColumns.includes("plan_tier")) db.exec("ALTER TABLE accounts ADD COLUMN plan_tier TEXT");
if (!accountColumns.includes("plan_size")) db.exec("ALTER TABLE accounts ADD COLUMN plan_size REAL");
if (!accountColumns.includes("login_ends_at")) db.exec("ALTER TABLE accounts ADD COLUMN login_ends_at TEXT");
if (!accountColumns.includes("role")) {
  // Before roles, Claude's usual folder was the one main account and every other was a fallback.
  db.exec("ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'fallback'");
  db.prepare("UPDATE accounts SET role = 'main' WHERE config_dir = ?").run(config.claudeConfigDir);
}

export const now = () => new Date().toISOString();

export function getTask(id: number): TaskRow | undefined {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
}

export function getRun(id: number): RunRow | undefined {
  return db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
}

export function runsForTask(taskId: number): RunRow[] {
  return db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY attempt").all(taskId) as RunRow[];
}

export function latestRun(taskId: number): RunRow | undefined {
  return db
    .prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY attempt DESC LIMIT 1")
    .get(taskId) as RunRow | undefined;
}

export function updateRun(id: number, fields: Partial<RunRow>): void {
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE runs SET ${sets} WHERE id = @id`).run({ ...fields, id });
}

export function insertTask(fields: {
  title: string;
  prompt: string;
  type: string | null;
  priority: number;
  model: string;
  effort: string;
  source: TaskRow["source"];
  api_key_id: number | null;
  timeout_min: number;
}): number {
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO tasks (title, prompt, type, priority, model, effort, source, api_key_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.title,
        fields.prompt,
        fields.type,
        fields.priority,
        fields.model,
        fields.effort,
        fields.source,
        fields.api_key_id,
        now(),
      );
    const id = Number(info.lastInsertRowid);
    insertRun({ task_id: id, instructions: fields.prompt, timeout_min: fields.timeout_min });
    return id;
  })();
}

export function insertRun(fields: {
  task_id: number;
  instructions: string;
  timeout_min: number;
  resumed_from_run_id?: number | null;
}): RunRow {
  const attempt =
    ((db.prepare("SELECT MAX(attempt) AS n FROM runs WHERE task_id = ?").get(fields.task_id) as { n: number | null })
      .n ?? 0) + 1;
  const info = db
    .prepare(
      `INSERT INTO runs (task_id, attempt, status, instructions, timeout_min, resumed_from_run_id, created_at)
       VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
    )
    .run(fields.task_id, attempt, fields.instructions, fields.timeout_min, fields.resumed_from_run_id ?? null, now());
  return getRun(Number(info.lastInsertRowid))!;
}
