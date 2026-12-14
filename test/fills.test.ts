import { describe, expect, it } from "vitest";
import {
  STATUS,
  applyFill,
  arrivalFillPrice,
  containingBar,
  fillOnArrival,
  exposureAfter,
  bracketPrice,
  closeBar,
  closePnl,
  feesFor,
  fillOrder,
  limitFillPrice,
  limitTriggered,
  marketFillPrice,
  onTick,
  openBar,
  stopFillPrice,
  stopTriggered,
  restingFillPrice,
  trailStep,
  type Book,
  type FillSpec,
  type Ids,
  type SimOrder,
} from "../src/fills.js";

// MNQ: tick 0.25, $0.50 per tick; micro fee $0.37 per side; 1 tick of slippage.
const MNQ: FillSpec = { tickSize: 0.25, tickValue: 0.5, feePerSide: 0.37, slippageTicks: 1 };
const T = Date.parse("2024-03-05T15:00:00Z");
const M = 60000;
const bar = (o: number, h: number, l: number, c: number, t = T) => ({ t, o, h, l, c });

function ids(): Ids {
  let o = 100;
  let p = 1;
  return { order: () => o++, position: () => p++ };
}

function order(p: Partial<SimOrder>): SimOrder {
  return {
    id: 1, side: 0, type: 2, size: 1, limitPrice: null, stopPrice: null, trailDistance: null, status: STATUS.open,
    placedAt: T, activeFrom: T, updatedAt: T, role: "order", parentId: null, stopLossBracket: null, takeProfitBracket: null,
    fillVolume: 0, filledPrice: null, customTag: null, ...p,
  };
}

const emptyBook = (orders: SimOrder[] = []): Book => ({ orders, position: { id: null, net: 0, averagePrice: 0, openedAt: null } });

describe("price rules (sim-broker.js)", () => {
  it("market: next bar's open plus slippage in the order's direction (fillAtOpen)", () => {
    expect(marketFillPrice(20000, 0, MNQ)).toBe(20000.25);
    expect(marketFillPrice(20000, 1, MNQ)).toBe(19999.75);
    expect(marketFillPrice(20000, 0, { ...MNQ, slippageTicks: 0 })).toBe(20000);
  });

  it("stop: the stop less slippage, or the open when the bar gapped through (onBar)", () => {
    expect(stopTriggered(bar(100, 101, 98.75, 99), 1, 99)).toBe(true);
    expect(stopTriggered(bar(100, 101, 99.25, 99.5), 1, 99)).toBe(false);
    expect(stopFillPrice(bar(100, 101, 98, 99), 1, 99, MNQ)).toBe(98.75);
    expect(stopFillPrice(bar(97, 98, 96, 97), 1, 99, MNQ)).toBe(96.75); // gap down through a sell stop
    expect(stopTriggered(bar(100, 101.25, 99, 101), 0, 101)).toBe(true);
    expect(stopFillPrice(bar(100, 102, 99, 101), 0, 101, MNQ)).toBe(101.25);
    expect(stopFillPrice(bar(103, 104, 102, 103), 0, 101, MNQ)).toBe(103.25); // gap up through a buy stop
  });

  it("limit: the limit or a better open, no slippage (onBar)", () => {
    expect(limitTriggered(bar(100, 101, 99, 100), 1, 101)).toBe(true);
    expect(limitTriggered(bar(100, 100.75, 99, 100), 1, 101)).toBe(false);
    expect(limitFillPrice(bar(100, 101, 99, 100), 1, 101)).toBe(101);
    expect(limitFillPrice(bar(102, 103, 101.5, 102), 1, 101)).toBe(102); // gapped past the target: the better open
    expect(limitTriggered(bar(100, 101, 99, 100), 0, 99)).toBe(true);
    expect(limitFillPrice(bar(98, 99, 97, 98), 0, 99)).toBe(98);
  });

  it("brackets sit ticks from the fill, slippage included (fillAtOpen)", () => {
    expect(bracketPrice(20000.25, 0, 20, "sl", 0.25)).toBe(19995.25);
    expect(bracketPrice(20000.25, 0, 40, "tp", 0.25)).toBe(20010.25);
    expect(bracketPrice(19999.75, 1, 20, "sl", 0.25)).toBe(20004.75);
    expect(bracketPrice(19999.75, 1, -40, "tp", 0.25)).toBe(19989.75); // signed ticks read as a distance
  });

  it("P&L in ticks x tick value x size; fees per side per contract (exit)", () => {
    expect(closePnl(1, 20000.25, 20010.25, 1, MNQ)).toBe(20); // 40 ticks x $0.50
    expect(closePnl(-2, 20000, 20005, 2, MNQ)).toBe(-20); // short 2, 20 ticks against: 2 x 20 x $0.50
    expect(closePnl(1, 2045.1, 2044.9, 1, { ...MNQ, tickSize: 0.1, tickValue: 1 })).toBe(-2); // MGC, no float noise
    expect(feesFor(2, MNQ)).toBe(0.74);
    expect(onTick(2045.1 - 0.2, 0.1)).toBe(2044.9);
  });
});

describe("positions", () => {
  it("adds at the average price, realizes on reduce, and reverses through flat", () => {
    const pos = { id: null, net: 0, averagePrice: 0, openedAt: null } as Book["position"];
    const i = ids();
    expect(applyFill(pos, 0, 1, 100, T, MNQ, i)).toBeNull();
    expect(applyFill(pos, 0, 1, 101, T + M, MNQ, i)).toBeNull();
    expect(pos).toMatchObject({ id: 1, net: 2, averagePrice: 100.5, openedAt: T });
    expect(applyFill(pos, 1, 1, 102, T + 2 * M, MNQ, i)).toBe(3); // 6 ticks x $0.50
    expect(applyFill(pos, 1, 3, 99, T + 3 * M, MNQ, i)).toBe(-3); // closes 1 (-6 ticks), then short 2
    expect(pos).toMatchObject({ id: 2, net: -2, averagePrice: 99, openedAt: T + 3 * M });
    expect(applyFill(pos, 0, 2, 99, T + 4 * M, MNQ, i)).toBe(0);
    expect(pos).toMatchObject({ id: null, net: 0, openedAt: null });
  });
});

describe("bars", () => {
  it("fills a market order at the open of the first bar starting at or after it was placed", () => {
    const early = order({ id: 1, placedAt: T - 30000 });
    const late = order({ id: 2, placedAt: T + 30000 });
    const book = emptyBook([early, late]);
    const fills = openBar(book, bar(100, 101, 99, 100), MNQ, ids());
    expect(fills).toEqual([{ orderId: 1, side: 0, size: 1, price: 100.25, time: T, profitAndLoss: null, fees: 0.37 }]);
    expect(late.status).toBe(STATUS.open);
    expect(openBar(book, bar(101, 101, 101, 101, T + M), MNQ, ids())[0]).toMatchObject({ orderId: 2, price: 101.25, time: T + M });
  });

  it("checks a market entry's bracket on its fill bar; a bar touching both fills the stop (onBar)", () => {
    const entry = order({ stopLossBracket: { ticks: 8, type: 4 }, takeProfitBracket: { ticks: 8, type: 1 } });
    const book = emptyBook([entry]);
    const i = ids();
    const b = bar(100, 103, 97, 100);
    openBar(book, b, MNQ, i); // long 1 @ 100.25: stop 98.25, target 102.25
    const [sl, tp] = book.orders.slice(1);
    expect([sl.stopPrice, tp.limitPrice, sl.side, tp.side]).toEqual([98.25, 102.25, 1, 1]);
    const fills = closeBar(book, b, MNQ, i);
    expect(fills).toEqual([{ orderId: sl.id, side: 1, size: 1, price: 98, time: T + M, profitAndLoss: -4.5, fees: 0.37 }]);
    expect(tp.status).toBe(STATUS.cancelled);
    expect(book.position.net).toBe(0);
  });

  it("fills a target at the limit and cancels the stop (OCO)", () => {
    const book = emptyBook([order({ stopLossBracket: { ticks: 8, type: 4 }, takeProfitBracket: { ticks: 8, type: 1 } })]);
    const i = ids();
    openBar(book, bar(100, 100, 100, 100), MNQ, i);
    closeBar(book, bar(100, 100, 100, 100), MNQ, i);
    const fills = closeBar(book, bar(101, 103, 100.5, 102, T + M), MNQ, i);
    expect(fills).toMatchObject([{ price: 102.25, profitAndLoss: 4 }]);
    expect(book.orders[1].status).toBe(STATUS.cancelled);
  });

  it("only checks resting orders on bars that open at or after they were placed", () => {
    const stop = order({ id: 5, type: 4, side: 1, stopPrice: 99, activeFrom: T + 30000 });
    const book = emptyBook([stop]);
    book.position = { id: 1, net: 1, averagePrice: 100, openedAt: T - M };
    expect(closeBar(book, bar(100, 100, 98, 99), MNQ, ids())).toEqual([]);
    expect(closeBar(book, bar(99.5, 99.5, 98.5, 99, T + M), MNQ, ids())).toMatchObject([{ orderId: 5, price: 98.75 }]);
  });

  it("checks a limit entry's stop leg on the same bar (pessimistic)", () => {
    const entry = order({ type: 1, limitPrice: 99, stopLossBracket: { ticks: 4, type: 4 }, takeProfitBracket: { ticks: 4, type: 1 } });
    const book = emptyBook([entry]);
    const fills = closeBar(book, bar(100, 101, 97, 98), MNQ, ids());
    // Entry at 99; stop 98 hit in the same bar at 98 less a tick; the target (100) waits for the next bar.
    expect(fills.map((f) => [f.side, f.price, f.profitAndLoss])).toEqual([[0, 99, null], [1, 97.75, -2.5]]);
    expect(book.position.net).toBe(0);
  });

  it("a bracket leg never opens a position and closes no more than is open", () => {
    const book = emptyBook();
    const i = ids();
    const entry = order({ id: 1, size: 2, stopLossBracket: { ticks: 4, type: 4 } });
    book.orders.push(entry);
    openBar(book, bar(100, 100, 100, 100), MNQ, i);
    const leg = book.orders[1];
    applyFill(book.position, 1, 1, 100, T, MNQ, i); // scaled out 1 by hand
    const { fill } = fillOrder(book, leg, 99, T + M, MNQ, i);
    expect(fill?.size).toBe(1);
    expect(book.position.net).toBe(0);
    const orphan = order({ id: 9, role: "sl", parentId: 3, side: 1, type: 4, stopPrice: 90 });
    book.orders.push(orphan);
    expect(fillOrder(book, orphan, 90, T + 2 * M, MNQ, i).fill).toBeNull();
    expect(orphan.status).toBe(STATUS.cancelled);
  });

  it("cancels every bracket leg once the position is flat, but leaves the client's own orders", () => {
    const book = emptyBook([order({ stopLossBracket: { ticks: 40, type: 4 }, takeProfitBracket: { ticks: 40, type: 1 } })]);
    const i = ids();
    openBar(book, bar(100, 100, 100, 100), MNQ, i);
    const own = order({ id: 50, type: 4, side: 1, stopPrice: 50 });
    const close = order({ id: 51, side: 1, placedAt: T + M });
    book.orders.push(own, close);
    openBar(book, bar(100, 100, 100, 100, T + M), MNQ, i);
    expect(book.orders.filter((o) => o.role !== "order").every((o) => o.status === STATUS.cancelled)).toBe(true);
    expect(own.status).toBe(STATUS.open);
  });

  it("ratchets a trailing stop after each bar, never loosening", () => {
    const o = order({ type: 5, side: 1, stopPrice: 98, trailDistance: 2 });
    trailStep(o, bar(100, 101, 99, 100), 0.25, T + M);
    expect(o.stopPrice).toBe(99);
    trailStep(o, bar(100, 100.5, 99, 100), 0.25, T + 2 * M);
    expect(o.stopPrice).toBe(99);
    const buy = order({ type: 5, side: 0, stopPrice: 102, trailDistance: 2 });
    trailStep(buy, bar(100, 101, 99.5, 100), 0.25, T + M);
    expect(buy.stopPrice).toBe(101.5);
    const plain = order({ type: 4, side: 1, stopPrice: 98 });
    trailStep(plain, bar(100, 110, 99, 100), 0.25, T + M);
    expect(plain.stopPrice).toBe(98);
  });

  it("a trailing stop triggers like a stop", () => {
    const book = emptyBook([order({ id: 7, type: 5, side: 1, stopPrice: 99, trailDistance: 1 })]);
    book.position = { id: 1, net: 1, averagePrice: 100, openedAt: T - M };
    expect(closeBar(book, bar(100, 100, 98.5, 99), MNQ, ids())).toMatchObject([{ orderId: 7, price: 98.75, profitAndLoss: -2.5 }]);
  });

  it("fills stops before limits on a bar that touches both, whatever their order ids", () => {
    const target = order({ id: 1, type: 1, side: 1, limitPrice: 102 });
    const stop = order({ id: 2, type: 4, side: 1, stopPrice: 98 });
    const book = emptyBook([target, stop]);
    book.position = { id: 1, net: 1, averagePrice: 100, openedAt: T - M };
    const fills = closeBar(book, bar(100, 103, 97, 100), MNQ, ids());
    expect(fills[0]).toMatchObject({ orderId: 2, price: 97.75 });
    // The client's own target is not a bracket leg: it then fills too and opens a short, as at a real broker.
    expect(fills[1]).toMatchObject({ orderId: 1, price: 102 });
  });

  it("a close order only reduces: cancelled once a stop has flattened the position", () => {
    const book = emptyBook([order({ stopLossBracket: { ticks: 4, type: 4 } })]);
    const i = ids();
    openBar(book, bar(100, 100, 100, 100), MNQ, i);
    const close = order({ id: 60, side: 1, role: "close", placedAt: T + 30000 });
    book.orders.push(close);
    closeBar(book, bar(100, 100, 98, 99), MNQ, i); // the stop (99.25) fills
    expect(openBar(book, bar(99, 99, 99, 99, T + M), MNQ, i)).toEqual([]);
    expect(close.status).toBe(STATUS.cancelled);
    expect(book.position.net).toBe(0);
  });

  it("cancels the old position's legs when a fill reverses it through flat", () => {
    const book = emptyBook([order({ stopLossBracket: { ticks: 20, type: 4 } })]);
    const i = ids();
    openBar(book, bar(100, 100, 100, 100), MNQ, i);
    book.orders.push(order({ id: 70, side: 1, size: 2, placedAt: T + M }));
    openBar(book, bar(101, 101, 101, 101, T + M), MNQ, i);
    expect(book.position.net).toBe(-1);
    expect(book.orders.filter((o) => o.status === STATUS.open)).toEqual([]);
  });

  it("snaps a limit fill to the tick when the bar's open carries float noise", () => {
    const o = order({ type: 1, side: 1, limitPrice: 2158.2 });
    expect(restingFillPrice(o, bar(2158.3000000000006, 2158.5, 2158.1, 2158.4), { ...MNQ, tickSize: 0.1 })).toBe(2158.3);
  });

  it("creates no bracket legs for an order that flattens the position", () => {
    const book = emptyBook();
    book.position = { id: 1, net: 1, averagePrice: 100, openedAt: T - M };
    const { legs } = fillOrder(book, order({ side: 1, stopLossBracket: { ticks: 4, type: 4 } }), 101, T, MNQ, ids());
    expect(legs).toEqual([]);
    expect(book.orders).toEqual([]);
  });

  it("asks the guard before a client order's fill and rejects it whole; legs and closes never ask", () => {
    const book = emptyBook([order({ id: 1, side: 0, size: 2 })]);
    const asked: number[] = [];
    const hooks = { guard: (o: SimOrder) => (asked.push(o.id), "no"), onFill: () => {} };
    expect(openBar(book, bar(100, 100, 100, 100), MNQ, ids(), hooks)).toEqual([]);
    expect(book.orders[0]).toMatchObject({ status: STATUS.rejected, rejectReason: "no" });
    book.position = { id: 1, net: 1, averagePrice: 100, openedAt: T - M };
    const leg = order({ id: 2, role: "sl", parentId: 9, side: 1, type: 4, stopPrice: 99 });
    book.orders.push(leg);
    expect(closeBar(book, bar(100, 100, 98, 99, T + M), MNQ, ids(), hooks)).toHaveLength(1);
    expect(asked).toEqual([1]);
  });

  it("a close_position order flattens whatever the position is when it fills", () => {
    const book = emptyBook([order({ id: 1, side: 0, size: 2, placedAt: T }), order({ id: 2, side: 0, size: 1, role: "close", flatten: true })]);
    book.position = { id: 1, net: -1, averagePrice: 100, openedAt: T - M };
    openBar(book, bar(100, 100, 100, 100), MNQ, ids()); // the buy 2 reverses to long 1, then the close sells 1
    expect(book.position.net).toBe(0);
    expect(book.orders[1]).toMatchObject({ status: STATUS.filled, side: 1, fillVolume: 1 });
  });

  it("says whether a fill opens exposure", () => {
    expect(exposureAfter(1, 1, 1)).toEqual({ after: 0, opens: false });
    expect(exposureAfter(1, 1, 2)).toEqual({ after: -1, opens: true });
    expect(exposureAfter(0, 0, 1)).toEqual({ after: 1, opens: true });
    expect(exposureAfter(-2, 0, 1)).toEqual({ after: -1, opens: false });
  });
});

describe("fills on arrival (marketFill now)", () => {
  it("containingBar: the bar whose open is at or before the moment and whose close is after it", () => {
    const t = [T, T + M, T + 3 * M]; // no bar at T+2M
    expect(containingBar(t, 3, T)).toBe(0);
    expect(containingBar(t, 3, T + 59999)).toBe(0);
    expect(containingBar(t, 3, T + M)).toBe(1);
    expect(containingBar(t, 3, T + 2 * M + 30000)).toBe(-1); // a minute without a bar
    expect(containingBar(t, 3, T - 1)).toBe(-1);
    expect(containingBar(t, 3, T + 4 * M)).toBe(-1); // after the last bar's close
    expect(containingBar([], 0, T)).toBe(-1);
  });

  it("arrivalFillPrice: market at the open plus slippage against the order; join only when marketable; never limits or stops", () => {
    expect(arrivalFillPrice({ type: 2, side: 0, limitPrice: null }, 20000, MNQ)).toBe(20000.25);
    expect(arrivalFillPrice({ type: 2, side: 1, limitPrice: null }, 20000, MNQ)).toBe(19999.75);
    expect(arrivalFillPrice({ type: 2, side: 1, limitPrice: null }, 20000, { ...MNQ, slippageTicks: 3 })).toBe(19999.25);
    expect(arrivalFillPrice({ type: 6, side: 0, limitPrice: 20000 }, 19999, MNQ)).toBe(19999); // buy joining above the market: the better open
    expect(arrivalFillPrice({ type: 6, side: 0, limitPrice: 20000 }, 20000, MNQ)).toBe(20000); // at the market: touch fills
    expect(arrivalFillPrice({ type: 6, side: 0, limitPrice: 20000 }, 20000.25, MNQ)).toBeNull(); // below the market: rests
    expect(arrivalFillPrice({ type: 7, side: 1, limitPrice: 20000 }, 20001, MNQ)).toBe(20001);
    expect(arrivalFillPrice({ type: 7, side: 1, limitPrice: 20000 }, 19999.75, MNQ)).toBeNull();
    expect(arrivalFillPrice({ type: 1, side: 0, limitPrice: 20010 }, 20000, MNQ)).toBeNull(); // a plain limit rests even if marketable
    expect(arrivalFillPrice({ type: 4, side: 0, limitPrice: null }, 20000, MNQ)).toBeNull();
  });

  it("fillOnArrival: stamped at the moment; its legs are checked from the next bar, not on the rest of the containing bar", () => {
    const moment = T + 30000;
    const o = order({ placedAt: moment, activeFrom: moment, stopLossBracket: { ticks: 8, type: 4 }, takeProfitBracket: { ticks: 8, type: 1 } });
    const book = emptyBook([o]);
    const fill = fillOnArrival(book, o, 20000, moment, MNQ, ids());
    expect(fill).toMatchObject({ price: 20000.25, time: moment, profitAndLoss: null });
    expect(book.orders.filter((x) => x.role !== "order").map((x) => [x.role, x.stopPrice ?? x.limitPrice, x.activeFrom])).toEqual([["sl", 19998.25], ["tp", 20002.25]].map(([r, p]) => [r, p, moment]));
    // The containing bar reaches both legs: nothing fills on it (its range may come before the fill).
    expect(closeBar(book, bar(20000, 20010, 19990, 20000), MNQ, ids())).toEqual([]);
    expect(book.position.net).toBe(1);
    // The next bar takes the stop.
    expect(closeBar(book, bar(20000, 20000, 19998, 19998, T + M), MNQ, ids())).toMatchObject([{ price: 19998, time: T + 2 * M }]);
    // A stop order doesn't fill on arrival.
    const s = order({ type: 4, stopPrice: 19990 });
    expect(fillOnArrival(emptyBook([s]), s, 20000, moment, MNQ, ids())).toBeNull();
    expect(s.status).toBe(STATUS.open);
  });
});

describe("the tape's print mark (minute x MARK_STRIDE + index) never collides", () => {
  // A minute of more prints than the stride can't be marked without colliding with the next minute's marks: it settles by
  // the bar rule instead (stamped at the bar's close, marked "bar-close"), with a warning; the run goes on.
  const minute = Date.parse("2024-03-07T14:32:00Z");
  const prints = (n: number, price = 18000) => ({ t: new Float64Array(n).fill(minute + 1), price: new Float64Array(n).fill(price), size: new Float64Array(n).fill(1), side: new Int8Array(n).fill(1) });
  const spec = { tickSize: 0.25, tickValue: 0.5, slippageTicks: 0, feePerSide: 0 } as any;
  const ids = () => { let n = 100; return { order: () => n++, position: () => 1 } as any; };
  const limit = (id: number, limitPrice: number) => ({ id, side: 0, type: 1, size: 1, limitPrice, stopPrice: null, trailDistance: null, status: 1, placedAt: minute - 60000, activeFrom: minute - 60000, updatedAt: minute - 60000, role: "order", parentId: null, stopLossBracket: null, takeProfitBracket: null, fillVolume: 0, filledPrice: null, customTag: null } as any);
  const book = () => ({ orders: [limit(1, 18000.5), limit(2, 17990)], position: { id: null, net: 0, averagePrice: 0, openedAt: null } } as any);
  const q = (marks: number[]) => ({ tickSize: 0.25, volumeAt: () => 0, cursor: { get: () => -Infinity, set: (m: number) => { marks.push(m); } } } as any);
  const bar = { t: minute, o: 18001, h: 18002, l: 18000, c: 18001 };

  it("up to the stride, the minute settles on its prints", async () => {
    const { settleTape, MARK_STRIDE } = await import("../src/fills.js");
    expect(MARK_STRIDE).toBe(1e5);
    const b = book();
    const fills = settleTape(b, minute, Infinity, spec, ids(), {}, true, q([]), prints(MARK_STRIDE), bar);
    expect([fills.length, b.orders[0].fillStamp, b.orders[0].updatedAt]).toEqual([1, "trade", minute + 1]);
  });

  it("past it: no throw; the bar rule settles the whole minute, stamped at its close and marked bar-close, with one warning; the cursor never moves", async () => {
    const { settleTape, closeBar, MARK_STRIDE } = await import("../src/fills.js");
    const { vi } = await import("vitest");
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const marks: number[] = [];
      const b = book();
      const fills = settleTape(b, minute, Infinity, spec, ids(), {}, true, q(marks), prints(MARK_STRIDE + 1), bar);
      // The bar's low 18000 is a tick through the 18000.5 buy limit: filled at its price at the bar's close; 17990 rests.
      expect(fills.map((x: any) => [x.price, x.time])).toEqual([[18000.5, minute + 60000]]);
      expect([b.orders[0].status, b.orders[0].fillStamp, b.orders[1].status, marks]).toEqual([2, "bar-close", 1, []]);
      // The same through closeBar (the minute's close), and the same result again: deterministic.
      const b2 = book();
      const fills2 = closeBar(b2, bar, spec, ids(), {}, true, { ...q([]), printsIn: () => prints(MARK_STRIDE + 1) });
      expect(fills2).toEqual(fills);
      expect(b2.orders.map((o: any) => [o.status, o.fillStamp])).toEqual(b.orders.map((o: any) => [o.status, o.fillStamp]));
      // Settled to a clock inside the minute (no bar yet): nothing settles; the close does it by the bar rule.
      const b3 = book();
      expect(settleTape(b3, minute, minute + 30000, spec, ids(), {}, true, q(marks), prints(MARK_STRIDE + 1))).toEqual([]);
      expect(b3.orders.map((o: any) => o.status)).toEqual([1, 1]);
      const said = warn.mock.calls.map((c) => String(c[0])).filter((x) => /more than 100000 prints/.test(x));
      expect(said.length).toBe(1);
      expect(said[0]).toMatch(/2024-03-07T14:32:00.000Z has 100001 prints.*bar rule/);
      // Only a stop is named when it survives: the 17990 limit left open is not.
      expect(warn.mock.calls.some((c) => /order 2 .*survived/.test(String(c[0])))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("an over-stride minute names the stops at risk: made live inside it, at a price inside its bar", () => {
  it("only a stop whose activeFrom falls inside the minute and whose price lies within the bar's range is named", async () => {
    const { settleTape, MARK_STRIDE } = await import("../src/fills.js");
    const { vi } = await import("vitest");
    const minute = Date.parse("2024-03-08T14:40:00Z");
    const n = MARK_STRIDE + 1;
    const p = { t: new Float64Array(n).fill(minute + 1), price: new Float64Array(n).fill(18000), size: new Float64Array(n).fill(1), side: new Int8Array(n).fill(1) };
    const spec = { tickSize: 0.25, tickValue: 0.5, slippageTicks: 0, feePerSide: 0 } as any;
    const ids = { order: () => 500, position: () => 1 } as any;
    const stop = (id: number, stopPrice: number, activeFrom: number, extra: Record<string, unknown> = {}) => ({ id, side: 1, type: 4, size: 1, limitPrice: null, stopPrice, trailDistance: null, status: 1, placedAt: activeFrom, activeFrom, updatedAt: activeFrom, role: "order", parentId: null, stopLossBracket: null, takeProfitBracket: null, fillVolume: 0, filledPrice: null, customTag: null, ...extra } as any);
    const book = {
      orders: [
        stop(41, 18001, minute + 30000), // live mid-minute, inside 18000-18002: the bar rule never reads it; at risk
        stop(42, 17990, minute + 30000), // live mid-minute, outside the range: not at risk
        stop(43, 18001, minute + 90000), // live only from the next minute: not this minute's
        stop(44, 17990, minute - 60000, { type: 5, trailDistance: 1 }), // older; the bar's trail moves it to 18001: not made in the minute
        stop(45, 18000.5, minute - 60000), // older, inside the range: the bar rule fills it
      ],
      position: { id: null, net: 0, averagePrice: 0, openedAt: null },
    } as any;
    const q = { tickSize: 0.25, volumeAt: () => 0, cursor: { get: () => -Infinity, set: () => {} } } as any;
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      settleTape(book, minute, Infinity, spec, ids, {}, true, q, p, { t: minute, o: 18001, h: 18002, l: 18000, c: 18001 });
      expect(book.orders.map((o: any) => [o.id, o.status, o.stopPrice])).toEqual([[41, 1, 18001], [42, 1, 17990], [43, 1, 18001], [44, 1, 18001], [45, 2, 18000.5]]);
      const named = warn.mock.calls.map((c) => String(c[0])).filter((x) => /survived the over-stride minute/.test(x));
      expect(named.length).toBe(1);
      expect(named[0]).toMatch(/order 41 \(stop 18001\) survived the over-stride minute at 2024-03-08T14:40:00.000Z/);
    } finally {
      warn.mockRestore();
    }
  });
});
