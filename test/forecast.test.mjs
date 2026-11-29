import assert from "node:assert/strict";
import { test } from "node:test";
import { demand, hourOfWeek, learn, priorOwnerWeek, sumOver, DEFAULT_RUN_COST } from "../dist/server/forecast.js";

const H = 3600_000;
// Monday 2 Nov 2026, midnight IST.
const MONDAY = Date.parse("2026-11-01T18:30:00Z");

test("hours of the week are in IST, from Sunday midnight", () => {
  assert.equal(hourOfWeek(MONDAY - 24 * H), 0);
  assert.equal(hourOfWeek(MONDAY + 10 * H), 34);
  assert.equal(hourOfWeek(MONDAY + 10.99 * H), 34);
  assert.equal(hourOfWeek(MONDAY + 6 * 24 * H - 1), 167);
});

test("sums a series over a span, counting part hours in part", () => {
  const ones = new Array(168).fill(1);
  assert.equal(sumOver(ones, MONDAY, MONDAY + 2.5 * H), 2.5);
  assert.ok(Math.abs(sumOver(ones, MONDAY + 0.25 * H, MONDAY + 10 * 24 * H) - (240 - 0.25)) < 1e-9);
});

test("the guess for an owner's week adds up to 40%, quiet at night and on Sundays", () => {
  const prior = priorOwnerWeek();
  assert.ok(Math.abs(prior.reduce((s, v) => s + v, 0) - 40) < 1e-9);
  assert.ok(prior[34] > 10 * prior[24 + 3]); // Monday 10am against Monday 3am
  assert.ok(prior[34] > 3 * prior[10]); // against Sunday 10am
});

// Readings every 10 minutes for `days`, with use(t) giving each account's percent of the week used in
// that 10 minutes, and the week resetting at the end.
function readings(id, days, use, start = MONDAY - 14 * 24 * H) {
  const out = [];
  let pct = 0;
  const reset = start + 7 * 24 * H;
  for (let t = start; t < start + days * 24 * H; t += 10 * 60_000) {
    const end = start + Math.ceil((t - start + 1) / (7 * 24 * H)) * 7 * 24 * H;
    if (out.length && end !== out.at(-1).seven_day_resets_at) pct = 0;
    pct += use(t);
    out.push({ account_id: id, at: t, five_hour_pct: null, five_hour_resets_at: null, seven_day_pct: pct, seven_day_resets_at: end ?? reset });
  }
  return out;
}

test("learns what a run costs from the main accounts", () => {
  // One run going all the time on a Max main, using 1% of its week every 30 minutes: 5 × 1 / 30.
  const start = MONDAY - 7 * 24 * H;
  const runs = [{ account_id: 1, start, end: start + 6 * 24 * H }];
  const got = learn({
    accounts: [{ id: 1, is_main: true, plan_size: 5 }],
    readings: readings(1, 6, () => 1 / 3, start),
    runs,
    nowMs: start + 6 * 24 * H,
  });
  assert.ok(got.run_cost_measured);
  assert.ok(Math.abs(got.run_cost - 5 / 30) < 0.005, String(got.run_cost));
  // Too little to go on: the default.
  const none = learn({ accounts: [{ id: 1, is_main: true, plan_size: 5 }], readings: [], runs: [], nowMs: start });
  assert.equal(none.run_cost, DEFAULT_RUN_COST);
  assert.equal(none.run_cost_measured, false);
});

test("learns a fallback owner's week, with Arjun's runs on it taken out", () => {
  // Two weeks: the owner uses 2% an hour on weekdays 10am–1pm IST; Arjun runs on the account every
  // night from midnight to 4am, at the default cost (Max: 0.17/5 of its week a minute).
  const start = MONDAY - 14 * 24 * H;
  const runs = [];
  for (let d = 0; d < 14; d++) runs.push({ account_id: 2, start: start + d * 24 * H, end: start + d * 24 * H + 4 * H });
  const working = (t) => {
    const h = hourOfWeek(t);
    return h % 24 >= 10 && h % 24 < 13 && h >= 24 && h < 144;
  };
  const arjun = (t) => runs.some((r) => t >= r.start && t < r.end);
  const got = learn({
    accounts: [
      { id: 1, is_main: true, plan_size: 5 },
      { id: 2, is_main: false, plan_size: 5 },
    ],
    readings: readings(2, 14, (t) => (working(t) ? 2 / 6 : 0) + (arjun(t) ? (10 * DEFAULT_RUN_COST) / 5 : 0), start),
    runs,
    nowMs: start + 14 * 24 * H,
  });
  const owner = got.accounts.get(2).owner;
  // Monday 11am: about 2% an hour (the guess pulls it a little toward itself).
  assert.ok(owner[35] > 1.5 && owner[35] < 2.1, String(owner[35]));
  // Monday 2am, when only Arjun ran: about nothing.
  assert.ok(owner[26] < 0.1, String(owner[26]));
  assert.ok(Math.abs(got.accounts.get(2).learned_days - 14) < 0.1);
  // A main has no owner.
  assert.ok(got.accounts.get(1).owner.every((v) => v === 0));
});

test("learns how a 5-hour window compares with the week", () => {
  const start = MONDAY;
  const list = [];
  for (let i = 0; i < 20; i++) {
    list.push({ account_id: 1, at: start + i * 10 * 60_000, five_hour_pct: i * 6, five_hour_resets_at: start + 5 * H, seven_day_pct: i, seven_day_resets_at: start + 100 * H });
  }
  const got = learn({ accounts: [{ id: 1, is_main: true, plan_size: 10 }], readings: list, runs: [], nowMs: start + 4 * H });
  assert.equal(got.accounts.get(1).window_ratio, 6);
  // Without enough to go on, the default: 10 for Max.
  const none = learn({ accounts: [{ id: 2, is_main: false, plan_size: 5 }], readings: [], runs: [], nowMs: start });
  assert.equal(none.accounts.get(2).window_ratio, 10);
});

test("Arjun's work is averaged per hour of the week, over the weeks it has run", () => {
  // A run going every Monday 10–11am IST for three weeks, and one only last Tuesday.
  const now = MONDAY + 7 * 24 * H;
  const runs = [0, 1, 2].map((w) => ({ account_id: 1, start: MONDAY - w * 7 * 24 * H + 10 * H, end: MONDAY - w * 7 * 24 * H + 11 * H }));
  runs.push({ account_id: 2, start: MONDAY + 34 * H, end: MONDAY + 35 * H });
  const d = demand(runs, now);
  assert.equal(d[34], 60);
  assert.ok(Math.abs(d[58] - 20) < 1e-9);
  assert.equal(d[3], 0);
});
