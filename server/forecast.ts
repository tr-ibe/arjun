// What Arjun learns from the past, for routing (see routing.ts). Kept free of the database so it can be
// tested, and replayed against old data, on its own.
//
// From the usage readings Arjun saves and the runs it started, it works out:
// - What a run costs: the share of a Pro week one minute of a run uses (`k`), from the main accounts,
//   which only Arjun uses.
// - How each fallback's owner uses their own account, hour by hour through the week: what's left of
//   each reading's change once Arjun's runs on the account are taken out.
// - How a 5-hour window compares with a week on each account (`r`).
// - How much work Arjun has, hour by hour through the week, from the runs it started.
//
// Hours of the week are in IST (everyone using the accounts is in India), 0 being Sunday midnight to 1am.

export const HOUR_MS = 3600_000;
export const WEEK_HOURS = 168;
const IST_OFFSET_MS = 5.5 * HOUR_MS;

// One minute of a run, as a share of a Pro week (percent). Measured on 27 Nov 2026: 2,795 run-minutes
// used 48% of the Ultra main account's week (10 × Pro). Used until Arjun has measured it itself.
export const DEFAULT_RUN_COST = 0.17;
// A 5-hour window's percent per percent of the week, until measured. On 27 Nov 2026 the Ultra main
// account's 5-hour window was about 6× smaller than its week. Max's window is a bigger share of its
// week (its 5-hour limit is 5× Pro's like its week; Ultra's was 20× against a 10× week).
export const defaultWindowRatio = (planSize: number) => (planSize >= 10 ? 6 : 10);
// A fallback owner's week, until there are readings to learn it from: 40% of their week, on a typical
// office pattern.
const PRIOR_OWNER_WEEK_PCT = 40;
// How much the guess counts against what was measured, in hours of readings, for each hour of the week.
// About one week's readings outweigh it.
const PRIOR_WEIGHT_HOURS = 1;
// Readings further apart than this aren't compared: too much could have happened in between.
const MAX_GAP_MS = 60 * 60_000;
// How far back learning looks.
export const LEARN_DAYS = 28;
const COST_DAYS = 14;
const DEMAND_WEEKS = 3;
// Below this many run-minutes on the mains, the run cost isn't trusted yet.
const MIN_COST_MINUTES = 600;

export interface Reading {
  account_id: number;
  at: number;
  five_hour_pct: number | null;
  five_hour_resets_at: number | null;
  seven_day_pct: number | null;
  seven_day_resets_at: number | null;
}

export interface RunSpan {
  account_id: number | null;
  start: number;
  // Still running: now.
  end: number;
}

export interface AccountInfo {
  id: number;
  is_main: boolean;
  plan_size: number;
}

export interface Learned {
  // Percent of a Pro week per run-minute, and whether it was measured (not the default).
  run_cost: number;
  run_cost_measured: boolean;
  accounts: Map<number, AccountModel>;
  // Arjun's run-minutes in each hour of the week.
  demand: number[];
}

export interface AccountModel {
  // The owner's own use, in percent of the account's week, in each hour of the week. All zeros for a
  // main account.
  owner: number[];
  // Percent of the 5-hour window per percent of the week.
  window_ratio: number;
  // Days of readings the owner's pattern was learned from (0 means it's still the guess).
  learned_days: number;
}

export function hourOfWeek(ms: number): number {
  const d = new Date(ms + IST_OFFSET_MS);
  return d.getUTCDay() * 24 + d.getUTCHours();
}

// Calls fn for each hour of the week [from, to) touches, with how many hours of it fall there.
export function eachHour(from: number, to: number, fn: (hour: number, hours: number) => void): void {
  let t = from;
  while (t < to) {
    const next = Math.min(to, Math.floor((t + IST_OFFSET_MS) / HOUR_MS + 1) * HOUR_MS - IST_OFFSET_MS);
    fn(hourOfWeek(t), (next - t) / HOUR_MS);
    t = next;
  }
}

// Sum of a per-hour series over [from, to), counting part hours in part.
export function sumOver(series: number[], from: number, to: number): number {
  let total = 0;
  // A whole week at a time first, so a long span doesn't walk every hour.
  const weeks = Math.floor((to - from) / (WEEK_HOURS * HOUR_MS));
  if (weeks > 0) {
    total += weeks * series.reduce((s, v) => s + v, 0);
    from += weeks * WEEK_HOURS * HOUR_MS;
  }
  eachHour(from, to, (h, hours) => (total += series[h] * hours));
  return total;
}

// The typical owner's week: office hours on weekdays, some evening work, a lighter Saturday and a quiet
// Sunday, adding up to PRIOR_OWNER_WEEK_PCT.
export function priorOwnerWeek(): number[] {
  const day = (h: number) => (h >= 10 && h < 19 ? (h === 13 ? 0.6 : 1) : h === 9 ? 0.5 : h >= 19 && h < 23 ? 0.5 : h === 23 || h === 0 ? 0.25 : 0.02);
  const shape = Array.from({ length: WEEK_HOURS }, (_, i) => {
    const dow = Math.floor(i / 24);
    return day(i % 24) * (dow === 0 ? 0.25 : dow === 6 ? 0.5 : 1);
  });
  const total = shape.reduce((s, v) => s + v, 0);
  return shape.map((v) => (v * PRIOR_OWNER_WEEK_PCT) / total);
}

const PRIOR = priorOwnerWeek();

// Run-minutes of these runs inside [from, to).
function runMinutes(runs: RunSpan[], from: number, to: number): number {
  let ms = 0;
  for (const r of runs) {
    const s = Math.max(r.start, from);
    const e = Math.min(r.end, to);
    if (e > s) ms += e - s;
  }
  return ms / 60_000;
}

const sameReset = (a: number | null, b: number | null) => a != null && b != null && Math.abs(a - b) < 10 * 60_000;

interface Step {
  from: number;
  to: number;
  week: number | null;
  five: number | null;
  arjun: number;
}

// Consecutive readings of one account, as the change between them and Arjun's run-minutes meanwhile.
// A change across a window's reset doesn't count for that window.
function steps(readings: Reading[], runs: RunSpan[]): Step[] {
  const out: Step[] = [];
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1];
    const b = readings[i];
    if (b.at - a.at > MAX_GAP_MS || b.at <= a.at) continue;
    const week =
      a.seven_day_pct != null && b.seven_day_pct != null && sameReset(a.seven_day_resets_at, b.seven_day_resets_at)
        ? b.seven_day_pct - a.seven_day_pct
        : null;
    const five =
      a.five_hour_pct != null && b.five_hour_pct != null && sameReset(a.five_hour_resets_at, b.five_hour_resets_at)
        ? b.five_hour_pct - a.five_hour_pct
        : null;
    out.push({ from: a.at, to: b.at, week, five, arjun: runMinutes(runs, a.at, b.at) });
  }
  return out;
}

export function learn(input: { accounts: AccountInfo[]; readings: Reading[]; runs: RunSpan[]; nowMs: number }): Learned {
  const { accounts, nowMs } = input;
  const readingsBy = new Map<number, Reading[]>();
  for (const r of input.readings) {
    if (r.at < nowMs - LEARN_DAYS * 86400_000) continue;
    (readingsBy.get(r.account_id) ?? readingsBy.set(r.account_id, []).get(r.account_id)!).push(r);
  }
  for (const list of readingsBy.values()) list.sort((x, y) => x.at - y.at);
  const runsBy = new Map<number, RunSpan[]>();
  for (const r of input.runs) {
    if (r.account_id == null) continue;
    (runsBy.get(r.account_id) ?? runsBy.set(r.account_id, []).get(r.account_id)!).push(r);
  }
  const stepsBy = new Map(accounts.map((a) => [a.id, steps(readingsBy.get(a.id) ?? [], runsBy.get(a.id) ?? [])]));

  // The run cost, from the mains: all of their use is Arjun's. A ratio of totals, so readings rounded
  // to whole percents even out.
  let used = 0;
  let minutes = 0;
  for (const a of accounts.filter((x) => x.is_main)) {
    for (const s of stepsBy.get(a.id)!) {
      if (s.week == null || s.to < nowMs - COST_DAYS * 86400_000) continue;
      used += s.week * a.plan_size;
      minutes += s.arjun;
    }
  }
  const measured = minutes >= MIN_COST_MINUTES && used > 0;
  const runCost = measured ? Math.min(2, Math.max(0.02, used / minutes)) : DEFAULT_RUN_COST;

  const models = new Map<number, AccountModel>();
  for (const a of accounts) {
    const list = stepsBy.get(a.id)!;
    // How the 5-hour window compares with the week: whoever used it, both moved together.
    let five = 0;
    let week = 0;
    for (const s of list) {
      if (s.five == null || s.week == null) continue;
      five += s.five;
      week += s.week;
    }
    const windowRatio = week >= 5 && five > 0 ? Math.min(30, Math.max(1, five / week)) : defaultWindowRatio(a.plan_size);

    if (a.is_main) {
      models.set(a.id, { owner: new Array(WEEK_HOURS).fill(0), window_ratio: windowRatio, learned_days: 0 });
      continue;
    }
    // The owner's use: each change less what Arjun's runs would have used, spread over the hours it
    // covers. Kept signed until the hour's total, so rounding doesn't push it up.
    const ownerSum = new Array(WEEK_HOURS).fill(0);
    const seen = new Array(WEEK_HOURS).fill(0);
    let seenHours = 0;
    for (const s of list) {
      if (s.week == null) continue;
      const owner = s.week - (s.arjun * runCost) / a.plan_size;
      const span = (s.to - s.from) / HOUR_MS;
      eachHour(s.from, s.to, (h, hours) => {
        ownerSum[h] += (owner * hours) / span;
        seen[h] += hours;
      });
      seenHours += span;
    }
    const owner = ownerSum.map((sum, h) => Math.max(0, (sum + PRIOR[h] * PRIOR_WEIGHT_HOURS) / (seen[h] + PRIOR_WEIGHT_HOURS)));
    models.set(a.id, { owner, window_ratio: windowRatio, learned_days: seenHours / 24 });
  }

  return { run_cost: runCost, run_cost_measured: measured, accounts: models, demand: demand(input.runs, nowMs) };
}

// Arjun's run-minutes in each hour of the week, averaged over the last few weeks. Weeks before Arjun's
// first run don't count, so a new Arjun isn't read as idle.
export function demand(runs: RunSpan[], nowMs: number): number[] {
  const from = nowMs - DEMAND_WEEKS * WEEK_HOURS * HOUR_MS;
  const first = runs.reduce((m, r) => Math.min(m, r.start), Infinity);
  const since = Math.max(from, Number.isFinite(first) ? first : nowMs);
  const out = new Array(WEEK_HOURS).fill(0);
  const covered = new Array(WEEK_HOURS).fill(0);
  eachHour(since, nowMs, (h, hours) => (covered[h] += hours));
  for (const r of runs) {
    const s = Math.max(r.start, since);
    const e = Math.min(r.end, nowMs);
    if (e > s) eachHour(s, e, (h, hours) => (out[h] += hours * 60));
  }
  return out.map((m, h) => (covered[h] > 0 ? m / covered[h] : 0));
}
