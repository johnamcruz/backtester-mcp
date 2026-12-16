import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStore } from "../src/storebuild.js";
import { etDate, type EtDate } from "../src/calendar.js";
import { LEVEL_ROW_CAP, LEVEL_WARMUP_MS, VisibleBook, storeLevelFlow, type LevelSource } from "../src/levelstore.js";
import type { MinuteRecord } from "../src/orderflow.js";
import { flat, setup, tmp, writeData } from "./helpers.js";
import { writeSource, type L1Row, type L2Row } from "./orderbook.js";

const us = (ms: number) => ms * 1000;
const Q = (bid: number | null, bidSize: number | null, ask: number | null, askSize: number | null) => ({ bid, bidSize, ask, askSize });

describe("VisibleBook: the L1 touch plus the L2 levels behind it, changes per exchange timestamp", () => {
  it("adds, updates and the touch; a level unknown before its first change gives none; one µs is one update", () => {
    const b = new VisibleBook(0.25);
    b.quote(us(1), Q(100, 10, null, null)); // the first touch: its size before is unknown
    b.quote(us(2), Q(100, 10, 100.25, 8));
    expect([b.validFrom, b.valid]).toEqual([2, true]);
    b.level(us(3), "bid", 99.75, 12, 0); // an add: from 0
    b.level(us(4), "bid", 99.5, 15, 1); // an update at a price never seen: unknown
    b.quote(us(5), Q(100, 6, 100.25, 8));
    // The bid drops to 99.75 and L2 removes 99.75 (now the touch) in the same µs: the touch keeps its L1 size, 100 goes.
    b.quote(us(6), Q(99.75, 12, 100.25, 8));
    b.level(us(6), "bid", 99.75, 0, 2);
    // A bid above the touch is a new level (from 0).
    b.quote(us(7), Q(100, 3, 100.25, 8));
    b.flush();
    expect(b.changes).toEqual([
      { t: 3, side: "bid", price: 99.75, size: 12, prevSize: 0 },
      { t: 5, side: "bid", price: 100, size: 6, prevSize: 10 },
      { t: 6, side: "bid", price: 100, size: 0, prevSize: 6 },
      { t: 7, side: "bid", price: 100, size: 3, prevSize: 0 },
    ]);
    expect(b.unknown).toEqual([
      { t: 1, side: "bid", k: 400 },
      { t: 2, side: "ask", k: 401 },
      { t: 4, side: "bid", k: 398 },
    ]);
    expect([b.sizeAt("bid", 99.75), b.sizeAt("bid", 99.5), b.sizeAt("ask", 100.5), b.topSizes(10)]).toEqual([12, 15, 0, [3, 12, 15, 8]]);
    expect(() => b.quote(us(6), Q(100, 1, 100.25, 1))).toThrow(/out of time order/);
  });
});

// ── storeLevelFlow over a small source ───────────────────────────────────

const T = Date.parse("2024-03-05T15:00:00Z");
const DATE = etDate(T);
const SESSIONS: Array<[number, number]> = [[Date.parse("2024-03-04T23:00:00Z"), Date.parse("2024-03-05T22:00:00Z")]];
type Print = [number, number, number, number]; // ms, price, size, side (1 buy, -1 sell, 0 none)

function source(o: { l2?: boolean; contract?: string; prints?: Print[]; noTape?: number; l1?: number[][]; l2rows?: number[][]; holes?: number[]; quiet?: [number, number] } = {}): LevelSource {
  // L1 trade rows every 5 s from 12 minutes before T to T + 30 s (none inside `quiet`): the data is never silent for
  // 10 s unless a test says so. They don't touch the book (only bid and ask rows do).
  const filler: number[][] = [];
  for (let t = T - 12 * 60_000 + 2_500; t <= T + 30_000; t += 5_000) if (!(o.quiet && t > o.quiet[0] && t < o.quiet[1])) filler.push([t, 2, 100, 1]);
  const l1 = [
    ...(o.l1 ?? [
      [T - 300_000, 0, 100, 10],
      [T - 299_999, 1, 100.25, 8],
      [T + 5_000, 0, 100, 4],
      [T + 6_000, 0, 99.75, 20],
    ]),
    ...filler,
  ].sort((x, y) => x[0] - y[0]);
  const l2 = o.l2rows ?? [
    [T - 299_000, 0, 99.75, 12, 1, 0],
    [T + 1_000, 0, 99.75, 17, 1, 1],
    [T + 2_000, 0, 99.75, 9, 1, 1],
    [T + 3_000, 0, 99.75, 15, 1, 1],
    [T + 6_000, 0, 99.75, 0, 1, 2],
    [T + 31_000, 0, 99.75, 1, 1, 1], // after asOf: never read
  ];
  const prints: Print[] = o.prints ?? [
    [T - 1_000, 100.25, 1, 1],
    [T + 2_000, 99.75, 8, -1],
    [T + 5_500, 100, 6, -1],
    [T + 10_000, 100, 2, 1],
    [T + 40_000, 99.75, 100, 1], // after asOf: never read
  ];
  const cols = (rows: number[][], names: string[]) => Object.fromEntries(names.map((n, i) => [n, Float64Array.from(rows.map((r) => (i === 0 ? us(r[0]) : r[i])))]));
  return {
    // Every minute of the session has L1 rows, but the listed holes.
    dayInfo: (_root: string, date: EtDate) => {
      if (date !== DATE) return null;
      const l1Minutes = new Set<number>();
      for (let m = SESSIONS[0][0]; m < SESSIONS[0][1]; m += 60_000) if (!(o.holes ?? []).includes(m)) l1Minutes.add(m);
      return { sessions: SESSIONS, l2: o.l2 ?? true, contract: o.contract ?? "H24", l1Minutes };
    },
    // Only the rows of the minutes asked (a store's minute index), so reading past asOf would be visible.
    bookRows: async (_root: string, _date: EtDate, from: number, to: number) => {
      const inMin = (r: number[]) => r[0] >= Math.floor(from / 60_000) * 60_000 && r[0] < Math.floor(to / 60_000) * 60_000 + 60_000;
      return { l1: cols(l1.filter(inMin), ["ts", "type", "price", "vol"]), l2: (o.l2 ?? true) ? cols(l2.filter(inMin), ["ts", "side", "price", "vol", "depth", "act"]) : null };
    },
    bookRowCount: (_root: string, _date: EtDate, from: number, to: number) => {
      const inMin = (r: number[]) => r[0] >= Math.floor(from / 60_000) * 60_000 && r[0] < Math.floor(to / 60_000) * 60_000 + 60_000;
      return l1.filter(inMin).length + ((o.l2 ?? true) ? l2.filter(inMin).length : 0);
    },
    printsIn: (_root: string, _code: string, minute: number) => {
      if (minute === o.noTape) return null;
      const p = prints.filter((x) => Math.floor(x[0] / 60_000) * 60_000 === minute);
      return { t: Float64Array.from(p.map((x) => x[0])), price: Float64Array.from(p.map((x) => x[1])), size: Uint32Array.from(p.map((x) => x[2])), side: Int8Array.from(p.map((x) => x[3])) };
    },
    flowRecords: () => ({
      byMinute: new Map(Array.from({ length: 5 }, (_, k) => {
        const t = Math.floor(T / 60_000) * 60_000 - (k + 1) * 60_000;
        return [t, { t, bv: 6, sv: 4, volume: 10, trades: 2, complete: true } as MinuteRecord];
      })),
    }),
  };
}
const args = { root: "NQ", code: "H24", prices: [99.75], since: T, asOf: T + 30_000, tick: 0.25, bandTicks: 2, sessionFrom: SESSIONS[0][0] };

describe("storeLevelFlow: the values from the tape and the visible book", () => {
  it("the hand-computed values at 99.75; nothing after asOf is read", async () => {
    const r = await storeLevelFlow(source(), args);
    expect([r.complete, r.reasons]).toEqual([true, []]);
    expect(r.normal).toEqual({ basis: "session", from: new Date(Math.floor(T / 60_000) * 60_000 - 5 * 60_000).toISOString(), minutes: 5, volumePerMin: 10, absDeltaPerMin: 2, meanPrint: 5, restingPerLevel: 14 });
    expect(r.levels[0]).toMatchObject({
      approach: "above",
      atBuy: 0,
      atSell: 8,
      nearBuy: 2,
      nearSell: 14,
      highTicks: 1,
      lowTicks: 0,
      progressTicks: 0,
      restingBid: 20,
      restingAsk: 0,
      // +5 (17), +6 (9 -> 15), +5 (the touch takes 20); -8 (17 -> 9), fully traded (8 sold there): nothing pulled.
      bidAdded: 16,
      bidPulled: 0,
      // 6 back after the 8 left, then 2 more: 8, at most the 8 sold there.
      bidRefilled: 8,
      largestPrint: 8,
      largestPrintSide: "sell",
      delta30s: -12,
      delta60s: -11,
    });
  });

  it("incomplete, never a guess: no L2, another contract month, a minute without tape, a sideless print, a window before the session, an asked level unknown when it changed", async () => {
    const why = async (o: Parameters<typeof source>[0], a = args) => (await storeLevelFlow(source(o), a)).reasons.join("; ");
    expect(await why({ l2: false })).toMatch(/no depth \(L2\) data for 2024-03-05/);
    expect(await why({ contract: "M24" })).toMatch(/another contract month \(M24\)/);
    expect(await why({ noTape: Math.floor(T / 60_000) * 60_000 })).toMatch(/no trade tape/);
    expect(await why({ prints: [[T + 2_000, 99.75, 8, 0]] })).toMatch(/no known aggressor side/);
    // Side code 2 on the tape: an opening auction print (no side, not a gap): complete, in no side's values, still the largest print.
    const auction = await storeLevelFlow(source({ prints: [[T + 2_000, 99.75, 8, 2], [T + 3_000, 99.75, 1, -1]] }), args);
    expect([auction.complete, auction.levels[0].atSell, auction.levels[0].atBuy, auction.levels[0].largestPrint, auction.levels[0].largestPrintSide, auction.levels[0].delta60s]).toEqual([true, 1, 0, 8, null, -1]);
    // A minute of the window with no L1 row: a gap in the data.
    // The row cap refuses before anything is decoded.
    let decoded = 0;
    const s0 = source();
    const capped = await storeLevelFlow({ ...s0, bookRows: async (...x) => (decoded++, s0.bookRows(...x)) }, { ...args, rowCap: 3 });
    expect([capped.reasons.join("; ").includes("more than 3 book rows"), decoded]).toEqual([true, 0]);
    // Silent data below a minute: 17 s with no L1 row inside the window; or none in the 10 s before asOf.
    expect(await why({ quiet: [T + 8_000, T + 26_000] })).toMatch(/no L1 row for over 10 s/);
    expect(await why({ quiet: [T + 8_000, T + 16_000] })).not.toMatch(/no L1 row/);
    expect(await why({ quiet: [T + 15_000, T + 31_000] })).toMatch(/no L1 row for over 10 s/);
    expect(LEVEL_ROW_CAP).toBe(12_000_000);
    expect(await why({ holes: [Math.floor(T / 60_000) * 60_000 - 60_000] })).toMatch(/a gap in the data/);
    expect(await why({}, { ...args, since: SESSIONS[0][0] - 60_000, asOf: SESSIONS[0][0] + 60_000 })).toMatch(/not inside one trading session/);
    expect(await why({ l2rows: [[T + 1_000, 0, 99.5, 7, 2, 1]] }, { ...args, prices: [99.5] })).toMatch(/changed before its size was known/);
    // The book valid only after since.
    expect(await why({ l1: [[T + 1_000, 0, 100, 1], [T + 1_001, 1, 100.25, 1]] })).toMatch(/not valid/);
  });

  it("the warmup bounds what is read, one read per day, never past asOf; a hole in the warmup restarts the book after it", async () => {
    const asked: Array<[number, number]> = [];
    const s = source();
    const r = await storeLevelFlow({ ...s, bookRows: async (root, date, from, to) => (asked.push([from, to]), s.bookRows(root, date, from, to)) }, args);
    expect(asked).toEqual([[T - 30_000 - LEVEL_WARMUP_MS, T + 30_000]]);
    expect(r.complete).toBe(true);
    // A hole 3 minutes before since: the book starts after it, so the touch set 5 minutes before is never seen: not valid.
    const hole = Math.floor(T / 60_000) * 60_000 - 3 * 60_000;
    const h = await storeLevelFlow(source({ holes: [hole] }), args);
    expect(h.reasons.join("; ")).toMatch(/not valid/);
    expect(h.reasons.join("; ")).not.toMatch(/gap in the data/);
  });

  it("the approach never crosses a data hole, over its whole look-back (beyond the book's warmup)", async () => {
    const prints: Print[] = [[T - 20 * 60_000, 100.25, 1, 1], [T + 2_000, 99.75, 8, -1]];
    const clean = await storeLevelFlow(source({ prints }), args);
    expect(clean.levels[0].approach).toBe("above");
    const holed = await storeLevelFlow(source({ prints, holes: [Math.floor(T / 60_000) * 60_000 - 15 * 60_000] }), args);
    expect([holed.levels[0].approach, holed.complete]).toEqual([null, true]);
    // A hole before the print does not stop it.
    const older = await storeLevelFlow(source({ prints, holes: [Math.floor(T / 60_000) * 60_000 - 25 * 60_000] }), args);
    expect(older.levels[0].approach).toBe("above");
  });

  it("right now: a print and a book row exactly at asOf count; a print 1 ms and a book row 1 µs after it do not", async () => {
    const prints: Print[] = [
      [T + 2_000, 99.75, 8, -1],
      [T + 30_000, 99.75, 3, 1], // at asOf (mid-minute): counted
      [T + 30_001, 99.75, 50, 1], // 1 ms after: never
    ];
    const l1 = [[T - 300_000, 0, 100, 10], [T - 299_999, 1, 100.25, 8], [T + 5_000, 0, 100, 4], [T + 6_000, 0, 99.75, 20], [T + 30_000, 0, 99.75, 33]];
    const s0 = source({ prints, l1 });
    // A bid row 1 µs after asOf (µs exact, past what ms rows can say): never read.
    const late: LevelSource = {
      ...s0,
      bookRows: async (...x) => {
        const r = await s0.bookRows(...x);
        const c = r.l1!;
        const add = (k: string, v: number) => Float64Array.from([...c[k], v]);
        return { ...r, l1: { ts: add("ts", us(T + 30_000) + 1), type: add("type", 0), price: add("price", 99.75), vol: add("vol", 77) } };
      },
    };
    const r = await storeLevelFlow(late, args);
    expect([r.complete, r.reasons]).toEqual([true, []]);
    expect([r.levels[0].atBuy, r.levels[0].atSell, r.levels[0].restingBid, r.levels[0].largestPrint]).toEqual([3, 8, 33, 8]);
    // The same rows asked 1 ms later: the print and the row after asOf now count (so the test sees a read past it).
    const later = await storeLevelFlow(late, { ...args, asOf: T + 30_001 });
    expect([later.levels[0].atBuy, later.levels[0].restingBid]).toEqual([53, 77]);
    // And 1 ms earlier: the print and the row at T + 30 s do not.
    const earlier = await storeLevelFlow(late, { ...args, asOf: T + 29_999 });
    expect([earlier.levels[0].atBuy, earlier.levels[0].restingBid]).toEqual([0, 20]);
  });

  it("no look-ahead: rows and prints after asOf would change every value, and none is read", async () => {
    const after: number[][] = [[T + 30_001, 0, 99.75, 999, 1, 1], [T + 40_000, 0, 99.75, 0, 1, 2]];
    const l2rows = [[T - 299_000, 0, 99.75, 12, 1, 0], [T + 1_000, 0, 99.75, 17, 1, 1], [T + 2_000, 0, 99.75, 9, 1, 1], [T + 3_000, 0, 99.75, 15, 1, 1], [T + 6_000, 0, 99.75, 0, 1, 2]];
    const a = await storeLevelFlow(source({ l2rows }), args);
    const b = await storeLevelFlow(source({ l2rows: [...l2rows, ...after], l1: [[T - 300_000, 0, 100, 10], [T - 299_999, 1, 100.25, 8], [T + 5_000, 0, 100, 4], [T + 6_000, 0, 99.75, 20], [T + 30_500, 0, 99.75, 77], [T + 31_000, 1, 99.5, 3]] }), args);
    expect(b).toEqual(a);
    // The same rows asked to a later asOf do change the answer (so the test can see a read past asOf).
    const c = await storeLevelFlow(source({ l2rows: [...l2rows, ...after], l1: [[T - 300_000, 0, 100, 10], [T - 299_999, 1, 100.25, 8], [T + 5_000, 0, 100, 4], [T + 6_000, 0, 99.75, 20], [T + 30_500, 0, 99.75, 77]] }), { ...args, asOf: T + 45_000 });
    expect(c.levels[0].restingBid).not.toBe(a.levels[0].restingBid);
  });
});

// ── through the server, on a built synthetic store ───────────────────────

describe("get_level_flow through the server and the replay clock", () => {
  const START = Date.parse("2024-03-05T14:00:00Z");
  async function world(now: number) {
    const l1: L1Row[] = [];
    const l2: L2Row[] = [];
    const prints: Array<{ t: number; price: number; size: number; side: "buy" | "sell" }> = [];
    for (let k = 0; k < 60; k++) {
      const t = START + k * 60_000;
      const bid = 18000 - (k % 3) * 0.25;
      l1.push([t, 0, bid, 5 + (k % 4)], [t + 1, 1, bid + 0.25, 6]);
      // The quote repeated every 5 s (no change to the book): the data is never silent for 10 s.
      for (let r = 5_000; r < 60_000; r += 5_000) if (r > 3_000) l1.push([t + r, 0, bid, 5 + (k % 4)]);
      l2.push([t + 2, 0, bid - 0.25, 9, 1, 0], [t + 3, 1, bid + 0.5, 7, 1, 0]);
      for (let i = 0; i < 3; i++) {
        const buy = (k + i) % 2 === 0;
        const price = buy ? bid + 0.25 : bid;
        const size = 1 + ((k * 3 + i) % 5);
        l1.push([t + 1000 * (i + 1), 2, price, size]);
        prints.push({ t: t + 1000 * (i + 1), price, size, side: buy ? "buy" : "sell" });
      }
    }
    const dir = tmp("btm-level-");
    const src = join(dir, "orderbook");
    const dataDir = join(dir, "data");
    l1.sort((x, y) => x[0] - y[0]);
    writeSource(src, { "2024-03-05": { l1, l2 } });
    await buildStore({ source: src, dataDir, from: "202403", to: "202403", log: () => {} });
    writeData(dataDir, { NQ: flat(Date.parse("2024-03-05T12:00:00Z"), 240, 18000) });
    const s = await setup({ dir, now, env: { BACKTESTER_DATA_DIR: dataDir } });
    return { ...s, prints };
  }

  it("values equal an independent sum over the generated prints; asOf is the clock; until later than it is clamped; nothing after it is read", async () => {
    const now = START + 40 * 60_000 + 30_000;
    const w = await world(now);
    const since = START + 35 * 60_000;
    const res = await w.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [18000], since: new Date(since).toISOString(), until: new Date(now + 3_600_000).toISOString() });
    expect(res.isError, res.text).toBe(false);
    const d = res.data as any;
    expect([d.sourceContractId, d.asOf, d.tickSize, d.bandTicks]).toEqual(["BT.NQ.H24", new Date(now - 2_000).toISOString(), 0.25, 2]);
    expect(d.complete, d.note).toBe(true);
    const inWin = w.prints.filter((p) => p.t >= since && p.t <= now - 2_000);
    const sum = (f: (p: (typeof inWin)[number]) => boolean) => inWin.filter(f).reduce((s, p) => s + p.size, 0);
    const near = (p: { price: number }) => Math.abs(p.price - 18000) <= 0.5;
    expect([d.levels[0].atBuy, d.levels[0].atSell, d.levels[0].nearBuy, d.levels[0].nearSell]).toEqual([
      sum((p) => p.price === 18000 && p.side === "buy"),
      sum((p) => p.price === 18000 && p.side === "sell"),
      sum((p) => near(p) && p.side === "buy"),
      sum((p) => near(p) && p.side === "sell"),
    ]);
    expect(d.levels[0].atBuy + d.levels[0].atSell).toBeGreaterThan(0);
    // The same window asked later (until = the earlier clock): the same values.
    const later = await world(now + 15 * 60_000);
    const again = (await later.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [18000], since: new Date(since).toISOString(), until: new Date(now - 2_000).toISOString() })).data as any;
    expect(again.levels).toEqual(d.levels);
    expect(again.normal).toEqual(d.normal);
  }, 60_000);

  it("right now at the clock: the print at clock - settle counts, and with the clock 1 ms earlier it does not", async () => {
    // Prints at each minute's +1, +2, +3 s; the clock 2 s after minute 40's third print: asOf is that print's time.
    const at = START + 40 * 60_000 + 3_000;
    const since = START + 39 * 60_000;
    const read = async (now: number) => {
      const w = await world(now);
      const res = await w.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [18000], since: new Date(since).toISOString() });
      expect(res.isError, res.text).toBe(false);
      const d = res.data as any;
      // The server's reads keep their page locations in the run's page cache (the test world's own folder).
      expect(w.config.pageCacheDir).toBe(join(w.dir, "page-cache"));
      expect(readdirSync(w.config.pageCacheDir as string).filter((f) => f.endsWith(".json")).length).toBeGreaterThan(0);
      const inWin = w.prints.filter((p) => p.t >= since && p.t <= now - 2_000 && p.price === 18000);
      return { d, buy: inWin.filter((p) => p.side === "buy").reduce((s, p) => s + p.size, 0) };
    };
    const a = await read(at + 2_000);
    expect(Date.parse(a.d.asOf)).toBe(at);
    expect(a.d.complete, a.d.note).toBe(true);
    expect(a.d.levels[0].atBuy).toBe(a.buy);
    const b = await read(at + 2_000 - 1);
    expect(b.d.levels[0].atBuy).toBe(b.buy);
    // The print at `at` (a buy of 3 at 18000) is the difference.
    expect(a.d.levels[0].atBuy - b.d.levels[0].atBuy).toBe(3);
    // A clock between seconds: asOf is exactly clock - 2 s (never rounded), and the print at `at` still counts.
    const c = await read(at + 2_000 + 357);
    expect(c.d.asOf).toBe(new Date(at + 357).toISOString());
    expect(c.d.levels[0].atBuy).toBe(a.d.levels[0].atBuy);
  }, 60_000);

  it("live's errors: since after the window's end, a window over 240 minutes; a contract without the store's history", async () => {
    const now = START + 30 * 60_000;
    const w = await world(now);
    const call = (a: Record<string, unknown>) => w.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [18000], since: new Date(now - 60_000).toISOString(), ...a });
    expect((await call({ since: new Date(now + 1).toISOString() })).text).toMatch(/after the window's end/);
    expect((await call({ since: new Date(now - 241 * 60_000).toISOString() })).text).toMatch(/longer than 240 minutes/);
    expect((await call({ contractId: "BT.MNQ" })).text).toMatch(/No at-level history for BT.NQ/);
    expect((await call({ contractId: "BT.XX.H24" })).text).toMatch(/Unknown contract/);
  }, 60_000);
});

// ── one real stored day ──────────────────────────────────────────────────

const DATA = "/Volumes/CRUZ SSD/Futures-Foundation-Model/data";
const BOOK = "/Volumes/CRUZ SSD/nq_orderbook/nq_l2_parquet";
const REAL = existsSync(join(DATA, "derived", "NQ", "manifest.json")) && existsSync(BOOK);

describe.skipIf(!REAL)("a real stored day (2024-03-05 RTH; skipped without the local data)", () => {
  it("plausible values at the price traded at the clock, and no look-ahead", async () => {
    const now = Date.parse("2024-03-05T15:10:00Z");
    const env = { BACKTESTER_DATA_DIR: DATA, BACKTESTER_ORDERBOOK_DIR: BOOK, BACKTESTER_STATE_DIR: tmp("btm-real-") };
    const s = await setup({ dir: tmp("btm-real-"), now, env });
    const bars = (await s.call("get_bars", { contractId: "BT.NQ.H24", unit: "minute", unitNumber: 1, limit: 5 })).data as any;
    const level = bars.bars[bars.bars.length - 1].c as number;
    const since = new Date(now - 5 * 60_000).toISOString();
    const t0 = Date.now();
    const res = await s.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [level], since });
    const ms = Date.now() - t0;
    expect(res.isError, res.text).toBe(false);
    const d = res.data as any;
    process.stderr.write(`real day get_level_flow at ${level} (${ms} ms): ${JSON.stringify(d)}\n`);
    expect(d.complete, d.note).toBe(true);
    expect(Date.parse(d.asOf)).toBe(now - 2_000);
    const e = d.levels[0];
    expect(e.nearBuy + e.nearSell).toBeGreaterThan(0);
    expect(e.restingBid + e.restingAsk).toBeGreaterThanOrEqual(0);
    expect(e.restingBid).toBeLessThan(500);
    expect(e.restingAsk).toBeLessThan(500);
    for (const k of Object.keys(e).filter((x) => x.endsWith("VsNormal"))) if (e[k] !== null) expect(Number.isFinite(e[k]), k).toBe(true);
    expect(d.normal.minutes).toBeGreaterThanOrEqual(5);
    // Tighter: the band holds the price traded at the clock; near volume at least the volume at the price; the window's
    // extremes bracket the band's prints; the baselines from most of the session so far.
    expect(e.nearBuy).toBeGreaterThanOrEqual(e.atBuy);
    expect(e.nearSell).toBeGreaterThanOrEqual(e.atSell);
    expect(e.lowTicks).toBeLessThanOrEqual(0);
    expect(e.highTicks).toBeGreaterThanOrEqual(0);
    expect(e.largestPrint).toBeGreaterThanOrEqual(1);
    expect(d.normal.volumePerMin).toBeGreaterThan(10);
    expect(d.normal.meanPrint).toBeGreaterThanOrEqual(1);
    expect(d.normal.restingPerLevel).toBeGreaterThan(0);
    void ms; // timing is reported, never asserted (coverage instrumentation slows it)
    // The same window asked from a later clock: identical.
    const later = await setup({ dir: tmp("btm-real-"), now: now + 20 * 60_000, env: { ...env, BACKTESTER_STATE_DIR: tmp("btm-real-") } });
    const again = (await later.call("get_level_flow", { contractId: "BT.MNQ.H24", prices: [level], since, until: new Date(now - 2_000).toISOString() })).data as any;
    expect(again).toEqual(d);
  }, 180_000);
});

describe.skipIf(!REAL)("a real data gap (2022-10-14 13:41-13:55Z: no L1 or L2 rows; skipped without the local data)", () => {
  it("a window over the gap is incomplete, one after it (with the book rebuilt past it) complete", async () => {
    const env = { BACKTESTER_DATA_DIR: DATA, BACKTESTER_ORDERBOOK_DIR: BOOK };
    const over = await setup({ dir: tmp("btm-real-"), now: Date.parse("2022-10-14T14:00:00Z"), env: { ...env, BACKTESTER_STATE_DIR: tmp("btm-real-") } });
    const a = (await over.call("get_level_flow", { contractId: "BT.NQ.Z22", prices: [11000], since: "2022-10-14T13:35:00Z" })).data as any;
    expect(a.complete).toBe(false);
    expect(a.note).toMatch(/a gap in the data/);
    // Inside the running minute of the gap (the hole starts 13:41): under a minute of silence is caught too.
    for (const clock of ["2022-10-14T13:41:40Z", "2022-10-14T13:42:01Z"]) {
      const s = await setup({ dir: tmp("btm-real-"), now: Date.parse(clock), env: { ...env, BACKTESTER_STATE_DIR: tmp("btm-real-") } });
      const r = (await s.call("get_level_flow", { contractId: "BT.NQ.Z22", prices: [11000], since: "2022-10-14T13:36:00Z" })).data as any;
      expect(r.complete, clock).toBe(false);
      expect(r.note, clock).toMatch(/no L1 row for over 10 s/);
    }
    const after = await setup({ dir: tmp("btm-real-"), now: Date.parse("2022-10-14T14:30:00Z"), env: { ...env, BACKTESTER_STATE_DIR: tmp("btm-real-") } });
    const b = (await after.call("get_level_flow", { contractId: "BT.NQ.Z22", prices: [11000], since: "2022-10-14T14:25:00Z" })).data as any;
    expect(b.complete, b.note).toBe(true);
  }, 180_000);
});
