import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseAccount, detectLoginFailure, nextFreeAt, parseUsage, hasFiveHourLimit, hasWeeklyLimit, plan, planSizeFromTier } from "../dist/server/routing.js";
import { priorOwnerWeek } from "../dist/server/forecast.js";

// Tuesday 27 Oct 2026, 3:30pm IST: a working hour.
const NOW = Date.parse("2026-10-27T10:00:00Z");
const NIGHT = Date.parse("2026-10-27T21:30:00Z"); // 3am IST
const inHours = (h, from = NOW) => new Date(from + h * 3600_000).toISOString();
const LATER = "2026-10-27T13:00:00.000Z";
const EARLIER = "2026-10-27T09:00:00.000Z";
const S = { keep_weekly_pct: 15, keep_5h_pct: 10 };
const HOURS = 168;

const account = (id, fields = {}) => ({
  id,
  name: `a${id}`,
  position: id,
  is_main: id === 1,
  enabled: true,
  folder_exists: true,
  login_error: null,
  limited_until: null,
  five_hour_pct: null,
  five_hour_resets_at: null,
  seven_day_pct: null,
  seven_day_resets_at: null,
  plan_size: 5,
  running: 0,
  recent_minutes: 0,
  ...fields,
});

// What routing knows from the past: Arjun's work spread evenly over the week (a run going all the time),
// and each fallback's owner on the typical office week unless a test says otherwise.
function learned(owners = {}, { demand = 60, run_cost = 0.17 } = {}) {
  const accounts = new Map();
  for (let id = 1; id <= 9; id++) {
    accounts.set(id, { owner: owners[id] ?? (id === 1 ? new Array(HOURS).fill(0) : priorOwnerWeek()), window_ratio: 10, learned_days: 14 });
  }
  return { run_cost, run_cost_measured: true, accounts, demand: new Array(HOURS).fill(demand) };
}
const L = learned();
const pick = (accounts, at = NOW, model = L) => chooseAccount(accounts, model, S, at)?.id ?? null;
const planOf = (accounts, id, at = NOW, model = L) => plan(accounts, model, S, at).accounts.find((p) => p.id === id);
const week = (pct, hours) => ({ seven_day_pct: pct, seven_day_resets_at: inHours(hours) });
const five = (pct, hours) => ({ five_hour_pct: pct, five_hour_resets_at: inHours(hours) });

test("a main account takes runs first while it's behind its plan", () => {
  assert.equal(pick([account(2), account(1), account(3)]), 1);
  assert.equal(plan([account(1), account(2)], L, S, NOW).reason, "behind plan");
});

test("a main is paced to last until its weekly reset, so the fallbacks fill in once it's at its plan", () => {
  // Half a Max week left with 6 days to go is about a quarter of a run at once. With a run going all
  // the last half hour it's well over that, and the fallback takes the run.
  const main = account(1, { ...week(50, 144), ...five(20, 3) });
  assert.equal(pick([main, account(2, week(10, 100))]), 1);
  const busy = { ...main, running: 1, recent_minutes: 30 };
  assert.equal(pick([busy, account(2, week(10, 100))]), 2);
  // The same half week left with a day to go is 6× the pace, and it's behind again.
  assert.equal(pick([{ ...busy, ...week(50, 24), ...five(20, 3) }, account(2, week(10, 100))]), 1);
});

test("a main's whole week is Arjun's, a fallback's is less its owner's expected use and the buffer", () => {
  const accounts = [account(1, week(40, 84)), account(2, week(40, 84))];
  const main = planOf(accounts, 1);
  assert.equal(main.spare_week, 60);
  assert.equal(main.owner_week, 0);
  const fallback = planOf(accounts, 2);
  // The typical owner uses 40% a week; 3½ days from Tuesday afternoon is a little over half of it.
  assert.ok(fallback.owner_week > 25 && fallback.owner_week < 35, String(fallback.owner_week));
  assert.equal(fallback.keep_week, 15);
  assert.ok(Math.abs(fallback.spare_week - (60 - fallback.owner_week - 15)) < 1e-9);
});

test("a fallback whose spare is gone isn't used while another account has spare, even over its plan", () => {
  const main = account(1, { ...week(50, 144), running: 3, recent_minutes: 90 });
  const spent = account(2, week(70, 100)); // 30% left, its owner needs more than that by Saturday
  assert.ok(planOf([main, spent], 2).spare_week < 0);
  assert.equal(planOf([main, spent], 2).target, 0);
  assert.equal(pick([main, spent]), 1);
  assert.equal(plan([main, spent], L, S, NOW).reason, "over plan");
});

test("runs never wait while any account has room: with no spare anywhere, the one that hurts least takes it", () => {
  const spent = account(2, week(70, 100));
  const worse = account(3, week(85, 100));
  const fullMain = account(1, week(100, 100));
  assert.equal(pick([fullMain, worse, spent]), 2);
  assert.equal(plan([fullMain, worse, spent], L, S, NOW).reason, "no spare");
  // Only when nothing has room at all.
  assert.equal(pick([fullMain, account(2, week(100, 50))]), null);
});

test("a new run only goes where the runs already there can finish before the 5-hour limit", () => {
  // The main has spare for the week, but 7 runs on it would take its window past 100% (30 Nov 2026:
  // a fresh Max main took every run and hit its 5-hour limit in an hour). The fallback takes it.
  const main = account(1, { ...week(5, 90), ...five(85, 3), running: 6, recent_minutes: 180 });
  const fb = account(2, { ...week(10, 100), ...five(10, 3) });
  assert.equal(planOf([main, fb], 1).headroom, false);
  assert.equal(pick([main, fb]), 2);
  // With nowhere else to go it still takes the run: runs never wait while an account has room.
  assert.equal(pick([main, account(2, { ...week(100, 100) })]), 1);
});

test("with no spare anywhere, runs spread over the accounts instead of piling onto one", () => {
  // Both owners' shares are used. a2 has a little more room by the readings, but Arjun has been
  // running 6 runs on it for the last half hour, which the readings don't show yet.
  const a2 = account(2, { ...week(85, 30), ...five(20, 3), running: 6, recent_minutes: 150 });
  const a3 = account(3, { ...week(87, 30), ...five(20, 3) });
  assert.equal(plan([a2, a3], L, S, NOW).reason, "no spare");
  assert.equal(pick([a2, a3]), 3);
  assert.equal(pick([{ ...a2, running: 0, recent_minutes: 0 }, a3]), 2);
});

test("a fallback is planned for the hours its owner doesn't work", () => {
  // Two owners with the same week, one working Tuesday afternoons and one working Tuesday nights.
  const afternoons = new Array(HOURS).fill(0.02);
  const nights = new Array(HOURS).fill(0.02);
  for (let d = 1; d <= 5; d++) for (let h = 10; h < 19; h++) afternoons[d * 24 + h] = 0.5;
  for (let d = 1; d <= 5; d++) for (let h = 0; h < 6; h++) nights[d * 24 + h] = 0.5;
  const model = learned({ 2: afternoons, 3: nights });
  const accounts = [account(1, week(100, 100)), account(2, week(10, 100)), account(3, week(10, 100))];
  // Now (Tuesday 3:30pm) the night worker's account takes the run; at 3am, the afternoon worker's.
  assert.ok(planOf(accounts, 3, NOW, model).target > 3 * planOf(accounts, 2, NOW, model).target);
  assert.equal(pick(accounts, NOW, model), 3);
  const atNight = accounts.map((a) => ({ ...a, seven_day_resets_at: inHours(100, NIGHT) }));
  assert.equal(pick(atNight, NIGHT, model), 2);
});

test("while the owner usually works, their usual 5-hour use and the buffer stay free in the window", () => {
  const accounts = (at) => [account(1, week(100, 100)), account(2, { ...week(10, 100), five_hour_pct: 70, five_hour_resets_at: inHours(4, at) }), account(3, week(10, 100))];
  // Tuesday afternoon: 70% of the window used leaves less than the owner usually needs.
  assert.ok(planOf(accounts(NOW), 2).spare_5h < 0);
  assert.equal(pick(accounts(NOW)), 3);
  // At 3am, with the window resetting before the owner starts, the rest of it is Arjun's.
  const night = planOf(accounts(NIGHT), 2, NIGHT);
  assert.ok(night.spare_5h > 25, String(night.spare_5h));
});

test("in a fallback's last day before its reset, the buffer fades and its spare comes first", () => {
  // At 3am, 10 hours before the fallback's reset.
  const accounts = [account(1, { seven_day_pct: 10, seven_day_resets_at: inHours(100, NIGHT) }), account(2, { seven_day_pct: 60, seven_day_resets_at: inHours(10, NIGHT) })];
  const p = planOf(accounts, 2, NIGHT);
  assert.equal(p.tier, "first");
  assert.ok(Math.abs(p.keep_week - (15 * 10) / 24) < 1e-9);
  // What's left of its week, in 10 hours, is far more than the main's share of its 4 days.
  assert.ok(p.target > 5 * planOf(accounts, 1, NIGHT).target);
  assert.equal(pick(accounts, NIGHT), 2);
  // Earlier in the week the same account is planned after the mains.
  assert.equal(planOf([account(1), account(2, week(60, 30))], 2).tier, "fallback");
});

test("a burst is spread over the accounts by their targets, counting the runs going", () => {
  // At 3am, when the owners are asleep and the fallbacks are planned for.
  const at = (h) => inHours(h, NIGHT);
  const accounts = [
    account(1, { seven_day_pct: 40, seven_day_resets_at: at(60) }),
    account(2, { seven_day_pct: 10, seven_day_resets_at: at(100) }),
    account(3, { seven_day_pct: 30, seven_day_resets_at: at(100) }),
  ];
  const targets = plan(accounts, L, S, NIGHT).accounts.map((p) => p.target);
  const total = targets.reduce((a, b) => a + b, 0);
  const got = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    const id = chooseAccount(accounts, L, S, NIGHT).id;
    got[id - 1]++;
    accounts[id - 1].running++;
  }
  // Each account's share of the runs is its share of the targets, to within a run or two.
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(got[i] - (30 * targets[i]) / total) <= 2, JSON.stringify({ got, targets }));
  assert.ok(got.every((n) => n > 0));
});

test("a bigger plan gets a bigger target", () => {
  const accounts = [account(1, { ...week(40, 84), plan_size: 10 }), account(4, { ...week(40, 84), is_main: true, plan_size: 5 })];
  assert.ok(Math.abs(planOf(accounts, 1).target / planOf(accounts, 4).target - 2) < 1e-9);
});

test("an account with no weekly limit (Enterprise) is held back only by its 5-hour window", () => {
  const enterprise = account(2, five(30, 2));
  assert.equal(hasWeeklyLimit(enterprise), false);
  const p = planOf([account(1, week(100, 10)), enterprise], 2);
  assert.equal(p.spare_week, null);
  assert.ok(p.target > 0 && p.target < 10_000);
});

test("an Ultra account with no 5-hour limit is planned on its week alone", () => {
  const ultra = account(1, { ...week(40, 84), plan_size: 10 });
  assert.equal(hasFiveHourLimit(ultra), false);
  assert.equal(hasWeeklyLimit(ultra), true);
  assert.equal(planOf([ultra], 1).spare_5h, null);
  // No reading yet: assume both limits.
  assert.equal(hasFiveHourLimit(account(4)), true);
});

test("the weekly window counts too", () => {
  assert.equal(pick([account(1, week(100, 3)), account(2)]), 2);
});

test("a reading whose window has reset no longer counts", () => {
  assert.equal(pick([account(1, { five_hour_pct: 100, five_hour_resets_at: EARLIER }), account(2)]), 1);
});

test("skips accounts that are off, limited, logged out or missing", () => {
  const full = week(100, 3);
  assert.equal(pick([account(1, full), account(2, { enabled: false }), account(3)]), 3);
  assert.equal(pick([account(1, full), account(2, { limited_until: LATER }), account(3)]), 3);
  assert.equal(pick([account(1, full), account(2, { login_error: "Please run /login" }), account(3)]), 3);
  assert.equal(pick([account(1, full), account(2, { folder_exists: false }), account(3)]), 3);
  // A limit that has passed doesn't.
  assert.equal(pick([account(1, { limited_until: EARLIER }), account(2)]), 1);
});

test("unknown usage counts as room", () => {
  assert.equal(pick([account(1)]), 1);
  // Even for an account routing has learned nothing about.
  assert.equal(chooseAccount([account(7)], { ...L, accounts: new Map() }, S, NOW)?.id, 7);
});

test("reads the plan size from the login's rate-limit tier", () => {
  assert.equal(planSizeFromTier("default_claude_max_5x"), 5);
  // Max 20x is now Ultra, whose week is 10× Pro's.
  assert.equal(planSizeFromTier("default_claude_max_20x"), 10);
  assert.equal(planSizeFromTier("default_claude_ultra"), 10);
  assert.equal(planSizeFromTier("default_claude_max"), 5);
  assert.equal(planSizeFromTier("default_claude_ai"), 1);
  assert.equal(planSizeFromTier(null), null);
});

test("says when the earliest account frees up", () => {
  const soon = "2026-10-27T11:00:00.000Z";
  const accounts = [
    account(1, { limited_until: LATER }),
    account(2, { five_hour_pct: 100, five_hour_resets_at: soon }),
    account(3, { login_error: "x" }),
  ];
  assert.equal(nextFreeAt(accounts, NOW), soon);
  // Out on both windows: free once the later one resets.
  assert.equal(
    nextFreeAt([account(1, { five_hour_pct: 100, five_hour_resets_at: soon, seven_day_pct: 100, seven_day_resets_at: LATER })], NOW),
    LATER,
  );
  assert.equal(nextFreeAt([account(1, { enabled: false }), account(2, { login_error: "x" })], NOW), null);
});

test("reads the usage reply", () => {
  assert.deepEqual(
    parseUsage({
      five_hour: { utilization: 42.5, resets_at: "2026-10-27T13:00:00+00:00" },
      seven_day: { utilization: 12, resets_at: "2026-11-01T00:00:00Z" },
      seven_day_opus: { utilization: 80, resets_at: null },
    }),
    {
      five_hour_pct: 42.5,
      five_hour_resets_at: "2026-10-27T13:00:00.000Z",
      seven_day_pct: 12,
      seven_day_resets_at: "2026-11-01T00:00:00.000Z",
    },
  );
  assert.deepEqual(parseUsage({ five_hour: null, seven_day: { utilization: 3, resets_at: null } }), {
    five_hour_pct: null,
    five_hour_resets_at: null,
    seven_day_pct: 3,
    seven_day_resets_at: null,
  });
  assert.equal(parseUsage({}), null);
  assert.equal(parseUsage("nope"), null);
});

test("reads a list of limits too", () => {
  const usage = parseUsage({
    limits: [
      { kind: "weekly_model", model: "opus", percent: 90, resets_at: 1793000000 },
      { kind: "five_hour", percent: 61, resets_at: 1793000000 },
      { kind: "weekly", percent: 20, resets_at: "2026-11-01T00:00:00Z" },
    ],
  });
  assert.equal(usage.five_hour_pct, 61);
  assert.equal(usage.five_hour_resets_at, new Date(1793000000 * 1000).toISOString());
  assert.equal(usage.seven_day_pct, 20);
});

test("recognises a login that stopped working", () => {
  assert.ok(detectLoginFailure("Invalid API key · Please run /login"));
  assert.ok(detectLoginFailure('API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'));
  assert.ok(detectLoginFailure("OAuth token has expired. Please obtain a new token or refresh your existing token."));
  // A sign-in that reached its time limit (what took an account out on 24 Nov 2026), and the other ways
  // Claude Code says a login needs doing again.
  assert.ok(
    detectLoginFailure(
      "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
    ),
  );
  assert.ok(detectLoginFailure("Failed to authenticate: this login reached its time limit · Sign in again to continue"));
  assert.ok(detectLoginFailure("Login reached its time limit · Please run /login"));
  assert.ok(detectLoginFailure("Login expired · Run /login to sign in again, or re-authenticate your Anthropic profile"));
  assert.ok(detectLoginFailure("OAuth refresh token is no longer valid; run /login to re-authenticate"));
  assert.ok(detectLoginFailure("Your organization has disabled API key authentication · Run /login to sign in with your claude.ai account"));
  assert.ok(!detectLoginFailure("All done. Opened PR #12."));
  // Passes by itself, so the account stays in use.
  assert.ok(
    !detectLoginFailure(
      "Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh) · Try again in a minute; if it keeps happening, close other Claude Code windows or sign in again with /login",
    ),
  );
});
