import { describe, expect, it } from "vitest";
import { STATUS, closeBar, queueFills, type Book, type FillSpec, type Ids, type QueueModel, type SimOrder } from "../src/fills.js";
import { EMPTY_QUOTE, queueAhead, type DepthEvent } from "../src/events.js";
import { loadConfig } from "../src/config.js";

// BACKTESTER_FILL_MODEL "queue" (README "Fills"): a resting limit fills on a trade through its price by a tick, or once
// the volume traded at its price exceeds the size that rested ahead of it when placed. MNQ: tick 0.25.
const MNQ: FillSpec = { tickSize: 0.25, tickValue: 0.5, feePerSide: 0.37, slippageTicks: 1 };
const T = Date.parse("2024-03-05T15:00:00Z");
const M = 60000;
const bar = (o: number, h: number, l: number, c: number, t = T) => ({ t, o, h, l, c });
const ids = (): Ids => {
  let o = 100;
  return { order: () => o++, position: () => 1 };
};
const order = (p: Partial<SimOrder>): SimOrder => ({
  id: 1, side: 0, type: 1, size: 1, limitPrice: 100, stopPrice: null, trailDistance: null, status: STATUS.open,
  placedAt: T, activeFrom: T, updatedAt: T, role: "order", parentId: null, stopLossBracket: null, takeProfitBracket: null,
  fillVolume: 0, filledPrice: null, customTag: null, ...p,
});
const book = (orders: SimOrder[]): Book => ({ orders, position: { id: null, net: 0, averagePrice: 0, openedAt: null } });
/** A queue model with `vol[minute]` traded at every price (null: no data for that minute). */
const model = (vol: Record<number, number | null>): QueueModel => ({ tickSize: 0.25, volumeAt: (m) => (m in vol ? vol[m] : null) });
/** Volume by side: `[sell-aggressor, buy-aggressor]` traded at every price in a minute. */
const sided = (vol: Record<number, [number, number]>): QueueModel => ({ tickSize: 0.25, volumeAt: (m, _p, side) => (m in vol ? vol[m][side === 0 ? 0 : 1] : null) });

describe("queue fills (BACKTESTER_FILL_MODEL queue)", () => {
  it("a touch at the price with the queue untraded does not fill; touch fills it", () => {
    const o = order({ queueAhead: 50, queueTraded: 0 });
    expect(closeBar(book([o]), bar(100.5, 101, 100, 100.75), MNQ, ids(), {}, true, model({ [T]: 20 }))).toEqual([]);
    expect([o.status, o.queueTraded, o.fillModel]).toEqual([STATUS.open, 20, undefined]);
    // The same bar under the touch model (no queue model) fills at the limit.
    const t = order({});
    expect(closeBar(book([t]), bar(100.5, 101, 100, 100.75), MNQ, ids())).toMatchObject([{ orderId: 1, price: 100 }]);
  });

  it("the volume traded at the price, summed over the minutes it was reached, fills it once it exceeds the queue ahead", () => {
    const o = order({ queueAhead: 50, queueTraded: 0 });
    const b = book([o]);
    expect(closeBar(b, bar(100.5, 101, 100, 100.75), MNQ, ids(), {}, true, model({ [T]: 30, [T + M]: 20, [T + 2 * M]: 1 }))).toEqual([]);
    // 30 + 20 = 50: not more than the 50 ahead.
    expect(closeBar(b, bar(100.25, 100.5, 100, 100.25, T + M), MNQ, ids(), {}, true, model({ [T]: 30, [T + M]: 20, [T + 2 * M]: 1 }))).toEqual([]);
    // 51: filled at the limit, at the bar's close.
    expect(closeBar(b, bar(100.25, 100.5, 100, 100.25, T + 2 * M), MNQ, ids(), {}, true, model({ [T]: 30, [T + M]: 20, [T + 2 * M]: 1 }))).toMatchObject([{ orderId: 1, price: 100, time: T + 3 * M }]);
    expect([o.queueTraded, o.fillModel]).toEqual([51, "queue"]);
  });

  it("a trade through the price by a tick fills it whatever the queue (a buy: the low a tick under; a sell: the high a tick over)", () => {
    const buy = order({ queueAhead: 1e6, queueTraded: 0 });
    expect(closeBar(book([buy]), bar(100.5, 101, 99.75, 100), MNQ, ids(), {}, true, model({}))).toMatchObject([{ orderId: 1, price: 100 }]);
    expect(buy.fillModel).toBe("through");
    const sell = order({ side: 1, limitPrice: 100, queueAhead: 1e6, queueTraded: 0 });
    expect(closeBar(book([sell]), bar(99.5, 100, 99, 99.75), MNQ, ids(), {}, true, model({}))).toEqual([]);
    expect(closeBar(book([sell]), bar(99.5, 100.25, 99, 99.75, T + M), MNQ, ids(), {}, true, model({}))).toMatchObject([{ orderId: 1, price: 100 }]);
  });

  it("only prints into the order's side trade its queue (a buy: sellers hitting the bid; a sell: buyers lifting the offer)", () => {
    const buy = order({ queueAhead: 5, queueTraded: 0 });
    expect(queueFills(buy, bar(100.5, 101, 100, 100.5), sided({ [T]: [0, 100] }))).toBe(false);
    expect(buy.queueTraded).toBe(0);
    expect(queueFills(buy, bar(100.5, 101, 100, 100.5, T + M), sided({ [T + M]: [6, 0] }))).toBe(true);
    const sell = order({ side: 1, queueAhead: 5, queueTraded: 0 });
    expect(queueFills(sell, bar(99.5, 100, 99.5, 99.75), sided({ [T]: [100, 0] }))).toBe(false);
    expect(queueFills(sell, bar(99.5, 100, 99.5, 99.75, T + M), sided({ [T + M]: [0, 6] }))).toBe(true);
  });

  it("a minute settled twice (the client's two passes) counts its volume once", () => {
    const o = order({ queueAhead: 5, queueTraded: 0 });
    const q = model({ [T]: 3 });
    expect(queueFills(o, bar(100.5, 101, 100, 100.5), q)).toBe(false);
    expect(queueFills(o, bar(100.5, 101, 100, 100.5), q)).toBe(false);
    expect(o.queueTraded).toBe(3);
  });

  it("an unknown queue (null, or a leg the server placed) fills only through; a minute without data counts nothing", () => {
    const o = order({ queueAhead: null, queueTraded: 0 });
    expect(queueFills(o, bar(100.5, 101, 100, 100.5), model({ [T]: 1e6 }))).toBe(false);
    expect(o.queueTraded).toBe(1e6);
    expect(queueFills(o, bar(100.5, 101, 99.75, 100.5), model({}))).toBe(true);
    const leg = order({});
    expect(queueFills(leg, bar(100.5, 101, 100, 100.5), model({ [T]: 1e6 }))).toBe(false);
    const known = order({ queueAhead: 0, queueTraded: 0 });
    expect(queueFills(known, bar(100.5, 101, 100, 100.5), model({ [T]: null }))).toBe(false);
    expect(queueFills(known, bar(100.5, 101, 100, 100.5, T + M), model({ [T + M]: 1 }))).toBe(true);
  });

  it("stops keep their rule under the queue model (the stop less slippage)", () => {
    const stop = order({ type: 4, side: 1, limitPrice: null, stopPrice: 99 });
    expect(closeBar(book([stop]), bar(100, 100, 98.75, 99), MNQ, ids(), {}, true, model({}))).toMatchObject([{ orderId: 1, price: 98.75 }]);
  });
});

describe("trade-time fills on the store's tape (fills.ts closeOnTape)", () => {
  /** Prints in the minute T: [ms after T, price, size, aggressor]. */
  const tape = (rows: Array<[number, number, number, number]>, at = T): QueueModel => ({
    tickSize: 0.25,
    volumeAt: () => null,
    printsIn: (m) => (m === at ? { t: rows.map((r) => at + r[0]), price: rows.map((r) => r[1]), size: rows.map((r) => r[2]), side: rows.map((r) => r[3]) } : null),
  });
  it("a buy limit with 5 ahead fills at the print that trades the 6th lot into the bid, stamped then; buyer prints never count", () => {
    const o = order({ queueAhead: 5, queueTraded: 0 });
    const q = tape([[1000, 100, 2, -1], [2000, 100, 9, 1], [3000, 100, 3, -1], [4000, 100.25, 1, 1], [5000, 100, 1, -1], [6000, 100, 1, -1]]);
    const fills = closeBar(book([o]), bar(100.25, 100.25, 100, 100), MNQ, ids(), {}, true, q);
    expect(fills).toMatchObject([{ orderId: 1, price: 100, time: T + 5000 }]);
    expect([o.queueTraded, o.fillModel, o.fillStamp]).toEqual([6, "queue", "trade"]);
  });
  it("settled twice (the client's deferring first pass, then the second), it fills once, at the same print", () => {
    const o = order({ queueAhead: 5, queueTraded: 0 });
    const b = book([o]);
    const q = tape([[1000, 100, 3, -1], [2000, 100, 3, -1], [3000, 100, 3, -1]]);
    expect(closeBar(b, bar(100.25, 100.25, 100, 100), MNQ, ids(), { deferOpening: true }, false, q)).toEqual([]);
    expect(o.status).toBe(STATUS.open);
    expect(closeBar(b, bar(100.25, 100.25, 100, 100), MNQ, ids(), {}, true, q)).toMatchObject([{ orderId: 1, price: 100, time: T + 2000 }]);
    expect(o.queueTraded).toBe(6);
  });
  it("a print a tick through fills at the limit; a stop fills at the first print at or through it less slippage; legs from the next print", () => {
    const lim = order({ queueAhead: 1e6, queueTraded: 0 });
    expect(closeBar(book([lim]), bar(100.25, 100.25, 99.75, 100), MNQ, ids(), {}, true, tape([[1000, 100, 5, -1], [7000, 99.75, 1, -1]]))).toMatchObject([{ price: 100, time: T + 7000 }]);
    expect(lim.fillModel).toBe("through");
    // A buy stop entry at 100.5 with a 5-tick stop loss: the print 100.75 (through the stop) fills it at 100.75 + 1 tick
    // (101); its stop leg (99.75) waits for the next print, 99.5, through it: filled at that print less a tick (99.25).
    const stop = order({ type: 4, limitPrice: null, stopPrice: 100.5, stopLossBracket: { ticks: 5, type: 4 } });
    const fills = closeBar(book([stop]), bar(100, 101, 99, 99.5), MNQ, ids(), {}, true, tape([[1000, 100, 1, 1], [2000, 100.75, 1, 1], [3000, 99.5, 1, -1]]));
    expect(fills.map((f) => [f.price, f.time])).toEqual([[101, T + 2000], [99.25, T + 3000]]);
  });
  it("an order placed inside the minute reads only the prints at or after it", () => {
    const o = order({ queueAhead: 0, queueTraded: 0, placedAt: T + 30000, activeFrom: T + 30000 });
    expect(closeBar(book([o]), bar(100.25, 100.25, 100, 100), MNQ, ids(), {}, true, tape([[10000, 99.75, 1, -1], [40000, 100, 1, -1]]))).toMatchObject([{ time: T + 40000 }]);
  });
});

describe("queue ahead at placement (events.ts#queueAhead)", () => {
  const quote = { bid: 100, bidSize: 12, ask: 100.25, askSize: 9 };
  const d = (side: "bid" | "ask", price: number, size: number, t = 1): DepthEvent => ({ t, side, price, size, rawSize: size, act: size ? "update" : "remove", rank: 1 });
  it("at the touch: the quote's size; inside the spread: 0; behind it: the last L2 change at the price", () => {
    expect(queueAhead(quote, [], 0, 100)).toBe(12);
    expect(queueAhead(quote, [], 1, 100.25)).toBe(9);
    expect(queueAhead({ ...quote, ask: 100.5 }, [], 0, 100.25)).toBe(0);
    expect(queueAhead(quote, [d("bid", 99.5, 30), d("bid", 99.5, 41, 2), d("ask", 99.5, 7, 3)], 0, 99.5)).toBe(41);
    // A remove is never an empty queue (the level may only have left the depth the data keeps): unknown.
    expect(queueAhead(quote, [d("ask", 101, 25), d("ask", 101, 0, 2)], 1, 101)).toBe(null);
  });
  it("unknown (null): no quote on the side, or no change at that price in the window", () => {
    expect(queueAhead(EMPTY_QUOTE, [], 0, 100)).toBe(null);
    expect(queueAhead(quote, [d("bid", 99, 5)], 0, 98.75)).toBe(null);
  });
});

describe("BACKTESTER_FILL_MODEL", () => {
  const base = { BACKTESTER_DATA_DIR: "/data", BACKTESTER_NOW: "2024-03-05T15:00:00Z" };
  it("touch by default, queue on request, anything else refused", () => {
    expect(loadConfig(base).fillModel).toBe("touch");
    expect(loadConfig({ ...base, BACKTESTER_FILL_MODEL: " Queue " }).fillModel).toBe("queue");
    expect(() => loadConfig({ ...base, BACKTESTER_FILL_MODEL: "fifo" })).toThrow(/BACKTESTER_FILL_MODEL/);
  });
});

describe("queue ahead from the store's book (store.ts#queueAt)", () => {
  it("reads the quote and the L2 changes in the window before the order", async () => {
    const { builtStore, Z } = await import("./storefixture.js");
    const { DerivedStore } = await import("../src/store.js");
    const { dataDir, source } = await builtStore();
    const s = new DerivedStore(dataDir, source);
    const t = Z("2024-03-07T14:31:30Z");
    // At 14:31 the quote is bid 18001.75 (5), ask 18002 (4) (l1Minute); at 14:30 an L2 bid at 17999.5 was added, then
    // removed (unknown: a remove may be the level leaving the kept depth).
    expect(await s.queueAt("NQ", "2024-03-07", t, 0, 18001.75)).toBe(5);
    expect(await s.queueAt("NQ", "2024-03-07", t, 1, 18002)).toBe(4);
    expect(await s.queueAt("NQ", "2024-03-07", t, 0, 17999.5)).toBe(null);
    expect(await s.queueAt("NQ", "2024-03-07", t, 0, 17990)).toBe(null);
    // Before the window had any quote (the session's first minute not reached): unknown.
    expect(await s.queueAt("NQ", "2024-03-07", Z("2024-03-07T14:20:00Z"), 0, 18000)).toBe(null);
    // A day without order-book data: unknown.
    expect(await s.queueAt("NQ", "2024-03-13", Z("2024-03-13T14:31:00Z"), 0, 18000)).toBe(null);
  });
});

describe("a resting limit through the server under each fill model", () => {
  // 2024-03-07 (H24): the quote is bid 18001.75 (5) / ask 18002 (4) at 14:30 and 14:31; a buy limit at 18001.75 placed at
  // 14:31:30 has 5 ahead. 14:32 trades 3 at 18001.75 (the queue not yet traded), 14:33 three more (6 > 5): filled.
  const minuteAt = (at: number, prices: number[]) => [[at, 0, 18001.75, 5], [at + 1, 1, 18002, 4], ...prices.map((p, i) => [at + 1000 * (i + 1), 2, p, 1])] as Array<[number, number, number, number]>;
  async function run(fillModel: "touch" | "queue", tweak: (dataDir: string) => void = () => {}) {
    const { builtStore, Z } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const days = { "2024-03-07": { l1: [...minuteAt(Z("2024-03-07T14:30:00Z"), [18002]), ...minuteAt(Z("2024-03-07T14:31:00Z"), [18002]), ...minuteAt(Z("2024-03-07T14:32:00Z"), [18001.75, 18001.75, 18001.75]), ...minuteAt(Z("2024-03-07T14:33:00Z"), [18001.75, 18001.75, 18001.75]), ...minuteAt(Z("2024-03-07T14:34:00Z"), [18002])] } };
    const b = await builtStore(days, ["202403", "202403"]);
    tweak(b.dataDir);
    const s = await setup({ dir: b.dir, now: Z("2024-03-07T14:31:30Z"), env: { BACKTESTER_FILL_MODEL: fillModel } });
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 18001.75, size: 1, rationale: "setup:test fade, stop 20 ticks below, target 40 ticks, risk $10" });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    const orderId = placed.data.orderId;
    const at = async (iso: string) => {
      s.setNow(Z(iso));
      return (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data.find((o: any) => o.id === orderId);
    };
    return { s, orderId, at };
  }

  it("touch: filled at the close of the first bar that reached the price", async () => {
    const { at } = await run("touch");
    const o = await at("2024-03-07T14:33:01Z");
    expect([o.status, o.filledPrice, o.queueAhead, o.fillModel]).toEqual([2, 18001.75, undefined, undefined]);
  });

  it("queue: 5 ahead at placement; not filled while 3 traded at the price, filled once 6 had", async () => {
    const { at, s } = await run("queue");
    expect((await s.call("get_server_config", {})).data.fillModel).toBe("queue");
    const first = await at("2024-03-07T14:33:01Z");
    expect([first.status, first.queueAhead, first.fillModel]).toEqual([1, 5, undefined]);
    const second = await at("2024-03-07T14:34:01Z");
    // On the store's trade tape: filled at the print that traded the 6th lot into its queue (14:33:03), stamped then.
    expect([second.status, second.filledPrice, second.fillModel, second.fillStamp, second.updateTimestamp]).toEqual([2, 18001.75, "queue", "trade", "2024-03-07T14:33:03.000Z"]);
  });

  it("queue without the day's tape: the bar rule, stamped at the bar's close and marked so", async () => {
    const { rmSync } = await import("node:fs");
    const { tapePath } = await import("../src/tape.js");
    const { at, s } = await run("queue", (dataDir) => rmSync(tapePath(dataDir, "NQ", "2024-03-07")));
    void s;
    const o = await at("2024-03-07T14:34:01Z");
    expect([o.status, o.filledPrice, o.fillModel, o.fillStamp, o.updateTimestamp]).toEqual([2, 18001.75, "queue", "bar-close", "2024-03-07T14:34:00.000Z"]);
  });

  it("a run's fill model is pinned: a process set otherwise is refused", async () => {
    const { s } = await run("queue");
    const { setup } = await import("./helpers.js");
    const other = await setup({ dir: s.dir, env: { BACKTESTER_FILL_MODEL: "touch" } });
    const r = await other.call("list_open_orders", { accountId: 1 });
    expect(r.text).toMatch(/fillModel touch vs queue.*BACKTESTER_FILL_MODEL=queue/);
  });
});

describe("the tape settled to the clock on every call (no print is skipped or seen at the wrong terms)", () => {
  const S = (iso: string) => Date.parse(iso);
  const q = (t: number, bid: number): Array<[number, number, number, number]> => [[t, 0, bid, 5], [t + 1, 1, bid + 0.25, 5]];
  const tr = (iso: string, price: number, size = 1): [number, number, number, number] => [S(iso), 2, price, size];
  async function world(trades: Array<[number, number, number, number]>, now: string) {
    const { builtStore } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const l1 = [...q(S("2024-03-07T14:30:00Z"), 18001.75), tr("2024-03-07T14:30:05Z", 18002), ...q(S("2024-03-07T14:31:00Z"), 18001.75), tr("2024-03-07T14:31:05Z", 18002), ...trades, tr("2024-03-07T14:34:05Z", 18002)];
    const b = await builtStore({ "2024-03-07": { l1: l1.sort((x, y) => x[0] - y[0]) } }, ["202403", "202403"]);
    const s = await setup({ dir: b.dir, now: S(now), env: { BACKTESTER_FILL_MODEL: "queue" } });
    const orders = async () => (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data;
    return { s, orders };
  }
  const R = "setup:test break, stop 20 ticks below, target 40 ticks, risk $10";

  it("a stop hit at :10 and modified at :30: the modify finds it filled at :10 at its old price", async () => {
    const { s, orders } = await world([tr("2024-03-07T14:32:10Z", 18003.25), tr("2024-03-07T14:32:50Z", 18001)], "2024-03-07T14:31:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "stop", stopPrice: 18003, size: 1, rationale: R });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    s.setNow(S("2024-03-07T14:32:30Z"));
    const mod = await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, stopPrice: 18010 });
    expect(mod.text).toMatch(/No working order|not found|filled/i);
    const o = (await orders()).find((x: any) => x.id === placed.data.orderId);
    expect([o.status, o.filledPrice, o.stopPrice, o.updateTimestamp, o.fillStamp]).toEqual([2, 18003.5, 18003, "2024-03-07T14:32:10.000Z", "trade"]);
  });

  it("the same with a cancel: the cancel finds it filled", async () => {
    const { s, orders } = await world([tr("2024-03-07T14:32:10Z", 18003.25)], "2024-03-07T14:31:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "stop", stopPrice: 18003, size: 1, rationale: R });
    s.setNow(S("2024-03-07T14:32:30Z"));
    const c = await s.call("cancel_order", { accountId: 1, orderId: placed.data.orderId });
    expect(c.isError || /not|filled/i.test(c.text)).toBe(true);
    expect((await orders()).find((x: any) => x.id === placed.data.orderId).status).toBe(2);
  });

  it("a modify with no earlier hit: the prints before it never fill at the new terms, the ones after it do", async () => {
    const { s, orders } = await world([tr("2024-03-07T14:32:10Z", 18005), tr("2024-03-07T14:32:20Z", 18004.25), tr("2024-03-07T14:32:40Z", 18004.5)], "2024-03-07T14:31:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "stop", stopPrice: 18010, size: 1, rationale: R });
    s.setNow(S("2024-03-07T14:32:30Z"));
    expect((await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, stopPrice: 18004 })).data).toMatchObject({ success: true });
    s.setNow(S("2024-03-07T14:33:01Z"));
    const o = (await orders()).find((x: any) => x.id === placed.data.orderId);
    expect([o.status, o.filledPrice, o.updateTimestamp]).toEqual([2, 18004.75, "2024-03-07T14:32:40.000Z"]);
  });

  it("a market order fills at the last print at or before the moment plus slippage, stamped at the moment", async () => {
    const { s, orders } = await world([tr("2024-03-07T14:32:00Z", 18002), tr("2024-03-07T14:32:20Z", 18003), tr("2024-03-07T14:32:40Z", 18009)], "2024-03-07T14:32:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "market", size: 1, rationale: R });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    const o = (await orders()).find((x: any) => x.id === placed.data.orderId);
    expect([o.status, o.filledPrice, o.fillStamp]).toEqual([2, 18003.25, "trade"]);
  });

  it("B4: a market order at a minute boundary fills at the last print before the moment (the minute before), never the minute's open after it", async () => {
    const { s, orders } = await world([tr("2024-03-07T14:31:40Z", 18005), tr("2024-03-07T14:32:10Z", 18009)], "2024-03-07T14:32:00Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "market", size: 1, rationale: R });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    const o = (await orders()).find((x: any) => x.id === placed.data.orderId);
    expect([o.status, o.filledPrice, o.fillStamp]).toEqual([2, 18005.25, "trade"]);
  });

  it("B4: the look-back is bounded (LAST_PRINT_LOOKBACK_MINUTES): past it, the minute's open is the price", async () => {
    const { DerivedStore, LAST_PRINT_LOOKBACK_MINUTES } = await import("../src/store.js");
    const { builtStore } = await import("./storefixture.js");
    const b = await builtStore({ "2024-03-07": { l1: [...q(S("2024-03-07T14:30:00Z"), 18001.75), tr("2024-03-07T14:30:05Z", 18002), tr("2024-03-07T14:45:05Z", 18003)] } }, ["202403", "202403"]);
    const st = new DerivedStore(b.dataDir, b.source);
    const at = S("2024-03-07T14:31:00Z");
    expect(st.lastPrint("NQ", "H24", at, at)).toBe(18002);
    const far = S("2024-03-07T14:30:00Z") + (LAST_PRINT_LOOKBACK_MINUTES + 1) * 60000;
    expect(st.lastPrint("NQ", "H24", far, far)).toBe(null);
  });

  it("the manifest lists the tape days; a tape not listed is never read (a run pinned to a manifest fills one way)", async () => {
    const { builtStore } = await import("./storefixture.js");
    const { DerivedStore } = await import("../src/store.js");
    const { writeFileSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const b = await builtStore({ "2024-03-07": { l1: [...q(S("2024-03-07T14:30:00Z"), 18001.75), tr("2024-03-07T14:30:05Z", 18002)] } }, ["202403", "202403"]);
    const mf = join(b.dataDir, "derived", "NQ", "manifest.json");
    const m = JSON.parse(readFileSync(mf, "utf8"));
    expect(m.tape.days).toEqual(["2024-03-07"]);
    expect(new DerivedStore(b.dataDir, b.source).printsIn("NQ", "H24", S("2024-03-07T14:30:00Z"))?.t.length).toBe(1);
    writeFileSync(mf, JSON.stringify({ ...m, tape: { ...m.tape, days: [] } }));
    expect(new DerivedStore(b.dataDir, b.source).printsIn("NQ", "H24", S("2024-03-07T14:30:00Z"))).toBe(null);
  });
});

describe("a queue fill needs the order's own size traded too (all or nothing, no partials)", () => {
  // The review's q.mjs: a size-3 buy limit at 100 with 5 ahead. 6 sell-aggressor lots at 100 trade the queue ahead and
  // one of its own 3: not filled. 8 (5 + 3) fill it whole; a trade through fills it whatever traded at the price.
  it("bar rule: 6 traded vs 5 ahead + 3 own does not fill; 8 fills; a trade-through fills", () => {
    const q = (v: number): QueueModel => ({ tickSize: 0.25, volumeAt: () => v });
    const o = order({ size: 3, queueAhead: 5, queueTraded: 0 });
    expect(queueFills(o, bar(100.5, 101, 100, 100.5), q(6))).toBe(false);
    const full = order({ size: 3, queueAhead: 5, queueTraded: 0 });
    expect(queueFills(full, bar(100.5, 101, 100, 100.5), q(8))).toBe(true);
    expect(full.fillModel).toBe("queue");
    const through = order({ size: 3, queueAhead: 5, queueTraded: 0 });
    expect(queueFills(through, bar(100.5, 101, 99.75, 100.5), q(0))).toBe(true);
    expect(through.fillModel).toBe("through");
  });
  it("tape: the fill is at the print that trades the last of its own size, never before", () => {
    const rows: Array<[number, number, number, number]> = [[1000, 100, 6, -1], [2000, 100, 1, -1], [3000, 100, 1, -1]];
    const q: QueueModel = { tickSize: 0.25, volumeAt: () => null, printsIn: (m) => (m === T ? { t: rows.map((r) => T + r[0]), price: rows.map((r) => r[1]), size: rows.map((r) => r[2]), side: rows.map((r) => r[3]) } : null) };
    const o = order({ size: 3, queueAhead: 5, queueTraded: 0 });
    expect(closeBar(book([o]), bar(100.25, 100.25, 100, 100), MNQ, ids(), {}, true, q)).toMatchObject([{ orderId: 1, price: 100, size: 3, time: T + 3000 }]);
    const short = order({ size: 3, queueAhead: 5, queueTraded: 0 });
    const only6: QueueModel = { ...q, printsIn: (m) => (m === T ? { t: [T + 1000], price: [100], size: [6], side: [-1] } : null) };
    expect(closeBar(book([short]), bar(100.25, 100.25, 100, 100), MNQ, ids(), {}, true, only6)).toEqual([]);
    expect(short.status).toBe(STATUS.open);
  });
});

describe("a modify under the queue model (a size increase rejoins the queue; a price modify counts from the next minute)", () => {
  const S = (iso: string) => Date.parse(iso);
  const R = "setup:test fade, stop 20 ticks below, target 40 ticks, risk $10";
  /** One minute at `iso`: the quote (bid 18001.75 of `bidSize`, ask 18002) and sell prints at the bid (`sells` of 1 lot). */
  const minute = (iso: string, bidSize: number, sells: number) => {
    const at = S(iso);
    return [[at, 0, 18001.75, bidSize], [at + 1, 1, 18002, 4], ...Array.from({ length: sells }, (_, i) => [at + 1000 * (i + 1), 2, 18001.75, 1]), [at + 50000, 2, 18002, 1]] as Array<[number, number, number, number]>;
  };
  async function world(l1: Array<[number, number, number, number]>, now: string) {
    const { builtStore } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const { rmSync } = await import("node:fs");
    const { tapePath } = await import("../src/tape.js");
    const b = await builtStore({ "2024-03-07": { l1 } }, ["202403", "202403"]);
    // A day without the tape: the bar rule (per-minute volume at price), stamped at the bar's close.
    rmSync(tapePath(b.dataDir, "NQ", "2024-03-07"));
    const s = await setup({ dir: b.dir, now: S(now), env: { BACKTESTER_FILL_MODEL: "queue", BACKTESTER_MAX_ORDER_SIZE: "5", BACKTESTER_MAX_POSITION_SIZE: "5" } });
    const get = async (id: number) => (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data.find((o: any) => o.id === id);
    return { s, get };
  }

  it("B3: a limit moved to a new price mid-minute never counts that minute's earlier prints (the bar rule, no tape)", async () => {
    // Placed at 18000 (no book there: only through). At 14:32:30 moved to the bid 18001.75 (5 ahead); the 6 sells at the
    // bid at 14:32:01-06 came before the move, and 14:33 never reaches the price: never filled.
    const l1 = [...minute("2024-03-07T14:30:00Z", 5, 0), ...minute("2024-03-07T14:31:00Z", 5, 0), ...minute("2024-03-07T14:32:00Z", 5, 6),
      [S("2024-03-07T14:33:00Z"), 0, 18002, 5], [S("2024-03-07T14:33:00Z") + 1, 1, 18002.25, 4], [S("2024-03-07T14:33:05Z"), 2, 18002.25, 1],
      [S("2024-03-07T14:34:00Z"), 0, 18002, 5], [S("2024-03-07T14:34:00Z") + 1, 1, 18002.25, 4], [S("2024-03-07T14:34:05Z"), 2, 18002.25, 1]] as Array<[number, number, number, number]>;
    const { s, get } = await world(l1, "2024-03-07T14:31:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 18000, size: 1, rationale: R });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    s.setNow(S("2024-03-07T14:32:30Z"));
    expect((await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, limitPrice: 18001.75 })).data).toMatchObject({ success: true });
    expect((await get(placed.data.orderId)).queueAhead).toBe(5);
    s.setNow(S("2024-03-07T14:34:30Z"));
    expect((await get(placed.data.orderId)).status).toBe(1);
  });

  it("B2: a size increase re-reads the queue at the modify (to the back); a size cut keeps its place", async () => {
    // 5 ahead at 14:31:30. 14:32 trades 5 at the bid (not filled: 5 < 5 + 1). At 14:33:00.5 the bid shows 9 and the size
    // goes 1 -> 3: 9 ahead, the 5 traded no longer count, and 14:33's 4 sells (from the move's own minute) count
    // nothing: still open at 14:34:30 (the old place would have filled: 5 + 4 >= 5 + 3).
    const l1 = [...minute("2024-03-07T14:30:00Z", 5, 0), ...minute("2024-03-07T14:31:00Z", 5, 0), ...minute("2024-03-07T14:32:00Z", 5, 5), ...minute("2024-03-07T14:33:00Z", 9, 4), ...minute("2024-03-07T14:34:00Z", 9, 0)];
    const { s, get } = await world(l1, "2024-03-07T14:31:30Z");
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 18001.75, size: 1, rationale: R });
    expect((await get(placed.data.orderId)).queueAhead).toBe(5);
    s.setNow(S("2024-03-07T14:33:00Z") + 500);
    expect((await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, size: 3 })).data).toMatchObject({ success: true });
    expect((await get(placed.data.orderId)).queueAhead).toBe(9);
    s.setNow(S("2024-03-07T14:34:30Z"));
    const o = await get(placed.data.orderId);
    expect([o.status, o.size]).toEqual([1, 3]);
    // A cut keeps its place (no re-read: the queue ahead and what traded stay).
    expect((await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, size: 2 })).data).toMatchObject({ success: true });
    expect((await get(placed.data.orderId)).queueAhead).toBe(9);
  });
});

describe("review round 2: the clock's edges and a requeue, pinned", () => {
  const S = (iso: string) => Date.parse(iso);
  const R = "setup:test fade, stop 20 ticks below, target 40 ticks, risk $10";

  it("queueAt reads the book only up to the order's moment: a quote or an L2 size after it is never read", async () => {
    const { builtStore } = await import("./storefixture.js");
    const { DerivedStore } = await import("../src/store.js");
    const t = S("2024-03-07T14:31:30Z");
    // The quote bid 18001.75 (5) / ask 18002 (4) and an L2 bid of 7 at 17999.5 before the order; after it (14:31:45 and
    // 14:31:50, the same minute) the bid shows 50 and the L2 level 70.
    const l1: Array<[number, number, number, number]> = [[S("2024-03-07T14:30:00Z"), 0, 18001.75, 5], [S("2024-03-07T14:30:00Z") + 1, 1, 18002, 4], [S("2024-03-07T14:30:05Z"), 2, 18002, 1],
      [S("2024-03-07T14:31:45Z"), 0, 18001.75, 50], [S("2024-03-07T14:31:46Z"), 2, 18002, 1]];
    const l2: Array<[number, number, number, number, number, number]> = [[S("2024-03-07T14:31:10Z"), 0, 17999.5, 7, 3, 0], [S("2024-03-07T14:31:50Z"), 0, 17999.5, 70, 3, 1]];
    const b = await builtStore({ "2024-03-07": { l1, l2 } }, ["202403", "202403"]);
    const s = new DerivedStore(b.dataDir, b.source);
    expect(await s.queueAt("NQ", "2024-03-07", t, 0, 18001.75)).toBe(5);
    expect(await s.queueAt("NQ", "2024-03-07", t, 0, 17999.5)).toBe(7);
    // At 14:31:55 both later values are known.
    expect(await s.queueAt("NQ", "2024-03-07", S("2024-03-07T14:31:55Z"), 0, 18001.75)).toBe(50);
    expect(await s.queueAt("NQ", "2024-03-07", S("2024-03-07T14:31:55Z"), 0, 17999.5)).toBe(70);
  });

  it("lastPrint: a print exactly at the moment is not before it (mid-minute and on the boundary)", async () => {
    const { builtStore } = await import("./storefixture.js");
    const { DerivedStore } = await import("../src/store.js");
    const l1: Array<[number, number, number, number]> = [[S("2024-03-07T14:30:00Z"), 0, 18001.75, 5], [S("2024-03-07T14:30:00Z") + 1, 1, 18002, 4],
      [S("2024-03-07T14:31:40Z"), 2, 18005, 1], [S("2024-03-07T14:32:00Z"), 2, 18009, 1], [S("2024-03-07T14:32:20Z"), 2, 18011, 1]];
    const b = await builtStore({ "2024-03-07": { l1 } }, ["202403", "202403"]);
    const st = new DerivedStore(b.dataDir, b.source);
    const at = S("2024-03-07T14:32:00Z");
    expect(st.lastPrint("NQ", "H24", at, at)).toBe(18005);
    const mid = S("2024-03-07T14:32:20Z");
    expect(st.lastPrint("NQ", "H24", mid, at)).toBe(18009);
    expect(st.lastPrint("NQ", "H24", mid + 1, at)).toBe(18011);
  });

  it("the tape settles the prints before the clock: a print at the clock's instant waits for the next call", async () => {
    const { builtStore } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const q = (t: number): Array<[number, number, number, number]> => [[t, 0, 18001.75, 5], [t + 1, 1, 18002, 5]];
    const l1 = [...q(S("2024-03-07T14:30:00Z")), [S("2024-03-07T14:30:05Z"), 2, 18002, 1], ...q(S("2024-03-07T14:31:00Z")), [S("2024-03-07T14:31:05Z"), 2, 18002, 1],
      [S("2024-03-07T14:32:10Z"), 2, 18003.25, 1], [S("2024-03-07T14:34:05Z"), 2, 18002, 1]] as Array<[number, number, number, number]>;
    const b = await builtStore({ "2024-03-07": { l1 } }, ["202403", "202403"]);
    const s = await setup({ dir: b.dir, now: S("2024-03-07T14:31:30Z"), env: { BACKTESTER_FILL_MODEL: "queue" } });
    const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "stop", stopPrice: 18003, size: 1, rationale: R });
    expect(placed.data, placed.text).toMatchObject({ success: true });
    const get = async () => (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data.find((o: any) => o.id === placed.data.orderId);
    s.setNow(S("2024-03-07T14:32:10Z"));
    expect((await get()).status).toBe(STATUS.open);
    s.setNow(S("2024-03-07T14:32:10Z") + 1);
    const o = await get();
    expect([o.status, o.updateTimestamp, o.fillStamp]).toEqual([STATUS.filled, "2024-03-07T14:32:10.000Z", "trade"]);
  });

  it("a requeue (a size increase) drops the old place's traded volume, also in a later minute the modify's start never masks", async () => {
    const { builtStore } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const { rmSync } = await import("node:fs");
    const { tapePath } = await import("../src/tape.js");
    const minute = (iso: string, bidSize: number, sells: number) => {
      const at = S(iso);
      return [[at, 0, 18001.75, bidSize], [at + 1, 1, 18002, 4], ...Array.from({ length: sells }, (_, i) => [at + 1000 * (i + 1), 2, 18001.75, 1]), [at + 50000, 2, 18002, 1]] as Array<[number, number, number, number]>;
    };
    // 5 ahead at 14:31:30; 14:32 trades 5 at the bid (5 < 5 + 1: open). At 14:33:00.5 the size goes 1 -> 2 with 2 on the
    // bid: 2 ahead, the old 5 no longer count. 14:34 (after the modify's minute) trades 3: 3 < 2 + 2, still open (the old
    // place's 5 kept would make 8 and fill it).
    const l1 = [...minute("2024-03-07T14:30:00Z", 5, 0), ...minute("2024-03-07T14:31:00Z", 5, 0), ...minute("2024-03-07T14:32:00Z", 5, 5), ...minute("2024-03-07T14:33:00Z", 2, 0), ...minute("2024-03-07T14:34:00Z", 2, 3), ...minute("2024-03-07T14:35:00Z", 2, 0)];
    for (const tape of [false, true]) {
      const b = await builtStore({ "2024-03-07": { l1 } }, ["202403", "202403"]);
      if (!tape) rmSync(tapePath(b.dataDir, "NQ", "2024-03-07"));
      const s = await setup({ dir: b.dir, now: S("2024-03-07T14:31:30Z"), env: { BACKTESTER_FILL_MODEL: "queue", BACKTESTER_MAX_ORDER_SIZE: "5", BACKTESTER_MAX_POSITION_SIZE: "5" } });
      const get = async (id: number) => (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data.find((o: any) => o.id === id);
      const placed = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 18001.75, size: 1, rationale: R });
      expect(placed.data, placed.text).toMatchObject({ success: true });
      s.setNow(S("2024-03-07T14:33:00Z") + 500);
      expect((await get(placed.data.orderId)).status, `tape ${tape}`).toBe(STATUS.open);
      expect((await s.call("modify_order", { accountId: 1, orderId: placed.data.orderId, size: 2 })).data).toMatchObject({ success: true });
      expect((await get(placed.data.orderId)).queueAhead).toBe(2);
      s.setNow(S("2024-03-07T14:35:30Z"));
      expect((await get(placed.data.orderId)).status, `tape ${tape}`).toBe(STATUS.open);
    }
  });
});

describe("a tape minute of more prints than MARK_STRIDE through the server: the bar rule, the run goes on", () => {
  it("100001 prints in 14:32: a cancel inside the minute works, a resting limit fills by the bar rule at the close (bar-close), no throw", async () => {
    const { builtStore, Z } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const { vi } = await import("vitest");
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const quote = (at: number): Array<[number, number, number, number]> => [[at, 0, 18001.75, 5], [at + 1, 1, 18002, 4]];
      const big = Z("2024-03-07T14:32:00Z");
      // 100001 one-lot sells at 18001.5, a tick through a buy limit at 18001.75, spread over the minute.
      const flood = Array.from({ length: 100001 }, (_, i) => [big + 2 + Math.floor((i * 57000) / 100001), 2, 18001.5, 1] as [number, number, number, number]);
      const l1 = [...quote(Z("2024-03-07T14:30:00Z")), [Z("2024-03-07T14:30:05Z"), 2, 18002, 1], ...quote(Z("2024-03-07T14:31:00Z")), [Z("2024-03-07T14:31:05Z"), 2, 18002, 1], ...quote(big), ...flood, ...quote(Z("2024-03-07T14:33:00Z")), [Z("2024-03-07T14:33:05Z"), 2, 18002, 1]] as Array<[number, number, number, number]>;
      const b = await builtStore({ "2024-03-07": { l1: l1.sort((x, y) => x[0] - y[0]) } }, ["202403", "202403"]);
      const s = await setup({ dir: b.dir, now: Z("2024-03-07T14:31:30Z"), env: { BACKTESTER_FILL_MODEL: "queue" } });
      const R = "setup:test fade, stop 20 ticks below, target 40 ticks, risk $10";
      const buy = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 18001.75, size: 1, rationale: R });
      const far = await s.call("place_order", { accountId: 1, contractId: "BT.MNQ.H24", side: "buy", type: "limit", limitPrice: 17950, size: 1, rationale: R });
      expect([buy.data?.success, far.data?.success], buy.text + far.text).toEqual([true, true]);
      const orders = async () => (await s.call("search_orders", { accountId: 1, startTimestamp: "2024-03-07T00:00:00Z" })).data;
      // The clock inside the big minute: the call settles nothing of it (no throw), and a cancel works.
      s.setNow(Z("2024-03-07T14:32:30Z"));
      const c = await s.call("cancel_order", { accountId: 1, orderId: far.data.orderId });
      expect(c.isError, c.text).toBeFalsy();
      const mid = await orders();
      expect(mid.find((o: any) => o.id === buy.data.orderId).status).toBe(1);
      expect(mid.find((o: any) => o.id === far.data.orderId).status).toBe(3);
      // At its close the minute settles by the bar rule: through by a tick; the bar opened at 18001.5, under the limit, so
      // filled at that open (the bar rule's restingFillPrice), stamped at the close.
      s.setNow(Z("2024-03-07T14:33:01Z"));
      const o = (await orders()).find((x: any) => x.id === buy.data.orderId);
      expect([o.status, o.filledPrice, o.fillModel, o.fillStamp, o.updateTimestamp]).toEqual([2, 18001.5, "through", "bar-close", "2024-03-07T14:33:00.000Z"]);
      expect(warn.mock.calls.some((x) => /has 100001 prints.*bar rule/.test(String(x[0])))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  }, 120000);
});
