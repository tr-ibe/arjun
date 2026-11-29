import type { FastifyBaseLogger } from "fastify";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountDir, readLogin } from "./account_dir.js";
import { config, SECRET_ENV } from "./config.js";
import { db, now, type AccountRow } from "./db.js";
import { detectUsageLimit } from "./limit.js";
import { learn, LEARN_DAYS, sumOver, type Learned } from "./forecast.js";
import {
  currentPct,
  detectLoginFailure,
  nextFreeAt,
  hasFiveHourLimit,
  hasWeeklyLimit,
  parseUsage,
  plan,
  planSizeFromTier,
  RECENT_MS,
  type AccountState,
} from "./routing.js";
import { getSettings, ValidationError } from "./settings.js";

const CHECK_EVERY_MS = 60_000;
// The usage endpoint rate-limits, so each account is read only as often as routing needs it: the
// account new runs go to and accounts with runs on them every few minutes, the rest now and then.
const ACTIVE_CHECK_EVERY_MS = 3 * 60_000;
const IDLE_CHECK_EVERY_MS = 15 * 60_000;
// A run ending reads its account again, unless it was read this recently.
const MIN_CHECK_GAP_MS = 60_000;
// After a "rate limited" reply, leave the account alone for this long, doubling up to the cap.
const BACKOFF_FIRST_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
// An expired login is renewed with a tiny run at most this often per account, and the run gets this long.
const RENEW_EVERY_MS = 30 * 60_000;
const RENEW_TIMEOUT_MS = 2 * 60_000;
// A login ending within this long gets a heads-up on Slack, so someone can log it in again first.
export const LOGIN_ENDS_SOON_MS = 3 * 24 * 3600_000;

// Claude's usual folder, the account called "main" that's there from the start. It holds every
// session, so it can't be removed, and runs on it go without CLAUDE_CONFIG_DIR. Whether it's a main or
// a fallback is its role, like any other account's.
export const isDefault = (a: { config_dir: string }) => a.config_dir === config.claudeConfigDir;

export function listAccounts(): AccountRow[] {
  // The mains first, then the fallbacks, each in the order they were added (Claude's usual folder first).
  return db
    .prepare("SELECT * FROM accounts ORDER BY role = 'main' DESC, config_dir = ? DESC, position, id")
    .all(config.claudeConfigDir) as AccountRow[];
}

export function getAccount(id: number): AccountRow | undefined {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as AccountRow | undefined;
}

function updateAccount(id: number, fields: Partial<AccountRow>): void {
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE accounts SET ${sets} WHERE id = @id`).run({ ...fields, id });
}

const insertAccount = db.prepare(`
  INSERT INTO accounts (name, config_dir, role, position, created_at)
  VALUES (?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM accounts), ?)
  ON CONFLICT DO NOTHING
`);

// Claude's usual folder starts as the main account. Extra ones are the folders in accountsDir, added
// as fallbacks once they have a login (the add-account command makes them); Settings can make any of
// them a main.
export function syncAccounts(): void {
  insertAccount.run("main", config.claudeConfigDir, "main", now());
  if (!existsSync(config.accountsDir)) return;
  const known = new Set(listAccounts().map((a) => a.config_dir));
  for (const name of readdirSync(config.accountsDir).sort()) {
    const dir = join(config.accountsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      if (!known.has(dir) && !readLogin(dir)) continue;
      prepareAccountDir(dir, config.claudeConfigDir);
      if (!known.has(dir)) insertAccount.run(name, dir, "fallback", now());
    } catch {
      // A folder we can't read is skipped; the others still count.
    }
  }
}

// plan_size is the size in use; plan_size_set is the one set in Settings, if any.
type Account = Omit<AccountRow, "enabled" | "plan_size"> &
  AccountState & { is_default: boolean; plan_size: number; plan_size_set: number | null };

// The plan size set in Settings, else the one the login's tier implies, else Pro's.
const planSize = (a: AccountRow) => a.plan_size ?? planSizeFromTier(a.plan_tier) ?? 1;

function runningByAccount(): Map<number | null, number> {
  const rows = db
    .prepare("SELECT account_id, COUNT(*) AS n FROM runs WHERE status = 'running' GROUP BY account_id")
    .all() as { account_id: number | null; n: number }[];
  return new Map(rows.map((r) => [r.account_id, r.n]));
}

// Run-minutes on each account over the last RECENT_MS, counting runs still going up to now. A run
// lasts at most a day (the longest timeout), so older starts can't reach into the window.
function recentMinutesByAccount(nowMs = Date.now()): Map<number, number> {
  const since = nowMs - RECENT_MS;
  const rows = db
    .prepare("SELECT account_id, started_at, ended_at FROM runs WHERE started_at > ? AND account_id IS NOT NULL")
    .all(new Date(nowMs - 24 * 3600_000).toISOString()) as { account_id: number; started_at: string; ended_at: string | null }[];
  const out = new Map<number, number>();
  for (const r of rows) {
    const start = Math.max(Date.parse(r.started_at), since);
    const end = r.ended_at ? Date.parse(r.ended_at) : nowMs;
    if (end > start) out.set(r.account_id, (out.get(r.account_id) ?? 0) + (end - start) / 60_000);
  }
  return out;
}

// Claude makes its usual folder itself on first run; an extra account's folder holds its login.
function accountStates(): Account[] {
  const running = runningByAccount();
  const recent = recentMinutesByAccount();
  return listAccounts().map((a) => ({
    ...a,
    enabled: !!a.enabled,
    is_main: a.role === "main",
    is_default: isDefault(a),
    folder_exists: isDefault(a) || existsSync(a.config_dir),
    plan_size: planSize(a),
    plan_size_set: a.plan_size,
    running: running.get(a.id) ?? 0,
    recent_minutes: recent.get(a.id) ?? 0,
  }));
}

// ---- What routing learns from the past (see forecast.ts) ----

// Learning reads weeks of readings and runs, so it's done again at most this often; the plan itself
// is worked out for every run from the latest readings.
const LEARN_EVERY_MS = 10 * 60_000;
let learnedCache: { at: number; value: Learned } | null = null;

export function learned(nowMs = Date.now()): Learned {
  if (learnedCache && nowMs - learnedCache.at < LEARN_EVERY_MS) return learnedCache.value;
  const since = new Date(nowMs - LEARN_DAYS * 86400_000).toISOString();
  const ms = (iso: string | null) => (iso ? Date.parse(iso) : null);
  const readings = (
    db.prepare("SELECT * FROM usage_readings WHERE at >= ?").all(since) as {
      account_id: number;
      at: string;
      five_hour_pct: number | null;
      five_hour_resets_at: string | null;
      seven_day_pct: number | null;
      seven_day_resets_at: string | null;
    }[]
  ).map((r) => ({ ...r, at: Date.parse(r.at), five_hour_resets_at: ms(r.five_hour_resets_at), seven_day_resets_at: ms(r.seven_day_resets_at) }));
  const runs = (
    db.prepare("SELECT account_id, started_at, ended_at FROM runs WHERE started_at >= ?").all(since) as {
      account_id: number | null;
      started_at: string;
      ended_at: string | null;
    }[]
  ).map((r) => ({ account_id: r.account_id, start: Date.parse(r.started_at), end: r.ended_at ? Date.parse(r.ended_at) : nowMs }));
  const accounts = listAccounts().map((a) => ({ id: a.id, is_main: a.role === "main", plan_size: planSize(a) }));
  const value = learn({ accounts, readings, runs, nowMs });
  learnedCache = { at: nowMs, value };
  return value;
}

// A role or plan change changes what's learned (a main's use is all Arjun's).
function forgetLearned(): void {
  learnedCache = null;
}

const routingSettings = () => {
  const s = getSettings();
  return { keep_weekly_pct: s.keep_weekly_pct, keep_5h_pct: s.keep_5h_pct };
};

function currentPlan(states = accountStates(), nowMs = Date.now()) {
  return plan(states, learned(nowMs), routingSettings(), nowMs);
}

// The account the next run should use, or null when none can take one.
export function pickAccount(): Account | null {
  const states = accountStates();
  const id = currentPlan(states).next;
  return states.find((a) => a.id === id) ?? null;
}

// Why nothing can start, when no account can take a run.
export function accountsBlocked(): { until: string | null; reason: string } | null {
  const states = accountStates();
  if (currentPlan(states).next != null) return null;
  const until = nextFreeAt(states);
  return until
    ? { until, reason: "Every Claude account has reached its usage limit." }
    : { until: null, reason: "No Claude account can take runs (turned off, or needs a new login). See Settings." };
}

export function markLimited(id: number, resetsAt: Date): void {
  updateAccount(id, { limited_until: resetsAt.toISOString() });
}

export function markLoginFailed(id: number, message: string): void {
  updateAccount(id, { login_error: message, login_error_at: now() });
}

// Accounts that are turned on but can't be used until someone logs them in again, with how to fix
// each. Claude's usual folder without a saved login isn't one: Claude may keep its login elsewhere (the
// macOS keychain).
export function accountsNeedingRepair(): { id: number; name: string; problem: string; fix: string }[] {
  return accountStates()
    .filter((a) => a.enabled && (a.login_error || !a.folder_exists))
    .map((a) => ({
      id: a.id,
      name: a.name,
      problem: a.folder_exists ? a.login_error! : `Its folder ${a.config_dir} is missing.`,
      fix: fixCommand(a),
    }));
}

// The command that logs an account in again, in the container's terminal.
const fixCommand = (a: { name: string; config_dir: string }) => (isDefault(a) ? "claude" : `add-account ${a.name}`);

// Accounts that work now but whose login ends soon, with how to log each in again before it does.
export function accountsEndingSoon(nowMs = Date.now()): { id: number; name: string; ends_at: string; fix: string }[] {
  return accountStates()
    .filter((a) => a.enabled && a.folder_exists && !a.login_error && a.login_ends_at)
    .filter((a) => {
      const ends = Date.parse(a.login_ends_at!);
      return ends > nowMs && ends - nowMs <= LOGIN_ENDS_SOON_MS;
    })
    .map((a) => ({ id: a.id, name: a.name, ends_at: a.login_ends_at!, fix: fixCommand(a) }));
}

// ---- Usage ----

function loginChangedSince(dir: string, iso: string): boolean {
  try {
    return statSync(join(dir, ".credentials.json")).mtimeMs > Date.parse(iso);
  } catch {
    return false;
  }
}

// Accounts the usage endpoint is rate-limiting: how many times in a row, and when to try again.
// Kept in memory; a restart starts afresh.
const backoff = new Map<number, { times: number; until: number }>();
const backedOff = (id: number) => (backoff.get(id)?.until ?? 0) > Date.now();
const checkedWithin = (a: AccountRow, ms: number) => !!a.usage_checked_at && Date.now() - Date.parse(a.usage_checked_at) < ms;

const saveReading = db.prepare(
  `INSERT INTO usage_readings (account_id, at, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
// Readings older than learning looks back, with a week to spare, are deleted once an hour.
let prunedAt = 0;
function pruneReadings(): void {
  if (Date.now() - prunedAt < 3600_000) return;
  prunedAt = Date.now();
  db.prepare("DELETE FROM usage_readings WHERE at < ?").run(new Date(Date.now() - (LEARN_DAYS + 7) * 86400_000).toISOString());
}

async function checkUsage(a: AccountRow): Promise<void> {
  const fields: Partial<AccountRow> = { usage_checked_at: now() };
  const login = readLogin(a.config_dir);
  if (login?.rateLimitTier) fields.plan_tier = login.rateLimitTier;
  fields.login_ends_at = login?.endsAt ? new Date(login.endsAt).toISOString() : null;
  // Logging in again clears a login problem.
  if (a.login_error && a.login_error_at && loginChangedSince(a.config_dir, a.login_error_at)) {
    fields.login_error = null;
    fields.login_error_at = null;
  }
  // A login known not to work waits for a person; renewing it wouldn't help.
  let renew = false;
  const loginOk = !a.login_error || fields.login_error === null;

  if (!login) {
    if (isDefault(a)) {
      fields.usage_error = "No saved login to read usage with.";
    } else if (!a.login_error || fields.login_error === null) {
      fields.login_error = `Not logged in. Run add-account ${a.name} in the container.`;
      fields.login_error_at = now();
    }
  } else if (login.endsAt && login.endsAt <= Date.now()) {
    // Past the login's own end, Claude won't renew it, so don't wait for a run to fail on it.
    if (loginOk) {
      fields.login_error = `This login reached its time limit on ${new Date(login.endsAt).toISOString().slice(0, 16).replace("T", " ")} UTC and can't be renewed. Run ${fixCommand(a)} in the container and /login again.`;
      fields.login_error_at = now();
    }
  } else if (login.expiresAt && login.expiresAt < Date.now()) {
    renew = loginOk;
    fields.usage_error = renew
      ? "The saved login token has expired. Arjun is asking Claude to renew it."
      : "The saved login token has expired.";
  } else {
    try {
      const res = await fetch(config.usageUrl, {
        headers: { authorization: `Bearer ${login.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
      if (res.status === 429) {
        // Its retry-after header says 0, so back off on our own. The last reading stays in use.
        const times = (backoff.get(a.id)?.times ?? 0) + 1;
        const until = Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (times - 1));
        backoff.set(a.id, { times, until });
        fields.usage_error = `Anthropic is limiting usage checks. Next try at ${new Date(until).toISOString().slice(11, 16)} UTC; until then the last reading is used.`;
      } else {
        const usage = res.ok ? parseUsage(await res.json().catch(() => null)) : null;
        if (usage) {
          Object.assign(fields, usage, { usage_error: null });
          saveReading.run(a.id, fields.usage_checked_at, usage.five_hour_pct, usage.five_hour_resets_at, usage.seven_day_pct, usage.seven_day_resets_at);
        }
        else fields.usage_error = res.ok ? "Couldn't read the usage reply." : `Usage check failed (HTTP ${res.status}).`;
        if (res.ok) backoff.delete(a.id);
        // The token was refused before it expired (revoked, or renewed elsewhere): let Claude sort it out.
        if (res.status === 401) renew = loginOk;
      }
    } catch (err) {
      fields.usage_error = `Usage check failed: ${(err as Error).message}`;
    }
  }
  updateAccount(a.id, fields);
  if (renew) void renewLogin(a.id);
}

// ---- Renewing an expired login ----
//
// Claude Code renews an expired login itself the next time it runs on the account. A fallback gets no
// runs while a main has room, so its login could sit expired for days, and whether it still works would
// only show when it's needed. So Arjun starts a tiny run on it instead (a one-word answer from Haiku,
// no tools, nothing saved): Claude Code renews the login the way it always does, and a login that no
// longer works shows up as Needs login, with a Slack alert, straight away. Claude Code also takes care
// of runs renewing the same login at once, as it does for runs sharing an account.

const lastRenewal = new Map<number, number>();
const renewing = new Set<number>();

async function renewLogin(id: number): Promise<void> {
  if (renewing.has(id) || Date.now() - (lastRenewal.get(id) ?? 0) < RENEW_EVERY_MS) return;
  const a = getAccount(id);
  if (!a) return;
  renewing.add(id);
  lastRenewal.set(id, Date.now());
  try {
    const { code, output } = await askClaude(a.config_dir);
    const limit = code !== 0 ? detectUsageLimit(output) : null;
    if (!limit && detectLoginFailure(output)) {
      markLoginFailed(id, lastLines(output));
      return;
    }
    if (limit) markLimited(id, limit.resetsAt);
    const login = readLogin(a.config_dir);
    if (login?.expiresAt && login.expiresAt > Date.now()) {
      await checkUsage(getAccount(id)!);
    } else {
      const minutes = Math.round(RENEW_EVERY_MS / 60_000);
      const said = lastLines(output);
      updateAccount(id, { usage_error: `Claude didn't renew the expired login; Arjun tries again in ${minutes} minutes.${said ? ` Claude said: ${said}` : ""}` });
    }
  } finally {
    renewing.delete(id);
  }
}

function askClaude(configDir: string): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SECRET_ENV) delete env[key];
  // As for runs, Claude's usual folder runs without CLAUDE_CONFIG_DIR.
  if (configDir !== config.claudeConfigDir) env.CLAUDE_CONFIG_DIR = configDir;
  const args = ["-p", "Reply with the single word OK.", "--model", "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence"];
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(config.claudeBin, args, { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], timeout: RENEW_TIMEOUT_MS });
    const add = (c: Buffer) => (output = (output + c.toString("utf8")).slice(-8_000));
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (err) => resolve({ code: null, output: `Could not start Claude: ${err.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });
}

const lastLines = (text: string) => text.trim().split("\n").slice(-3).join("\n").slice(-1_000).trim();

// After a run on the account ends, so the next run is routed on what this one used.
export async function checkAccount(id: number): Promise<void> {
  const a = getAccount(id);
  if (a && !backedOff(a.id) && !checkedWithin(a, MIN_CHECK_GAP_MS)) await checkUsage(a);
}

// `force` (Check usage now) reads every account that isn't being rate-limited.
export async function checkAllAccounts({ force = false } = {}): Promise<void> {
  syncAccounts();
  const busy = !!db.prepare("SELECT 1 FROM runs WHERE status IN ('queued', 'running') LIMIT 1").get();
  const running = new Set(
    (db.prepare("SELECT DISTINCT account_id FROM runs WHERE status = 'running'").all() as { account_id: number | null }[]).map(
      (r) => r.account_id,
    ),
  );
  pruneReadings();
  // While there's work, every account could take the next run and is weighed on its reading, so all
  // are read often. When there's none, readings now and then are enough to learn the owners' use.
  const due = (a: AccountRow) => {
    if (backedOff(a.id)) return false;
    if (force) return true;
    const active = busy || running.has(a.id);
    return !checkedWithin(a, active ? ACTIVE_CHECK_EVERY_MS : IDLE_CHECK_EVERY_MS);
  };
  await Promise.all(listAccounts().filter((a) => a.enabled && due(a)).map(checkUsage));
}

export function startAccountChecks(log: FastifyBaseLogger, onChecked: () => void): void {
  let checking = false;
  const tick = async () => {
    if (checking) return;
    checking = true;
    try {
      await checkAllAccounts();
      onChecked();
    } catch (err) {
      log.warn(err, "Checking Claude accounts failed");
    } finally {
      checking = false;
    }
  };
  void tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
}

// ---- For the Settings page ----

export function accountViews() {
  const states = accountStates();
  const nowMs = Date.now();
  const model = learned(nowMs);
  const current = plan(states, model, routingSettings(), nowMs);
  const plans = new Map(current.accounts.map((p) => [p.id, p]));
  // Each account's share of new runs this hour, in proportion to its target.
  const total = current.accounts.filter((p) => p.ready).reduce((sum, p) => sum + p.target, 0);
  const round = (v: number | null) => (v == null ? null : Math.round(v));
  return states.map((a) => {
    const p = plans.get(a.id)!;
    const m = model.accounts.get(a.id);
    const fiveHour = currentPct(a.five_hour_pct, a.five_hour_resets_at, nowMs);
    const weekly = currentPct(a.seven_day_pct, a.seven_day_resets_at, nowMs);
    let state: string;
    if (!a.enabled) state = "Turned off";
    else if (!a.folder_exists) state = "Folder missing";
    else if (a.login_error) state = "Needs login";
    else if (a.limited_until && Date.parse(a.limited_until) > nowMs) state = "Limit reached";
    else if (fiveHour >= 100 || weekly >= 100) state = "Full";
    else if (p.target <= 0) state = a.is_main ? "Full" : "Left to owner";
    else state = "Ready";
    return {
      id: a.id,
      name: a.name,
      config_dir: a.config_dir,
      enabled: a.enabled,
      role: a.role,
      is_main: a.is_main,
      is_default: a.is_default,
      folder_exists: a.folder_exists,
      state,
      next: current.next === a.id,
      share_pct: p.ready && total > 0 && p.target > 0 ? Math.round((p.target / total) * 100) : null,
      // Runs at once Arjun aims for on it this hour.
      target_runs: p.ready ? Math.round((p.target / 60) * 10) / 10 : 0,
      // Percent of the week Arjun can still use by the reset, and what it leaves the owner: their
      // expected use by then and the buffer.
      spare_week_pct: round(p.spare_week),
      owner_week_pct: round(p.owner_week),
      keep_week_pct: round(p.keep_week),
      spare_5h_pct: round(p.spare_5h),
      // The owner's usual week, and how many days of readings it's learned from (0: still the guess).
      owner_usual_week_pct: a.is_main || !m ? null : round(sumOver(m.owner, 0, 7 * 24 * 3600_000)),
      learned_days: a.is_main || !m ? null : Math.floor(m.learned_days),
      running: a.running ?? 0,
      plan_tier: a.plan_tier,
      plan_size: a.plan_size,
      plan_size_set: a.plan_size_set,
      plan_size_auto: planSizeFromTier(a.plan_tier) ?? 1,
      limited_until: a.limited_until && Date.parse(a.limited_until) > nowMs ? a.limited_until : null,
      login_error: a.login_error,
      login_ends_at: a.login_ends_at,
      login_ends_soon: !!a.login_ends_at && Date.parse(a.login_ends_at) - nowMs <= LOGIN_ENDS_SOON_MS,
      five_hour_pct: a.five_hour_pct == null ? null : fiveHour,
      five_hour_limit: hasFiveHourLimit(a),
      five_hour_resets_at: a.five_hour_resets_at,
      seven_day_pct: a.seven_day_pct == null ? null : weekly,
      weekly_limit: hasWeeklyLimit(a),
      seven_day_resets_at: a.seven_day_resets_at,
      usage_checked_at: a.usage_checked_at,
      usage_error: a.usage_error,
    };
  });
}

function mustGet(id: number): AccountRow {
  const a = getAccount(id);
  if (!a) throw new ValidationError("Account not found.");
  return a;
}

export function setAccountEnabled(id: number, enabled: boolean): void {
  mustGet(id);
  updateAccount(id, { enabled: enabled ? 1 : 0 });
}

export function setAccountRole(id: number, role: AccountRow["role"]): void {
  mustGet(id);
  updateAccount(id, { role });
  forgetLearned();
}

// null goes back to the size the login's tier implies.
export function setAccountPlanSize(id: number, size: number | null): void {
  mustGet(id);
  updateAccount(id, { plan_size: size });
  forgetLearned();
}

// For "try again" after fixing a login, and to clear a limit that was read wrongly.
export function resetAccount(id: number): void {
  mustGet(id);
  updateAccount(id, { login_error: null, login_error_at: null, limited_until: null });
}

// Only an account whose folder is gone can be forgotten; otherwise it would just be found again.
export function forgetAccount(id: number): void {
  const a = mustGet(id);
  if (isDefault(a)) throw new ValidationError("Claude's usual account can't be removed. Turn it off instead.");
  if (existsSync(a.config_dir)) {
    throw new ValidationError(`Delete its folder first (rm -rf ${a.config_dir}), or turn it off instead.`);
  }
  db.transaction(() => {
    db.prepare("UPDATE runs SET account_id = NULL WHERE account_id = ?").run(id);
    db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
  })();
}
