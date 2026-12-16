import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStore } from "../src/storebuild.js";
import { flat, setup, tmp, writeData } from "./helpers.js";
import type { L1Row } from "./orderbook.js";
import { writeSource } from "./orderbook.js";
import { Z, builtStore } from "./storefixture.js";

/**
 * cvd, rthCvd, poc and the stacked imbalances through the whole replay path: synthetic order-book parquet -> the derived
 * store (flow files with per-price volume) -> get_bars at a replay clock. Every minute of the session carries a quote
 * (bid P - 0.25, ask P) and prints at the ask (buyer aggressor) and at the bid (seller), so the sides are known by
 * construction (the session's first print is the opening auction print: in no side) and every expectation below is computed
 * from the generated prints, not from the code under test.
 * Tuesday 2024-03-05 (EST, CT = UTC-6): session start Mon 17:00 CT = 23:00Z, 08:30 CT = 14:30Z, 15:00 CT = 21:00Z.
 */
const MIN = 60_000;
const START = Z("2024-03-04T23:00:00Z");
const OPEN = Z("2024-03-05T14:30:00Z");
const CLOSE = Z("2024-03-05T21:00:00Z");
const END = Z("2024-03-05T21:30:00Z"); // the data ends here; the clock is placed by each test

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mode = "mixed" | "buys" | "sells";
interface Print {
  t: number;
  price: number;
  size: number;
  side: "buy" | "sell";
  /** The session's first print: the opening auction print, in no side (orderflow.ts#openingAuction). */
  auction?: boolean;
}

/** The generated session: the L1 rows by ET day and every print with its known side. */
function generate(seed: number, mode: Mode) {
  const r = rng(seed);
  const prints: Print[] = [];
  const l1: L1Row[] = [];
  let ask = 18000;
  for (let t = START; t < END; t += MIN) {
    ask = Math.max(17900, Math.min(18100, ask + (Math.floor(r() * 5) - 2) * 0.25));
    const bid = ask - 0.25;
    l1.push([t, 0, bid, 5], [t + 1, 1, ask, 4]);
    for (let i = 0; i < 2 + Math.floor(r() * 4); i++) {
      const side: "buy" | "sell" = mode === "buys" ? "buy" : mode === "sells" ? "sell" : r() < 0.5 ? "buy" : "sell";
      const size = 1 + Math.floor(r() * 9);
      const price = side === "buy" ? ask : bid;
      l1.push([t + 1000 * (i + 1), 2, price, size]);
      prints.push({ t: t + 1000 * (i + 1), price, size, side, ...(prints.length === 0 ? { auction: true } : {}) });
    }
  }
  const midnight = Z("2024-03-05T05:00:00Z"); // 00:00 ET Tuesday
  return { prints, days: { "2024-03-04": { l1: l1.filter((x) => x[0] < midnight) }, "2024-03-05": { l1: l1.filter((x) => x[0] >= midnight) } } };
}

async function world(seed: number, mode: Mode, now: string, only?: string) {
  const g = generate(seed, mode);
  if (only) for (const d of Object.keys(g.days)) if (d !== only) delete (g.days as Record<string, unknown>)[d];
  const dir = tmp("btm-flow-");
  const source = join(dir, "orderbook");
  const dataDir = join(dir, "data");
  writeSource(source, g.days);
  await buildStore({ source, dataDir, from: "202403", to: "202403", log: () => {} });
  writeData(dataDir, { NQ: flat(Z("2024-03-04T12:00:00Z"), 60, 18000) });
  const s = await setup({ dir, now: Z(now), env: { BACKTESTER_DATA_DIR: dataDir } });
  const bars = async (unitNumber: number, extra: Record<string, unknown> = {}) => {
    const res = await s.call("get_bars", { contractId: "BT.MNQ.H24", unit: "minute", unitNumber, limit: 600, includeOrderFlow: true, ...extra });
    expect(res.isError, res.text).toBe(false);
    return res.data as { bars: Array<{ t: string; flow: any }>; orderFlow: any };
  };
  return { ...s, g, bars };
}

/** Independent sums over the generated prints, from `from` to `to` (exclusive end). */
const delta = (prints: Print[], from: number, to: number) => prints.filter((p) => p.t >= from && p.t < to && !p.auction).reduce((v, p) => v + (p.side === "buy" ? p.size : -p.size), 0);

describe("cvd and rthCvd through the store and the replay clock", () => {
  it("cvd(bar) - cvd(previous bar) === delta(bar); cvd and rthCvd are the independent sums; rthCvd is null outside 08:30-15:00 CT", async () => {
    const w = await world(7, "mixed", "2024-03-05T21:30:00Z");
    const { bars, orderFlow } = await w.bars(3);
    expect(bars.length).toBeGreaterThan(400);
    expect(orderFlow.sessionNote).toBeUndefined();
    let prev: (typeof bars)[number] | null = null;
    let rthBars = 0;
    for (const b of bars) {
      const t = Date.parse(b.t);
      const end = t + 3 * MIN;
      expect(b.flow.complete, b.t).toBe(true);
      expect(b.flow.delta, b.t).toBe(delta(w.g.prints, t, end));
      expect(b.flow.cvd, b.t).toBe(delta(w.g.prints, START, end));
      if (prev) expect(b.flow.cvd - prev.flow.cvd, b.t).toBe(b.flow.delta);
      if (end <= OPEN || end > CLOSE) expect(b.flow.rthCvd, b.t).toBeNull();
      else {
        rthBars++;
        expect(b.flow.rthCvd, b.t).toBe(delta(w.g.prints, OPEN, end));
      }
      prev = b;
    }
    expect(rthBars).toBe((CLOSE - OPEN) / (3 * MIN));
    // The first bar of the session starts the sum: cvd === delta.
    expect(bars[0].flow.cvd).toBe(bars[0].flow.delta);
  }, 60_000);

  it("poc is the price with the most volume, and the stacked fields are the longest run by the footprint rule (independent computation)", async () => {
    const w = await world(11, "mixed", "2024-03-05T21:30:00Z");
    const { bars } = await w.bars(3);
    let withStack = 0;
    for (const b of bars.slice(-120)) {
      const t = Date.parse(b.t);
      const inBar = w.g.prints.filter((p) => p.t >= t && p.t < t + 3 * MIN && !p.auction);
      const bid = new Map<number, number>();
      const ask = new Map<number, number>();
      for (const p of inBar) (p.side === "buy" ? ask : bid).set(p.price, ((p.side === "buy" ? ask : bid).get(p.price) ?? 0) + p.size);
      const prices = [...new Set([...bid.keys(), ...ask.keys()])].sort((x, y) => x - y);
      const vol = (p: number) => (bid.get(p) ?? 0) + (ask.get(p) ?? 0);
      const max = Math.max(...prices.map(vol));
      const top = prices.filter((p) => vol(p) === max);
      expect(top, b.t).toContain(b.flow.poc);
      // Footprint rule at ratio 3: buy imbalance at P when ask(P) >= 3 x bid(P - 0.25) (> 0); sell when bid(P) >= 3 x ask(P + 0.25).
      const buys = prices.filter((p) => (bid.get(p - 0.25) ?? 0) > 0 && (ask.get(p) ?? 0) >= 3 * (bid.get(p - 0.25) ?? 0));
      const sells = prices.filter((p) => (ask.get(p + 0.25) ?? 0) > 0 && (bid.get(p) ?? 0) >= 3 * (ask.get(p + 0.25) ?? 0));
      const longest = (ps: number[]) => {
        let best: { n: number; lo: number | null; hi: number | null } = { n: 0, lo: null, hi: null };
        for (let i = 0; i < ps.length; ) {
          let j = i;
          while (j + 1 < ps.length && Math.abs(ps[j + 1] - ps[j] - 0.25) < 1e-9) j++;
          if (j - i + 1 >= best.n) best = { n: j - i + 1, lo: ps[i], hi: ps[j] };
          i = j + 1;
        }
        return best;
      };
      const eb = longest(buys);
      const es = longest(sells);
      expect([b.flow.stackedBuy, b.flow.stackedBuyLow, b.flow.stackedBuyHigh], b.t).toEqual([eb.n, eb.lo, eb.hi]);
      expect([b.flow.stackedSell, b.flow.stackedSellLow, b.flow.stackedSellHigh], b.t).toEqual([es.n, es.lo, es.hi]);
      if (eb.n || es.n) withStack++;
    }
    expect(withStack).toBeGreaterThan(0);
  }, 60_000);

  it("no look-ahead: moving the clock later changes no earlier bar's reads", async () => {
    const early = await world(13, "mixed", "2024-03-05T17:00:00Z");
    const a = await early.bars(3);
    expect(Date.parse(a.bars.at(-1)!.t) + 3 * MIN).toBeLessThanOrEqual(Z("2024-03-05T17:00:00Z"));
    early.setNow(Z("2024-03-05T21:30:00Z"));
    const b = await early.bars(3);
    expect(b.bars.length).toBeGreaterThan(a.bars.length);
    const later = new Map(b.bars.map((x) => [x.t, x.flow]));
    for (const x of a.bars) expect(later.get(x.t), x.t).toEqual(x.flow);
    // And a fresh server at the earlier clock on the same store sees the same values (state does not leak between clocks).
    const again = await world(13, "mixed", "2024-03-05T17:00:00Z");
    expect((await again.bars(3)).bars).toEqual(a.bars);
  }, 60_000);

  it("a bar still forming has no reads, and cvd of the closed bar before it excludes it", async () => {
    const w = await world(17, "mixed", "2024-03-05T16:01:30Z");
    const { bars } = await w.bars(3, { includePartialBar: true });
    const last = bars.at(-1)!;
    expect(last.t).toBe("2024-03-05T16:00:00.000Z");
    expect(last.flow).toMatchObject({ complete: false, cvd: null, rthCvd: null, poc: null, stackedBuy: null, stackedSell: null });
    expect(bars.at(-2)!.flow.cvd).toBe(delta(w.g.prints, START, Z("2024-03-05T16:00:00Z")));
  }, 60_000);

  it("sign: buy aggressors only (cvd, rthCvd > 0 and rising), sell aggressors only (< 0 and falling)", async () => {
    for (const [mode, sgn] of [["buys", 1], ["sells", -1]] as const) {
      const w = await world(3, mode, "2024-03-05T21:30:00Z");
      const { bars } = await w.bars(3);
      let prevC = 0;
      let prevR: number | null = null;
      for (const b of bars) {
        expect(sgn * (b.flow.cvd - prevC), b.t).toBeGreaterThan(0);
        prevC = b.flow.cvd;
        if (b.flow.rthCvd !== null) {
          expect(sgn * b.flow.rthCvd, b.t).toBeGreaterThan(0);
          if (prevR !== null) expect(sgn * (b.flow.rthCvd - prevR), b.t).toBeGreaterThan(0);
          prevR = b.flow.rthCvd;
        }
      }
      expect(prevR).not.toBeNull();
    }
  }, 120_000);

  it("a missing minute (no L1 data) nulls cvd for the rest of the session and rthCvd from it on, only", async () => {
    // Remove every L1 row of 12:00Z-12:01Z Tuesday (07:00 CT): that minute has no data.
    const g = generate(19, "mixed");
    const hole = Z("2024-03-05T12:00:00Z");
    const days = { "2024-03-04": g.days["2024-03-04"], "2024-03-05": { l1: g.days["2024-03-05"].l1.filter((x) => x[0] < hole || x[0] >= hole + MIN) } };
    const dir = tmp("btm-flow-");
    writeSource(join(dir, "orderbook"), days);
    await buildStore({ source: join(dir, "orderbook"), dataDir: join(dir, "data"), from: "202403", to: "202403", log: () => {} });
    writeData(join(dir, "data"), { NQ: flat(Z("2024-03-04T12:00:00Z"), 60, 18000) });
    const s = await setup({ dir, now: Z("2024-03-05T21:30:00Z"), env: { BACKTESTER_DATA_DIR: join(dir, "data") } });
    const { data } = await s.call("get_bars", { contractId: "BT.MNQ.H24", unit: "minute", unitNumber: 3, limit: 600, includeOrderFlow: true });
    for (const b of data.bars as Array<{ t: string; flow: any }>) {
      const t = Date.parse(b.t);
      const covers = t <= hole && hole < t + 3 * MIN;
      if (covers) expect(b.flow, b.t).toMatchObject({ complete: false, cvd: null, rthCvd: null });
      else if (t < hole) expect(b.flow.cvd, b.t).not.toBeNull();
      else {
        expect(b.flow.complete, b.t).toBe(true);
        expect(b.flow.cvd, b.t).toBeNull(); // the session sum is unknown after the hole
        // The hole is before 08:30 CT: rthCvd is unaffected, given exactly inside the regular session.
        if (t + 3 * MIN > OPEN && t + 3 * MIN <= CLOSE) expect(b.flow.rthCvd, b.t).not.toBeNull();
        else expect(b.flow.rthCvd, b.t).toBeNull();
      }
    }
  }, 60_000);
});

describe("the session read-back of get_bars is what gives small calls their cvd and rthCvd (client.ts#barsWithFlow)", () => {
  it.each([20, 60])("%i 3-minute bars late in the session: cvd and rthCvd are the sums from the session start and from 08:30 CT", async (limit) => {
    // 20:00Z = 14:00 CT: the bars requested start at most 3 h after 08:30 CT, long after the session start.
    const w = await world(23, "mixed", "2024-03-05T20:00:00Z");
    const { bars, orderFlow } = await w.bars(3, { limit });
    expect(bars).toHaveLength(limit);
    expect(Date.parse(bars[0].t)).toBeGreaterThan(OPEN); // nothing of the bars' own range reaches 08:30 CT or the session start
    expect(orderFlow.sessionNote).toBeUndefined();
    for (const b of bars) {
      const end = Date.parse(b.t) + 3 * MIN;
      expect(b.flow.complete, b.t).toBe(true);
      expect(b.flow.cvd, b.t).toBe(delta(w.g.prints, START, end));
      expect(b.flow.rthCvd, b.t).toBe(delta(w.g.prints, OPEN, end));
    }
    // The same bars from a large call (which reads the whole session anyway) are identical.
    const big = await w.bars(3, { limit: 600 });
    expect(bars.map((b) => b.flow)).toEqual(big.bars.slice(-limit).map((b) => b.flow));
  }, 60_000);

  it("the reach is the replay clock's: the same bars a week later are out of reach (null, with the note), and the read-back is not attempted", async () => {
    const w = await world(23, "mixed", "2024-03-05T20:00:00Z");
    const near = await w.bars(3, { limit: 20 });
    expect(near.bars.at(-1)!.flow.cvd).not.toBeNull();
    const endTime = "2024-03-05T19:59:00Z";
    w.setNow(Z("2024-03-12T20:00:00Z")); // a week on: M24 is the front, the H24 bars are history
    const far = await w.bars(3, { limit: 20, endTime });
    expect(far.bars.map((b) => b.t)).toEqual(near.bars.map((b) => b.t));
    for (const b of far.bars) expect(b.flow, b.t).toMatchObject({ complete: true, cvd: null, rthCvd: null });
    expect(far.orderFlow.sessionNote).toMatch(/last 4 calendar days' sessions/);
    // poc and the other per-bar reads do not depend on the reach.
    expect(far.bars.map((b) => b.flow.poc)).toEqual(near.bars.map((b) => b.flow.poc));
  }, 60_000);

  it("the note lists the days without flow in the bars' own range only, not the earlier days only the session sums read", async () => {
    // Only Tuesday has order-book data: Monday (the session's first hours) has no flow in the store.
    const w = await world(29, "mixed", "2024-03-05T20:00:00Z", "2024-03-05");
    const late = await w.bars(3, { limit: 20 });
    expect(late.orderFlow.note).not.toMatch(/without order flow in the store/);
    expect(late.bars.every((b) => b.flow.complete && b.flow.cvd === null && b.flow.rthCvd !== null)).toBe(true);
  }, 60_000);

  it("a day of the bars' own range without flow is listed (a gap day served from the price CSV)", async () => {
    const b = await builtStore();
    writeData(b.dataDir, { NQ: [...flat(Z("2024-03-12T14:00:00Z"), 60, 20280), ...flat(Z("2024-03-13T14:00:00Z"), 30, 20300)] });
    const env = { BACKTESTER_START: "2024-03-12T00:00:00Z", BACKTESTER_END: "2024-03-16T00:00:00Z" };
    const { call } = await setup({ dir: b.dir, now: Z("2024-03-13T14:10:02Z"), env });
    const got = (await call("get_bars", { contractId: "BT.MNQ.M24", unit: "minute", unitNumber: 1, limit: 20, includeOrderFlow: true, startTime: "2024-03-12T00:00:00Z", endTime: "2024-03-13T14:10:02Z" })).data;
    expect(got.bars.some((x: any) => x.t.startsWith("2024-03-13"))).toBe(true);
    expect(got.orderFlow.note).toMatch(/Trading days in the range without order flow in the store: 2024-03-13\.$/);
    // Bars of the day before only: that day has flow, so nothing is listed (03-13 is after the range).
    const before = (await call("get_bars", { contractId: "BT.MNQ.M24", unit: "minute", unitNumber: 1, limit: 20, includeOrderFlow: true, startTime: "2024-03-12T00:00:00Z", endTime: "2024-03-12T14:40:00Z" })).data;
    expect(before.orderFlow.note).not.toMatch(/without order flow/);
  }, 60_000);
});

describe("volumeVsRecent through the store and the replay clock (client.ts#barsWithFlow reads the 10 spans before the first bar)", () => {
  /** Independent: every print's size in [from, to) (the opening auction print included: it is in volume). */
  const volume = (prints: Print[], from: number, to: number) => prints.filter((p) => p.t >= from && p.t < to).reduce((v, p) => v + p.size, 0);
  const expected = (prints: Print[], t: number, span: number) => {
    if (t - 10 * span < START) return null;
    const sum = volume(prints, t - 10 * span, t);
    return sum > 0 ? Math.floor((100 * 10 * volume(prints, t, t + span)) / sum) / 100 : null;
  };

  it("is the bar's volume over the mean of the 10 spans before it, null for the session's first 10 bars, for every bar of a large call", async () => {
    const w = await world(31, "mixed", "2024-03-05T21:30:00Z");
    const { bars } = await w.bars(3);
    let given = 0;
    for (const b of bars) {
      const t = Date.parse(b.t);
      expect(b.flow.volume, b.t).toBe(volume(w.g.prints, t, t + 3 * MIN));
      expect(b.flow.volumeVsRecent, b.t).toBe(expected(w.g.prints, t, 3 * MIN));
      if (b.flow.volumeVsRecent !== null) given++;
    }
    expect(given).toBe(bars.length - 10);
  }, 60_000);

  it("a call of one bar has its value too (its 10 spans are read though no bar of the call is among them), and so does a bar past the session reads' reach", async () => {
    const w = await world(31, "mixed", "2024-03-05T20:00:00Z");
    const one = await w.bars(5, { limit: 1, endTime: "2024-03-05T19:00:00Z" });
    const t = Date.parse(one.bars[0].t);
    expect(one.bars[0].flow.volumeVsRecent).toBe(expected(w.g.prints, t, 5 * MIN));
    expect(one.bars[0].flow.volumeVsRecent).not.toBeNull();
    w.setNow(Z("2024-03-12T20:00:00Z"));
    const far = await w.bars(5, { limit: 1, endTime: "2024-03-05T19:00:00Z" });
    expect(far.bars[0].flow).toMatchObject({ cvd: null, volumeVsRecent: one.bars[0].flow.volumeVsRecent });
  }, 60_000);
});
