// Which Claude account the next run goes to. Kept free of the database so it can be tested, and
// replayed against old data, on its own.
//
// The main accounts are Arjun's own, so all of their usage is for Arjun and none of it should be left
// at their weekly reset. The fallbacks belong to people who use them too, so Arjun takes what they
// won't need, and takes it when they aren't working.
//
// 1. Spare usage. For each account, Arjun works out how much it can use before the weekly reset: what's
//    left, less what the owner is expected to use by then (learned from past readings, see forecast.ts,
//    with a third more for safety), less a buffer kept for them (keep_weekly_pct, shrinking to nothing
//    over the last day, when the owner can't use it all anyway). A main account's spare is all that's
//    left. The 5-hour window works the same way: if the owner usually works before it resets, their
//    usual use in that time (doubled, since people work in bursts) and keep_5h_pct stay free.
// 2. A plan for the rest of the week. Each account's spare is spread over the hours until its reset,
//    in proportion to how much work Arjun usually has in each hour. A main leans toward the hours the
//    fallbacks' owners are busy; a fallback leans toward the hours its owner isn't (evenings, nights,
//    Sundays). The share for the current hour is the account's target, in run-minutes per hour, capped
//    by what its 5-hour window can give before it resets.
// 3. The next run goes to the account furthest behind its target over the last half hour, counting the
//    runs going on it now: first the mains (and fallbacks in their last day before a reset, whose spare
//    is otherwise lost), then the fallbacks. When every account is at its target, the one least over it
//    takes the run. When no account has spare left, the run still goes ahead, on the account that
//    hurts least: the one with the most room once its owner's expected use is set aside, and what
//    Arjun used on it in the last half hour, so runs spread out instead of piling onto one account.
//    Throughout, a new run only goes where both windows have room for the runs already on it and one
//    more (RUN_RESERVE_MIN each), so they can finish before a limit; only when no account has that much
//    room does it go to the one with the most.
//
// Everything is worked out again for every run from the latest readings, so a wrong guess is put right
// as the readings come in. A run only waits when no account has any room at all.

import { defaultWindowRatio, HOUR_MS, hourOfWeek, sumOver, WEEK_HOURS, type Learned } from "./forecast.js";

export interface AccountState {
  id: number;
  name: string;
  // The order accounts were added in. Only breaks ties.
  position: number;
  // A main account: Arjun's own, used up in full.
  is_main?: boolean;
  enabled: boolean;
  folder_exists: boolean;
  login_error: string | null;
  limited_until: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  seven_day_pct: number | null;
  seven_day_resets_at: string | null;
  // How big the plan is, as a multiple of Pro's weekly usage (Max is 5, Ultra 10). Usage is a
  // percentage, so this is what converts it to runs.
  plan_size?: number;
  // Runs going on the account now. Its usage reading doesn't show what they'll still use.
  running?: number;
  // Minutes of runs on the account in the last half hour (RECENT_MS), including the runs going now.
  recent_minutes?: number;
}

export interface RoutingSettings {
  // Percent of a fallback's week kept for its owner at the weekly reset, on top of their expected use.
  keep_weekly_pct: number;
  // Percent of a fallback's 5-hour window kept free while its owner usually works.
  keep_5h_pct: number;
}

// The window the next run looks back over, and the minutes each run going now (and the new one) is
// expected to use from here. A typical run takes about 5 minutes.
export const RECENT_MS = 30 * 60_000;
const RUN_AHEAD_MIN = 3;
// What each run going on an account (and the new one) may still use, in run-minutes, when checking
// that a window has room for one more: a new run only goes where the runs already there can finish
// without hitting the limit, unless no account has that much room.
const RUN_RESERVE_MIN = 8;
// The owner's expected use counts this much more, in case they use more than usual.
const OWNER_SAFETY = 1.3;
// Their use over a 5-hour window counts double: people work in bursts.
const OWNER_BURST = 2;
// The buffer shrinks to nothing over this last stretch before a weekly reset.
const KEEP_FADE_HOURS = 24;
// In this last stretch before its reset, a fallback's spare is used first, like a main's.
const LAST_STRETCH_HOURS = 24;
// How much less a fallback is planned for in the hours its owner works hardest (0.2 = a fifth).
const OWNER_BUSY_WEIGHT = 0.2;
// A target for an account with no limit that holds it back: plenty.
const UNLIMITED_TARGET = 10_000;

// A reading only counts until its window resets.
export function currentPct(pct: number | null, resetsAt: string | null, nowMs: number): number {
  if (pct == null) return 0;
  if (resetsAt && Date.parse(resetsAt) <= nowMs) return 0;
  return pct;
}

// Can run at all: enabled, logged in, folder there, and Claude hasn't said it's out.
function canRun(a: AccountState, nowMs: number): boolean {
  return usable(a) && (!a.limited_until || Date.parse(a.limited_until) <= nowMs);
}

// Enabled and logged in, whether or not it has room right now.
function usable(a: AccountState): boolean {
  return a.enabled && a.folder_exists && !a.login_error;
}

function hasRoom(a: AccountState, nowMs: number): boolean {
  return (
    currentPct(a.five_hour_pct, a.five_hour_resets_at, nowMs) < 100 &&
    currentPct(a.seven_day_pct, a.seven_day_resets_at, nowMs) < 100
  );
}

// Some plans (Enterprise) have only the 5-hour limit, and the usage reply then has no weekly window.
// The two windows are read together, so a 5-hour reading without a weekly one means there's no weekly
// limit; no reading at all means we don't know yet.
export function hasWeeklyLimit(a: AccountState): boolean {
  return !(a.five_hour_pct != null && a.seven_day_pct == null);
}

// The other way round: verified Ultra accounts have only the weekly limit, and their reply has no
// 5-hour window.
export function hasFiveHourLimit(a: AccountState): boolean {
  return !(a.seven_day_pct != null && a.five_hour_pct == null);
}

// When a window resets: its reading's reset, or, when no window is running, one full window from now
// (the next run starts one).
function resetAt(resetsAt: string | null, nowMs: number, fullMs: number): number {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  return at > nowMs ? at : nowMs + fullMs;
}

export type Tier = "first" | "fallback";

export interface AccountPlan {
  id: number;
  // Can take a run now: usable, not limited, and with room in both windows.
  ready: boolean;
  // Ready, with room left in both windows for the runs going on it and one more.
  headroom: boolean;
  // Which group it's planned in: "first" for the mains and fallbacks in their last day before a reset.
  tier: Tier;
  // Percent of the week Arjun can still use before the weekly reset, and what it keeps for the owner:
  // their expected use and the buffer. Null without a weekly limit.
  spare_week: number | null;
  owner_week: number;
  keep_week: number;
  // The same for the current 5-hour window (null without a 5-hour limit).
  spare_5h: number | null;
  // Run-minutes per hour Arjun aims to use on it now.
  target: number;
  // How far it is through its target over the last half hour, counting the next run (1 = on target).
  load: number;
}

export interface Plan {
  accounts: AccountPlan[];
  // The account the next run goes to, or null when none has room.
  next: number | null;
  // How the next account was chosen.
  reason: "behind plan" | "over plan" | "no spare" | null;
}

// How busy each fallback's owner is in each hour of the week, from 0 (never) to 1 (their busiest hour).
function activity(owner: number[]): number[] {
  const max = Math.max(...owner);
  return max > 0 ? owner.map((v) => v / max) : owner.map(() => 0);
}

export function plan<T extends AccountState>(accounts: T[], learned: Learned, s: RoutingSettings, nowMs = Date.now()): Plan {
  const k = learned.run_cost;
  const mean = learned.demand.reduce((x, v) => x + v, 0) / WEEK_HOURS;
  // A little everywhere, so an hour that happened to be quiet still gets some of the plan.
  const work = learned.demand.map((v) => v + 0.05 * mean + 1);
  const zeros = new Array(WEEK_HOURS).fill(0);
  const model = (a: T) => learned.accounts.get(a.id) ?? { owner: zeros, window_ratio: defaultWindowRatio(a.plan_size ?? 1), learned_days: 0 };

  // How busy the owners are in each hour, all fallbacks together, by plan size.
  const fallbacks = accounts.filter((a) => !a.is_main && usable(a));
  const totalSize = fallbacks.reduce((x, a) => x + (a.plan_size ?? 1), 0);
  const busy = new Array(WEEK_HOURS).fill(0);
  for (const a of fallbacks) {
    const act = activity(model(a).owner);
    for (let h = 0; h < WEEK_HOURS; h++) busy[h] += (act[h] * (a.plan_size ?? 1)) / totalSize;
  }

  const plans: AccountPlan[] = accounts.map((a) => {
    const size = a.plan_size ?? 1;
    const m = model(a);
    const owner = a.is_main ? zeros : m.owner;
    // Run-minutes per percent of the week and of the 5-hour window.
    const perWeekPct = size / k;
    const perFivePct = size / (k * m.window_ratio);

    const weekEnd = resetAt(a.seven_day_resets_at, nowMs, 7 * 24 * HOUR_MS);
    const ownerWeek = a.is_main ? 0 : OWNER_SAFETY * sumOver(owner, nowMs, weekEnd);
    const keepWeek = a.is_main ? 0 : s.keep_weekly_pct * Math.min(1, (weekEnd - nowMs) / HOUR_MS / KEEP_FADE_HOURS);
    const spareWeek = hasWeeklyLimit(a)
      ? 100 - currentPct(a.seven_day_pct, a.seven_day_resets_at, nowMs) - ownerWeek - keepWeek
      : null;

    const fiveEnd = Math.min(resetAt(a.five_hour_resets_at, nowMs, 5 * HOUR_MS), weekEnd);
    const ownerFive = a.is_main ? 0 : OWNER_BURST * m.window_ratio * sumOver(owner, nowMs, fiveEnd);
    // The buffer only while the owner is expected to work before the window resets (1% of the window).
    const keepFive = !a.is_main && ownerFive >= 1 ? s.keep_5h_pct : 0;
    const spareFive = hasFiveHourLimit(a)
      ? 100 - currentPct(a.five_hour_pct, a.five_hour_resets_at, nowMs) - ownerFive - keepFive
      : null;

    // The weekly spare, spread over the hours to the reset by how much work Arjun has in each and,
    // for a fallback, by how free its owner is then.
    const act = activity(owner);
    const weight = a.is_main
      ? work.map((w, h) => w * (1 + busy[h]))
      : work.map((w, h) => w * (OWNER_BUSY_WEIGHT + (1 - OWNER_BUSY_WEIGHT) * (1 - act[h])));
    const weekTarget =
      spareWeek == null
        ? UNLIMITED_TARGET
        : (Math.max(0, spareWeek) * perWeekPct * weight[hourOfWeek(nowMs)]) / Math.max(1e-9, sumOver(weight, nowMs, weekEnd));
    // What the 5-hour window can give per hour until it resets (at least half an hour's worth, so a
    // window about to reset isn't read as endless room).
    const fiveTarget =
      spareFive == null ? UNLIMITED_TARGET : (Math.max(0, spareFive) * perFivePct) / Math.max(0.5, (fiveEnd - nowMs) / HOUR_MS);
    const target = Math.min(weekTarget, fiveTarget);

    const ready = canRun(a, nowMs) && hasRoom(a, nowMs);
    const reserve = ((a.running ?? 0) + 1) * RUN_RESERVE_MIN;
    const headroom =
      ready &&
      (!hasFiveHourLimit(a) || currentPct(a.five_hour_pct, a.five_hour_resets_at, nowMs) + reserve / perFivePct < 100) &&
      (!hasWeeklyLimit(a) || currentPct(a.seven_day_pct, a.seven_day_resets_at, nowMs) + reserve / perWeekPct < 100);
    const used = (a.recent_minutes ?? 0) + ((a.running ?? 0) + 1) * RUN_AHEAD_MIN;
    const planned = (target * RECENT_MS) / HOUR_MS;
    const lastStretch = !a.is_main && spareWeek != null && spareWeek > 0 && weekEnd - nowMs <= LAST_STRETCH_HOURS * HOUR_MS;
    return {
      id: a.id,
      ready,
      headroom,
      tier: a.is_main || lastStretch ? "first" : "fallback",
      spare_week: spareWeek,
      owner_week: ownerWeek,
      keep_week: keepWeek,
      spare_5h: spareFive,
      target,
      load: planned > 0 ? used / planned : Infinity,
    };
  });

  const position = new Map(accounts.map((a) => [a.id, a.position]));
  const least = (list: AccountPlan[], key: (p: AccountPlan) => number) =>
    list.sort((x, y) => key(x) - key(y) || position.get(x.id)! - position.get(y.id)!)[0] ?? null;
  const ready = plans.filter((p) => p.headroom);
  const planned = ready.filter((p) => p.target > 0);
  let next: AccountPlan | null = null;
  let reason: Plan["reason"] = null;
  for (const tier of ["first", "fallback"] as Tier[]) {
    next = least(planned.filter((p) => p.tier === tier && p.load <= 1), (p) => p.load);
    if (next) {
      reason = "behind plan";
      break;
    }
  }
  if (!next && (next = least([...planned], (p) => p.load))) reason = "over plan";
  if (!next) {
    // Nothing has spare: the account with the most room once its owner's expected use is set aside.
    const ratio = (p: AccountPlan) => model(accounts.find((a) => a.id === p.id)!).window_ratio;
    // Less what Arjun used on it in the last half hour and the runs going on it, which the readings
    // may not show yet, so runs spread over the accounts instead of piling onto one.
    const recent = (p: AccountPlan) => {
      const a = accounts.find((x) => x.id === p.id)!;
      return (((a.recent_minutes ?? 0) + (a.running ?? 0) * RUN_AHEAD_MIN) * k) / (a.plan_size ?? 1);
    };
    const room = (p: AccountPlan) =>
      Math.min(p.spare_week ?? Infinity, p.spare_5h == null ? Infinity : p.spare_5h / ratio(p)) - recent(p);
    if ((next = least([...ready], (p) => -room(p)))) reason = "no spare";
    // No account has room for one more run on top of the ones going: the most room anyway.
    else if ((next = least(plans.filter((p) => p.ready), (p) => -room(p)))) reason = "no spare";
  }
  return { accounts: plans, next: next?.id ?? null, reason };
}

export function chooseAccount<T extends AccountState>(accounts: T[], learned: Learned, s: RoutingSettings, nowMs = Date.now()): T | null {
  const id = plan(accounts, learned, s, nowMs).next;
  return accounts.find((a) => a.id === id) ?? null;
}

// Plan size from the rate-limit tier Claude Code saves with the login, e.g. "default_claude_max_5x".
// Team and Enterprise premium seats have the Max tier too; standard seats count as Pro.
//
// On 30 Oct 2026 Max 5x was renamed Max and Max 20x became Ultra. The "20x" was only ever its 5-hour
// window; its week is 10× Pro's, and verified Ultra accounts no longer have a 5-hour limit at all, so
// the week is what bounds it and it counts as 10. Older logins still say max_20x.
export function planSizeFromTier(tier: string | null | undefined): number | null {
  if (!tier) return null;
  if (/ultra|max_20x/i.test(tier)) return 10;
  const max = /max_(\d+)x/i.exec(tier);
  if (max) return Number(max[1]);
  return /max/i.test(tier) ? 5 : 1;
}

// When no account can take a run: the earliest moment one is expected to free up, or null if
// none will on its own (all disabled, or all need a new login).
export function nextFreeAt(accounts: AccountState[], nowMs = Date.now()): string | null {
  let best: number | null = null;
  for (const a of accounts) {
    if (!a.enabled || !a.folder_exists || a.login_error) continue;
    const waits = [a.limited_until];
    if (currentPct(a.five_hour_pct, a.five_hour_resets_at, nowMs) >= 100) waits.push(a.five_hour_resets_at);
    if (currentPct(a.seven_day_pct, a.seven_day_resets_at, nowMs) >= 100) waits.push(a.seven_day_resets_at);
    const times = waits.filter((w): w is string => !!w).map(Date.parse).filter((ms) => ms > nowMs);
    if (times.length === 0) continue;
    const at = Math.max(...times);
    if (best === null || at < best) best = at;
  }
  return best === null ? null : new Date(best).toISOString();
}

// ---- Reading Claude's usage ----

export interface Usage {
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  seven_day_pct: number | null;
  seven_day_resets_at: string | null;
}

// The reply from /api/oauth/usage, the endpoint Claude Code's /usage reads. It isn't documented, so
// read it loosely: the known shape is { five_hour: { utilization, resets_at }, seven_day: {…} },
// and a `limits` list of windows is accepted too in case it moves there.
export function parseUsage(body: unknown): Usage | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  let fiveHour = readWindow(b.five_hour);
  let weekly = readWindow(b.seven_day);
  if (Array.isArray(b.limits)) {
    for (const item of b.limits) {
      const label = JSON.stringify([item?.kind, item?.name, item?.window, item?.type]).toLowerCase();
      if (/model|opus|sonnet|fable|haiku/.test(label)) continue;
      if (!fiveHour && /5|five|session/.test(label)) fiveHour = readWindow(item);
      else if (!weekly && /week|seven|7/.test(label)) weekly = readWindow(item);
    }
  }
  if (!fiveHour && !weekly) return null;
  return {
    five_hour_pct: fiveHour?.pct ?? null,
    five_hour_resets_at: fiveHour?.resetsAt ?? null,
    seven_day_pct: weekly?.pct ?? null,
    seven_day_resets_at: weekly?.resetsAt ?? null,
  };
}

function readWindow(w: unknown): { pct: number | null; resetsAt: string | null } | null {
  if (!w || typeof w !== "object") return null;
  const o = w as Record<string, unknown>;
  const pct = [o.utilization, o.percent, o.used_pct, o.used_percentage].find((v) => typeof v === "number") as
    | number
    | undefined;
  const reset = o.resets_at ?? o.reset_at ?? o.resetsAt;
  let resetsAt: string | null = null;
  if (typeof reset === "string" && !Number.isNaN(Date.parse(reset))) resetsAt = new Date(reset).toISOString();
  if (typeof reset === "number") resetsAt = new Date(reset < 1e12 ? reset * 1000 : reset).toISOString();
  if (pct === undefined && !resetsAt) return null;
  return { pct: pct ?? null, resetsAt };
}

// Claude Code's messages when an account's login no longer works and only a new login fixes it, e.g.
// "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth
// login` to sign in again…" (a sign-in now ends after a set time, however often it's renewed). Not the
// ones that pass by themselves, like "another Claude Code process is refreshing it … try again in a
// minute; … sign in again with /login", or an account would be taken out of use while it still works.
const LOGIN_RE = new RegExp(
  [
    "please run /login",
    "run /login to (sign in|re-authenticate)",
    "run `?claude auth login`? to sign in",
    "failed to authenticate",
    "login reached its time limit",
    "refresh token is no longer valid",
    "invalid api key",
    "oauth token (has expired|has been revoked|revoked)",
    "authentication_error",
  ].join("|"),
  "i",
);

export function detectLoginFailure(output: string): boolean {
  return LOGIN_RE.test(output);
}
