import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, publicConfig } from "../src/config.js";
import { levelEntry, levelFlow, levelMedian, levelNormal, onGrid, type LevelFlowInput, type LevelPrint } from "../src/levelflow.js";
import { PROJECTX_COMMIT } from "./flowvectors.js";

/** projectx-mcp's own unit tests of the pure values (test/levelflow.test.ts at PROJECTX_COMMIT), ported. */
const T = Date.UTC(2026, 9, 12, 22, 9);
const base = (o: Partial<LevelFlowInput> = {}): LevelFlowInput => ({
  prices: [100],
  tick: 0.25,
  bandTicks: 2,
  since: T,
  asOf: T + 60_000,
  prints: [],
  before: null,
  changes: [],
  resting: () => 0,
  topSizes: null,
  minutes: [],
  ...o,
});
const pr = (t: number, price: number, size: number, side: LevelPrint["side"]): LevelPrint => ({ t, price, size, side });
const one = (o: Partial<LevelFlowInput>) => levelFlow(base(o)).levels[0];

describe("levelflow: the pure values", () => {
  it("median, the grid, and ratios rounded to 2 decimals or null", () => {
    expect([levelMedian([]), levelMedian([3, 1, 2]), levelMedian([4, 1, 2, 3])]).toEqual([null, 2, 2.5]);
    expect([onGrid(99.8, 0.25), onGrid(99.87, 0.25), onGrid(0.3, 0.1)]).toEqual([99.75, 99.75, 0.3]);
    const n = levelNormal({ minutes: [1, 2, 3, 4, 5].map((k) => ({ t: T - k * 60_000, bv: k, sv: 0, volume: k, trades: 1, complete: true })), topSizes: [3] });
    expect(n).toEqual({ basis: "session", from: new Date(T - 5 * 60_000).toISOString(), minutes: 5, volumePerMin: 3, absDeltaPerMin: 3, meanPrint: 3, restingPerLevel: 3 });
    const e = one({ prints: [pr(T + 40_000, 100, 10, "buy")], minutes: [1, 2, 3, 4, 5].map((k) => ({ t: T - k * 60_000, bv: 3, sv: 0, volume: 3, trades: 1, complete: true })), topSizes: [7] });
    // 10 contracts in a 1-minute window over a normal of 3 per minute; delta 10 over half of 3.
    expect([e.nearVolumeVsNormal, e.delta30sVsNormal, e.delta60sVsNormal, e.largestPrintVsNormal, e.restingBidVsNormal]).toEqual([3.33, 6.67, 3.33, 3.33, 0]);
  });

  it("baselines need 5 complete minutes with trading; incomplete and empty minutes are skipped", () => {
    const m = (k: number, o = {}) => ({ t: T - k * 60_000, bv: 1, sv: 0, volume: 1, trades: 1, complete: true, ...o });
    const four = levelNormal({ minutes: [m(1), m(2), m(3), m(4), m(5, { complete: false }), m(6, { volume: 0, trades: 0, bv: 0 })], topSizes: null });
    expect([four.minutes, four.volumePerMin, four.absDeltaPerMin, four.meanPrint, four.restingPerLevel]).toEqual([4, null, null, null, null]);
    const e = one({ prints: [pr(T + 1, 100, 1, "buy")], minutes: [m(1), m(2), m(3), m(4)] });
    expect([e.nearVolumeVsNormal, e.delta30sVsNormal, e.largestPrintVsNormal]).toEqual([null, null, null]);
    // The opening auction print is left out of the baselines (a recorded CSV minute has no record of it): the same
    // minute read live (volume 7, auction 5) or from the CSV (volume bv + sv = 2) gives the same normal; a minute of
    // the auction print alone is no trading.
    const live = levelNormal({ minutes: [m(1, { volume: 7, auctionVolume: 5, bv: 2, trades: 2 }), m(2), m(3), m(4), m(5), m(6, { volume: 5, auctionVolume: 5, bv: 0 })], topSizes: null });
    const csv = levelNormal({ minutes: [m(1, { volume: 2, bv: 2, trades: 2 }), m(2), m(3), m(4), m(5)], topSizes: null });
    expect([live.minutes, live.volumePerMin, live.meanPrint]).toEqual([5, 1, 1]);
    expect([csv.minutes, csv.volumePerMin, csv.meanPrint]).toEqual([5, 1, 1]);
  });

  it("volume at and near the price by side, high and low, the largest print (the first of equal ones), outside the window ignored", () => {
    const prints = [pr(T - 1, 100, 50, "sell"), pr(T, 100, 3, "sell"), pr(T + 1, 100.5, 4, "buy"), pr(T + 2, 100.75, 9, "buy"), pr(T + 3, 99.75, 4, "sell"), pr(T + 60_001, 100, 70, "buy")];
    const e = one({ prints });
    expect([e.atBuy, e.atSell, e.nearBuy, e.nearSell, e.highTicks, e.lowTicks, e.largestPrint, e.largestPrintPrice, e.largestPrintSide]).toEqual([0, 3, 4, 7, 3, -1, 4, 100.5, "buy"]);
    const none = one({});
    expect([none.highTicks, none.lowTicks, none.progressTicks, none.largestPrint, none.largestPrintSide]).toEqual([null, null, null, null, null]);
  });

  it("approach and progress: from above, below and at; null without an earlier print", () => {
    const prints = [pr(T + 1, 99.5, 1, "sell"), pr(T + 2, 100.5, 1, "buy")];
    expect(one({ prints, before: pr(T - 9, 100.25, 1, "buy") })).toMatchObject({ approach: "above", progressTicks: 2 });
    expect(one({ prints, before: pr(T - 9, 99.75, 1, "buy") })).toMatchObject({ approach: "below", progressTicks: 2 });
    expect(one({ prints: [pr(T + 1, 99.25, 1, "sell"), pr(T + 2, 100.25, 1, "buy")], before: pr(T, 100, 1, "buy") })).toMatchObject({ approach: "at", progressTicks: 3 });
    expect(one({ prints: [pr(T + 1, 100.5, 1, "buy")], before: pr(T, 101, 1, "buy") })).toMatchObject({ approach: "above", progressTicks: 0 });
    expect(one({ prints })).toMatchObject({ approach: null, progressTicks: null });
  });

  it("added, pulled (decreases less the volume traded against, not below 0) and refilled (after a decrease, at most the volume traded against)", () => {
    const c = (t: number, side: "bid" | "ask", size: number, prevSize: number, price = 100) => ({ t, side, price, size, prevSize });
    const changes = [c(T + 1, "bid", 6, 10), c(T + 2, "bid", 9, 6), c(T + 3, "bid", 0, 9), c(T + 4, "bid", 20, 0), c(T + 5, "bid", 1, 0, 99.75), c(T + 6, "ask", 5, 0), { ...c(T + 7, "bid", 0, 0), reset: true }];
    // Sold into the bid at 100: 5. Decreases 4 + 9 = 13; pulled 13 - 5 = 8; refill raw 3 + 10 = 13, capped at 5.
    const e = one({ changes, prints: [pr(T + 1, 100, 5, "sell")] });
    expect([e.bidAdded, e.bidPulled, e.bidRefilled, e.askAdded, e.askPulled, e.askRefilled]).toEqual([23, 8, 5, 5, 0, 0]);
    // Everything traded: nothing pulled; a change outside the window is not counted.
    const all = one({ changes: [c(T - 1, "bid", 0, 50), c(T + 1, "bid", 6, 10)], prints: [pr(T + 1, 100, 40, "sell")] });
    expect([all.bidPulled, all.bidAdded]).toEqual([0, 0]);
  });

  it("delta over the last 30 s and 60 s before asOf, in the band, not limited to the window; a sideless print in a band is flagged", () => {
    const asOf = T + 60_000;
    const prints = [pr(asOf - 59_000, 100, 7, "sell"), pr(asOf - 30_000, 100, 2, "sell"), pr(asOf - 29_999, 100.5, 4, "buy"), pr(asOf - 1, 101, 100, "buy")];
    const e = one({ prints, since: asOf - 10_000, asOf });
    expect([e.delta30s, e.delta60s, e.atSell]).toEqual([4, -5, 0]);
    expect(levelFlow(base({ prints: [pr(T + 1, 100.25, 1, null)] })).sideless).toBe(true);
    expect(levelFlow(base({ prints: [pr(T + 1, 102, 1, null)] })).sideless).toBe(false);
    expect(levelEntry(base({ prints: [pr(T + 1, 100.25, 1, null)] }), 100, levelNormal(base())).entry.nearBuy).toBe(0);
  });

});

describe("the port", () => {
  it.skipIf(!process.env.PROJECTX_MCP_DIR)("src/levelflow.ts is live's pure part verbatim (from its imports to its tick history)", () => {
    const theirs = execFileSync("git", ["-C", process.env.PROJECTX_MCP_DIR as string, "show", `${PROJECTX_COMMIT}:src/levelflow.ts`]).toString("utf8");
    const ours = readFileSync(join(import.meta.dirname, "..", "src", "levelflow.ts"), "utf8");
    const body = (s: string) => s.slice(s.indexOf('import type { Side }'), s.indexOf("/** Columnar ring of prints") === -1 ? undefined : s.indexOf("/** Columnar ring of prints")).trim();
    expect(body(ours)).toBe(body(theirs));
  });
});

describe("levelFields (copied from projectx-mcp)", () => {
  const file = join(import.meta.dirname, "vectors", "projectx-config", "level-fields.json");
  it("get_server_config.levelFields is live's words, key for key and in order; the copy is pinned", () => {
    const raw = readFileSync(file);
    expect(createHash("sha256").update(raw).digest("hex")).toBe("43af41e576eef1b25ca23563d9cfc0fb8eb667a0e4ce574e1e532a17315b22c0");
    const v = JSON.parse(raw.toString("utf8"));
    expect(v.schema).toBe("projectx-level-fields-vector/1");
    const ours = publicConfig(loadConfig({ BACKTESTER_DATA_DIR: "/data", BACKTESTER_NOW: "2024-03-05T15:00:00Z" })).levelFields;
    expect(JSON.stringify(ours)).toBe(JSON.stringify(v.levelFields));
  });
  it.skipIf(!process.env.PROJECTX_MCP_DIR)("the copy is byte-identical to live's at PROJECTX_COMMIT", () => {
    const theirs = execFileSync("git", ["-C", process.env.PROJECTX_MCP_DIR as string, "show", `${PROJECTX_COMMIT}:vectors/config/level-fields.json`]);
    expect(createHash("sha256").update(theirs).digest("hex")).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
  });
});
