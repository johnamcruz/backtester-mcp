import { describe, expect, it } from "vitest";
import { SESSION_READ_DAYS, flowBars, sessionReach, sessionReadFrom } from "../src/flowtools.js";
import { MINUTE_MS, addPrint, barReads, newBucket, recordOf, type MinuteRecord } from "../src/orderflow.js";

/**
 * The reach of cvd and rthCvd (projectx-mcp test/flowreads-bounds.test.ts, H2 and N1): bars of the last 4 calendar
 * days' sessions, where "now" is the replay clock; older bars and the bars of sessions ahead have them null, with a
 * sessionNote. The live-only cases there (24 h of kept history, the recorder's CSV, the tick cache, the 3 s budget)
 * have no counterpart in a replay: the store holds every minute and the tick size is NQ's 0.25.
 */
const MIN = MINUTE_MS;
const iso = (t: number) => new Date(t).toISOString();
const rec = (t: number, bv: number, sv: number, complete = true): MinuteRecord => {
  const b = newBucket(t);
  if (bv) addPrint(b, { t, price: 100, size: bv, side: "buy" });
  if (sv) addPrint(b, { t, price: 99.75, size: sv, side: "sell" });
  return recordOf(b, complete);
};
const every = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / MIN) }, (_, k) => rec(from + k * MIN, 3, 1));
const run = (records: MinuteRecord[], times: number[], unit: number, now: number) =>
  flowBars(new Map(records.map((r) => [r.t, r])), times.map((t) => ({ t: iso(t) })), unit, [], 10, { now, tick: 0.25 });

const NOW = Date.UTC(2026, 9, 13, 20, 30); // 15:30 CDT Tue 2026-10-13 (trading day starts 2026-10-12 22:00Z)

describe("the reach of cvd and rthCvd follows the replay clock", () => {
  it("is SESSION_READ_DAYS = 4 calendar days of sessions, plus 2 days after now's trading day start", () => {
    expect(SESSION_READ_DAYS).toBe(4);
    // Tue 2026-10-13 15:30 CDT: trading day Mon 17:00 CDT (22:00Z); minus 4 days plus 2 h is Thu 10-08 19:00 CDT, whose session began Thu 17:00 CDT.
    expect(sessionReach(NOW)).toEqual({ floor: Date.UTC(2026, 9, 8, 22, 0), ceil: Date.UTC(2026, 9, 12, 22, 0) + 48 * 3600_000 });
    // The same instant a week later reaches a week later: the reach is the clock's, not a constant window.
    expect(sessionReach(NOW + 7 * 24 * 3600_000).floor).toBe(Date.UTC(2026, 9, 15, 22, 0));
  });

  it("a bar ten years old costs nothing and has none; sessionNote says so", () => {
    const hours = 3600_000;
    const times = [NOW - 10 * 365 * 24 * hours, NOW - 60 * MIN].map((t) => Math.floor(t / hours) * hours);
    const res = run(every(NOW - 24 * hours, NOW), times, 60, NOW);
    expect(res.bars[0].flow).toMatchObject({ complete: false, cvd: null, rthCvd: null });
    expect(res.sessionNote).toMatch(/last 4 calendar days' sessions/);
    expect(sessionReadFrom(times.map((t) => ({ t: iso(t) })), 60, NOW)).toBe(Date.UTC(2026, 9, 12, 22, 0));
    expect(sessionReadFrom([{ t: iso(times[0]) }], 60, NOW)).toBeNull();
  });

  it("serves cvd and rthCvd for bars of today and of the previous trading day, and not for older ones", () => {
    const old = Date.UTC(2026, 9, 5, 16, 0); // Monday a week earlier, before the floor
    const prev = Date.UTC(2026, 9, 12, 14, 0); // Monday 09:00 CDT, the previous trading day
    const prevStart = Date.UTC(2026, 9, 11, 22, 0); // Sun 17:00 CDT
    const res = run([...every(old, old + 60 * MIN), ...every(prevStart, NOW)], [old, prev, NOW - 60 * MIN], 60, NOW);
    const [a, b, c] = res.bars.map((x) => x.flow);
    expect(a.cvd).toBeNull();
    expect(b.cvd).toBe((2 * (prev + 60 * MIN - prevStart)) / MIN);
    expect(c.cvd).not.toBeNull();
    expect(c.rthCvd).toBeNull(); // the hour 14:30-15:30 CDT straddles 15:00
  });

  // Monday 2026-10-12 10:00 CDT; its trading day started Sunday 17:00 CDT, the floor is the session that began Wednesday 2026-10-07 17:00 CDT.
  const MON = Date.UTC(2026, 9, 12, 15, 0);
  const FLOOR = Date.UTC(2026, 9, 7, 22, 0);

  it("on a Monday, Friday's bars keep cvd and rthCvd", () => {
    const fri = Date.UTC(2026, 9, 9, 18, 0); // Friday 13:00 CDT; its session started Thursday 17:00 CDT
    const res = run(every(FLOOR - 10 * MIN, MON), [fri], 5, MON);
    // 17:00 Thursday to 13:05 Friday: 1205 minutes; 08:30 to 13:05: 275 minutes; delta 2 each.
    expect(res.bars[0].flow).toMatchObject({ complete: true, cvd: 2 * 1205, rthCvd: 2 * 275 });
    expect(res.sessionNote).toBeUndefined();
  });

  it("the floor is exact: a bar whose last minute is the floor has cvd, the bar before it has none, with a note", () => {
    const res = run(every(FLOOR - 10 * MIN, MON), [FLOOR - 5 * MIN, FLOOR - 4 * MIN], 5, MON);
    const [before, at] = res.bars.map((b) => b.flow);
    expect(before).toMatchObject({ complete: true, cvd: null, rthCvd: null });
    expect(at).toMatchObject({ complete: true, cvd: 2 }); // the floor session's first minute
    expect(res.sessionNote).toContain(`from ${iso(FLOOR)}`);
  });

  it.each([
    ["the week after the spring-forward Sunday", Date.UTC(2027, 2, 18, 15, 0), Date.UTC(2027, 2, 13, 23, 0)], // now Thu 10:00 CDT; floor Sat 17:00 CST
    ["the week after the fall-back Sunday", Date.UTC(2026, 10, 5, 16, 0), Date.UTC(2026, 9, 31, 22, 0)], // now Thu 10:00 CST; floor Sat 17:00 CDT
  ])("the 4-day floor is the documented session across a DST change (%s)", (_name, now, floor) => {
    // Without the 2 h of slack the spring-forward floor lands on 16:00 CST, one session (a day) too early.
    const res = run(every(floor - 26 * 3600_000, now), [floor - 5 * MIN, floor - 4 * MIN], 5, now);
    const [before, at] = res.bars.map((b) => b.flow);
    expect(before).toMatchObject({ complete: true, cvd: null });
    expect(at).toMatchObject({ complete: true, cvd: 2 });
    expect(res.sessionNote).toContain(`from ${iso(floor)}`);
  });

  it("the reach ends at the second trading day ahead: the last minute before it is served, the bar ending on it is not", () => {
    const ceil = Date.UTC(2026, 9, 12, 22, 0) + 2 * 24 * 3600_000;
    const res = run(every(Date.UTC(2026, 9, 8, 22, 0), ceil + 10 * MIN), [ceil - 5 * MIN, ceil - 4 * MIN], 5, NOW);
    const [inside, on] = res.bars.map((b) => b.flow);
    expect(inside).toMatchObject({ complete: true, cvd: 2 * 1440 });
    expect(on).toMatchObject({ complete: true, cvd: null, rthCvd: null });
  });

  it("a bar crossing the 17:00 CT session start takes cvd from the new session, and no rthCvd", () => {
    const start = Date.UTC(2026, 9, 13, 21, 58); // 16:58 CDT
    const m = new Map([0, 1, 2, 3, 4].map((k) => [start + k * MIN, rec(start + k * MIN, 3, 1)]));
    const cvd = new Map([[start + 4 * MIN, 6]]); // minutes 17:00 to 17:02 of the new session
    const rthCvd = new Map<number, number | null>([[start + 4 * MIN, 99]]);
    expect(barReads(m, start, 5, 100, 0.25, cvd, rthCvd, { open: 1, close: 2 })).toMatchObject({ cvd: 6, rthCvd: null });
  });

  it("a bar time that does not parse has empty flow and does not trigger the note", () => {
    const res = flowBars(new Map(), [{ t: "garbage" }], 5, [2], 10, { now: NOW, tick: 0.25 });
    expect(res.bars[0].flow).toMatchObject({ complete: false, cvd: null, rthCvd: null, poc: null, windows: { "2": { ofiTrade: null, delta: null } } });
    expect(res.sessionNote).toBeUndefined();
  });
});
