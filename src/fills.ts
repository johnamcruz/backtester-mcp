/**
 * The fill engine: pure functions over one contract's book (its orders and
 * net position) and one 1-minute bar at a time. No I/O and no clock: the
 * exchange (client.ts) feeds it bars in time order.
 *
 * Ported from the futures-trading-harness simulated broker,
 * scripts/lib/backtest/sim-broker.js (`createSimBroker`, on the harness's main;
 * the fill model its backtester scripts/lib/backtest/engine.js drives),
 * cited by function as sim-broker.js#<function>, so a replay through this
 * server fills the way a backtest does:
 *
 *   - market orders fill at a 1-minute bar's open plus slippage
 *     (sim-broker.js#fillAtOpen), in the order's direction. Which bar is a
 *     run setting (config.ts marketFill): by default the bar containing the
 *     replay moment the order is placed at, filled at once and stamped at that
 *     moment, as a live market order fills within seconds (fillOnArrival;
 *     its open is the last price known then: nothing of the bar's high, low or
 *     close is read). When the moment is a bar's open (the harness backtester
 *     decides at bar boundaries) that is the sim-broker's bar, price and time.
 *     Its bracket legs (and any order placed then) are checked from the first
 *     bar opening at or after the moment: never on the rest of the containing
 *     bar, whose range may hold prices from before the fill.
 *     The other setting, "next-bar", is the rule runs were created with before:
 *     the next bar opening at or after the order (openBar);
 *   - stops fill at the stop price less slippage, or at the bar's open when
 *     the bar gapped through it (sim-broker.js#onBar);
 *   - limits (targets) fill at the limit price, or at a better open
 *     (sim-broker.js#onBar), without slippage;
 *   - a bar that touches both a stop and a limit fills the stop first
 *     (sim-broker.js#onBar: "a bar reaching both stop and target is a loss");
 *   - bracket legs sit a number of ticks from the entry's fill price,
 *     slippage included (sim-broker.js#fillAtOpen: the stop keeps the order's
 *     distance from the fill), and are checked on the fill bar itself;
 *   - P&L is ticks x tick value x size, ticks rounded to 1e-6, fees per side
 *     per contract (sim-broker.js#exit charges both sides at the close; here
 *     each fill carries its own side);
 *   - prices on the tick grid without float noise (sim-broker.js#onTick).
 *
 * Trailing (scripts/lib/trading/trail.js) is not ported: the harness runner
 * trails its stops with modify_order. A broker-side `trailing_stop` order is
 * supported as a simple ratchet (see trailStep).
 */

import { ORDER_TYPES } from "./enums.js";

export const MINUTE = 60000;
/**
 * A tape print's mark: minute number x MARK_STRIDE + its index in the minute. A minute of more prints can't be marked
 * without colliding with the next minute's marks: it settles by the bar rule instead (overStride).
 */
export const MARK_STRIDE = 1e5;

const warnedMinutes = new Set<number>();
/**
 * Whether the minute's prints are more than MARK_STRIDE: then the minute settles by the bar rule (closeByBar: stamped at
 * the bar's close, marked "bar-close"), never on its prints, and a warning is logged once per minute. Deterministic: the
 * same minute always settles the same way; the run goes on, and cancels and flattens work as on any bar-rule minute.
 */
function overStride(minute: number, n: number): boolean {
  if (n <= MARK_STRIDE) return false;
  if (!warnedMinutes.has(minute)) {
    warnedMinutes.add(minute);
    process.stderr.write(`[backtester-fills] the tape's minute at ${new Date(minute).toISOString()} has ${n} prints, more than ${MARK_STRIDE} prints: its print marks would collide, so it settles by the bar rule (fillStamp bar-close)\n`);
  }
  return true;
}
export const STATUS = { open: 1, filled: 2, cancelled: 3, rejected: 5 } as const;

export type Side = 0 | 1; // 0 buy, 1 sell (interface enum)

export interface BracketSpec {
  ticks: number;
  /** Order type code of the leg (4 stop, 1 limit, 5 trailing stop). */
  type: number;
}

export interface SimOrder {
  id: number;
  side: Side;
  type: number;
  size: number;
  limitPrice: number | null;
  stopPrice: number | null;
  /** Trailing stops: the trail distance in price (search_orders shows it as trailPrice). */
  trailDistance: number | null;
  status: number;
  /** When it was placed (ms). Market orders fill at the open of the first bar starting at or after it. */
  placedAt: number;
  /** First bar (by open time) the order is checked against. */
  activeFrom: number;
  updatedAt: number;
  /**
   * "order" is any order the client placed; "sl"/"tp" are bracket legs of
   * `parentId`; "close" is a close_position/partial_close_position market
   * order. Legs and closes only reduce the position.
   */
  role: "order" | "sl" | "tp" | "close";
  parentId: number | null;
  stopLossBracket: BracketSpec | null;
  takeProfitBracket: BracketSpec | null;
  fillVolume: number;
  filledPrice: number | null;
  customTag: string | null;
  /** close_position: flattens whatever the position is when it fills (side and size set then). */
  flatten?: boolean;
  /**
   * close_position that answered `still_open` (it waits for the next bar): the orders working when it
   * was sent, cancelled when it fills and leaves the contract flat (projectx-mcp's post-flat cancel).
   */
  cancelOnFlat?: number[];
  /** Why the broker rejected it at fill time (status rejected). */
  rejectReason?: string | null;
  /**
   * BACKTESTER_FILL_MODEL "queue", a resting limit: the size resting at its price and side ahead of it when it was
   * placed (or its limit last modified), from the order book; null when the book didn't show the price (unknown: only a
   * trade through the price fills it). Absent on an order placed under "touch" or by the server (a bracket leg).
   */
  queueAhead?: number | null;
  /** The volume traded at its price in the minutes it was live and reached ("queue"): it fills once this reaches queueAhead + size (queueDone). */
  queueTraded?: number;
  /** The last minute (bar open, ms) whose volume queueTraded counts: a minute is counted once, however often it is settled. */
  queueMinute?: number;
  /** How a resting limit filled under "queue": "through" (traded through by a tick) or "queue" (the queue ahead was traded). */
  fillModel?: "through" | "queue";
  /** Under "queue", how its fill was timed: "trade" (at the print that filled it, from the tape) or "bar-close" (no tape). */
  fillStamp?: "trade" | "bar-close";
  /** Under "queue" on the tape: the last print counted into queueTraded (the minute number since the epoch x MARK_STRIDE + its index in the minute: exact in a double). */
  queueMark?: number;
}

export interface SimPosition {
  id: number | null;
  /** Signed net size: +long, -short. */
  net: number;
  averagePrice: number;
  openedAt: number | null;
}

export interface SimFill {
  orderId: number;
  side: Side;
  size: number;
  price: number;
  time: number;
  /** Realized P&L of the part that closed; null when the fill only opened or added. */
  profitAndLoss: number | null;
  fees: number;
}

export interface Book {
  orders: SimOrder[];
  position: SimPosition;
}

export interface FillSpec {
  tickSize: number;
  tickValue: number;
  feePerSide: number;
  slippageTicks: number;
}

/**
 * Server-side limits, enforced at fill time as a real broker does: `guard`
 * is asked before any fill of a client order (never a bracket leg or a close)
 * and returns why it must be rejected, or null; `onFill` sees every fill as
 * it happens (so the guard can count fills made earlier in the same bar).
 */
export interface Hooks {
  guard?(o: SimOrder, size: number, pos: SimPosition, time: number): string | null;
  onFill?(fill: SimFill): void;
  /**
   * Exits first across contracts: when set, openBar/closeBar walk the book in its normal order
   * and stop at the first client order whose fill would open exposure (it and everything after
   * it stay as they are), so the caller can run every contract's leading reducing fills of a
   * moment first, then call again without it to continue each book from there in normal order.
   */
  deferOpening?: boolean;
}

/** The net position after a fill, and whether it opens exposure (grows |net| or goes through flat). */
export function exposureAfter(net: number, side: Side, size: number): { after: number; opens: boolean } {
  const after = net + sideSign(side) * size;
  const crosses = net !== 0 && after !== 0 && Math.sign(after) !== Math.sign(net);
  return { after, opens: Math.abs(after) > Math.abs(net) || crosses };
}

export interface Ids {
  order(): number;
  position(): number;
}

export interface BarOHLC {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

const round2 = (x: number) => Math.round(x * 100) / 100 + 0; // + 0: no -0

/** A price on the tick grid, free of float noise. sim-broker.js#onTick */
export const onTick = (x: number, tick: number) => Math.round(Math.round(x / tick) * tick * 1e9) / 1e9;

export const isOnTick = (x: number, tick: number) => Math.abs(x / tick - Math.round(x / tick)) < 1e-6;

/** +1 for a buy, -1 for a sell. */
export const sideSign = (side: Side) => (side === 0 ? 1 : -1);

export const isStopType = (type: number) => type === ORDER_TYPES.stop || type === ORDER_TYPES.trailing_stop;
export const isLimitType = (type: number) =>
  type === ORDER_TYPES.limit || type === ORDER_TYPES.join_bid || type === ORDER_TYPES.join_ask;

/** Market fill: the bar's open plus slippage in the order's direction. sim-broker.js#fillAtOpen */
export function marketFillPrice(open: number, side: Side, spec: FillSpec): number {
  return onTick(open + sideSign(side) * spec.slippageTicks * spec.tickSize, spec.tickSize);
}

/**
 * The bar containing `time` (its open at or before `time`, `time` before its close): the bar whose
 * open is the last price known at `time`. Its index in `t` (open times, ascending), or -1.
 */
export function containingBar(t: ArrayLike<number>, length: number, time: number): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= time) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  return i >= 0 && time < t[i] + MINUTE ? i : -1;
}

/**
 * The price an order fills at when it arrives at a replay moment whose containing bar opened at
 * `open` (marketFill "now"), or null when it doesn't fill on arrival. Only that open is read, never
 * the bar's high, low or close, which may come after the moment.
 *   - market: the open plus slippage in the order's direction (sim-broker.js#fillAtOpen);
 *   - join_bid / join_ask: only when marketable at that price (a buy joining at or above it, a sell
 *     at or below it): the limit or the better open, without slippage (sim-broker.js#onBar's limit
 *     rule, applied to the price known at the moment). Otherwise they rest like any limit.
 * Plain limits and stops never fill on arrival: they rest until a later bar trades through them.
 */
export function arrivalFillPrice(o: Pick<SimOrder, "type" | "side" | "limitPrice">, open: number, spec: FillSpec): number | null {
  if (o.type === ORDER_TYPES.market) return marketFillPrice(open, o.side, spec);
  if ((o.type === ORDER_TYPES.join_bid || o.type === ORDER_TYPES.join_ask) && o.limitPrice !== null) {
    const marketable = o.side === 0 ? open <= o.limitPrice : open >= o.limitPrice;
    return marketable ? onTick(limitFillPrice({ t: 0, o: open, h: open, l: open, c: open }, o.side, o.limitPrice), spec.tickSize) : null;
  }
  return null;
}

/** A buy stop triggers when the high reaches it; a sell stop when the low does. sim-broker.js#onBar */
export function stopTriggered(bar: BarOHLC, side: Side, stop: number): boolean {
  return side === 0 ? bar.h >= stop : bar.l <= stop;
}

/** Stop fill: the stop, or the open when the bar gapped through it, less slippage. sim-broker.js#onBar */
export function stopFillPrice(bar: BarOHLC, side: Side, stop: number, spec: FillSpec): number {
  const base = side === 0 ? Math.max(bar.o, stop) : Math.min(bar.o, stop);
  return onTick(base + sideSign(side) * spec.slippageTicks * spec.tickSize, spec.tickSize);
}

/** A buy limit fills when the low reaches it; a sell limit when the high does. sim-broker.js#onBar */
export function limitTriggered(bar: BarOHLC, side: Side, limit: number): boolean {
  return side === 0 ? bar.l <= limit : bar.h >= limit;
}

/** Limit fill: the limit, or a better open. No slippage. sim-broker.js#onBar */
export function limitFillPrice(bar: BarOHLC, side: Side, limit: number): number {
  return side === 0 ? Math.min(bar.o, limit) : Math.max(bar.o, limit);
}

/**
 * BACKTESTER_FILL_MODEL "queue" (README "Fills"): what closeBar needs to decide a resting limit the bar reached.
 * `volumeAt(minute, price, side)`: the volume that traded INTO a resting order of that side at that price in the
 * one-minute bar opening at `minute`: for a buy (resting on the bid) the sell-aggressor prints at the price, for a sell
 * the buy-aggressor prints (the store's per-minute volume at price, by side), or null when the store has none for that
 * minute. Prints the other way at the price never trade the queue ahead of a resting order.
 */
export interface QueueModel {
  tickSize: number;
  volumeAt: (minute: number, price: number, side: Side) => number | null;
  /**
   * The minute's prints from the store's trade tape (tape.ts), in the data's order, or null when the store has none for
   * the contract that day: then the minute settles on the bar's range (the bar rule, stamped at its close).
   */
  printsIn?: (minute: number) => MinutePrints | null;
  /**
   * The tape's settle cursor for the contract (client state): the mark (minute number x MARK_STRIDE + the print's index in its
   * minute) of the last print already settled, and how to move it. A print is settled once, against the terms in force
   * at its time: a modify or cancel after it finds what it did.
   */
  cursor?: { get: () => number; set: (mark: number) => void };
}

/** One minute's prints: time (ms), price, size and the aggressor side (1 buy, -1 sell, 0 not inferred). */
export interface MinutePrints {
  t: ArrayLike<number>;
  price: ArrayLike<number>;
  size: ArrayLike<number>;
  side: ArrayLike<number>;
}

/**
 * A resting limit the bar reached, under the queue model: it fills when the bar traded through its price by at least a
 * tick (a buy limit: the low a tick or more under it), else when the volume traded at its price, counted over the
 * minutes it was live and reached, covers the size that rested ahead of it (FIFO) plus its own size (queueDone: all or
 * nothing, never a partial fill). An order with no known queue
 * (queueAhead null or absent: the book didn't show the price, or a bracket leg the server placed) fills only through,
 * and a minute without volume-at-price data counts nothing. Counts into o.queueTraded; marks o.fillModel.
 */
export function queueFills(o: SimOrder, bar: BarOHLC, q: QueueModel): boolean {
  const limit = o.limitPrice as number;
  // A tick past the price, with a float tolerance of a quarter tick (prices are on the tick grid).
  const eps = q.tickSize / 4;
  const through = o.side === 0 ? bar.l <= limit - q.tickSize + eps : bar.h >= limit + q.tickSize - eps;
  if (through) {
    o.fillModel = "through";
    return true;
  }
  // Each minute counts once: closeBar runs twice on a moment (client.ts#syncBars' two passes).
  if (o.queueMinute === undefined || bar.t > o.queueMinute) {
    const v = q.volumeAt(bar.t, limit, o.side);
    if (v !== null && v > 0) o.queueTraded = (o.queueTraded ?? 0) + v;
    o.queueMinute = bar.t;
  }
  if (!queueDone(o)) return false;
  o.fillModel = "queue";
  return true;
}

/**
 * The queue ahead and the order's own size have traded at its price (queueTraded >= queueAhead + size): it fills whole.
 * All or nothing: no partial fill on the part of its size that traded; until all of it has, only a trade-through fills it.
 */
export function queueDone(o: SimOrder): boolean {
  return typeof o.queueAhead === "number" && (o.queueTraded ?? 0) >= o.queueAhead + o.size;
}

export function triggers(o: SimOrder, bar: BarOHLC): boolean {
  if (isStopType(o.type)) return o.stopPrice !== null && stopTriggered(bar, o.side, o.stopPrice);
  if (isLimitType(o.type)) return o.limitPrice !== null && limitTriggered(bar, o.side, o.limitPrice);
  return false;
}

/**
 * Bracket leg prices from the entry fill (slippage included), `ticks` away:
 * the stop loss against the position, the take profit with it. sim-broker.js#fillAtOpen
 */
export function bracketPrice(fill: number, entrySide: Side, ticks: number, leg: "sl" | "tp", tick: number): number {
  const dir = sideSign(entrySide) * (leg === "sl" ? -1 : 1);
  return onTick(fill + dir * Math.abs(ticks) * tick, tick);
}

/** Realized P&L of closing `size` contracts of a position at `price`. sim-broker.js#exit */
export function closePnl(net: number, averagePrice: number, price: number, size: number, spec: FillSpec): number {
  const sign = net > 0 ? 1 : -1;
  const ticks = Math.round(((sign * (price - averagePrice)) / spec.tickSize) * 1e6) / 1e6;
  return round2(ticks * spec.tickValue * size);
}

/** Fees of one fill: per side per contract. sim-broker.js#exit (2 sides x fee x size per round turn) */
export const feesFor = (size: number, spec: FillSpec) => round2(size * spec.feePerSide);

/**
 * Apply a fill to the net position: add (average price), reduce (realize
 * P&L), or reverse through flat. Returns the realized P&L, or null when
 * nothing closed.
 */
export function applyFill(pos: SimPosition, side: Side, size: number, price: number, time: number, spec: FillSpec, ids: Ids): number | null {
  const signed = sideSign(side) * size;
  if (pos.net === 0 || Math.sign(pos.net) === Math.sign(signed)) {
    if (pos.net === 0) Object.assign(pos, { id: ids.position(), openedAt: time, averagePrice: price });
    else pos.averagePrice = (pos.averagePrice * Math.abs(pos.net) + price * size) / (Math.abs(pos.net) + size);
    pos.net += signed;
    return null;
  }
  const closing = Math.min(size, Math.abs(pos.net));
  const pnl = closePnl(pos.net, pos.averagePrice, price, closing, spec);
  const rest = size - closing;
  pos.net += sideSign(side) * closing;
  if (pos.net === 0) Object.assign(pos, { id: null, openedAt: null, averagePrice: 0 });
  if (rest > 0) Object.assign(pos, { id: ids.position(), openedAt: time, averagePrice: price, net: sideSign(side) * rest });
  return pnl;
}

function newLeg(parent: SimOrder, leg: "sl" | "tp", spec: BracketSpec, fill: number, size: number, time: number, tick: number, ids: Ids): SimOrder {
  const price = bracketPrice(fill, parent.side, spec.ticks, leg, tick);
  const stopLike = isStopType(spec.type);
  return {
    id: ids.order(),
    side: parent.side === 0 ? 1 : 0,
    type: spec.type,
    size,
    limitPrice: stopLike ? null : price,
    stopPrice: stopLike ? price : null,
    trailDistance: spec.type === ORDER_TYPES.trailing_stop ? Math.abs(spec.ticks) * tick : null,
    status: STATUS.open,
    placedAt: time,
    activeFrom: time,
    updatedAt: time,
    role: leg,
    parentId: parent.id,
    stopLossBracket: null,
    takeProfitBracket: null,
    fillVolume: 0,
    filledPrice: null,
    customTag: null,
  };
}

const cancel = (o: SimOrder, time: number) => Object.assign(o, { status: STATUS.cancelled, updatedAt: time });

/** A close_position that answered still_open: cancel the orders it recorded, once the contract is flat. */
function cancelOnFlat(book: Book, o: SimOrder, time: number): void {
  if (!o.cancelOnFlat) return;
  for (const s of book.orders) if (o.cancelOnFlat.includes(s.id) && s.status === STATUS.open) cancel(s, time);
}

/**
 * Fill an order (whole size; a bracket leg only as far as it reduces the
 * position), then: create the entry's bracket legs, cancel a filled leg's
 * sibling (OCO), and cancel every bracket leg once the position is flat.
 * Returns the fill (null when a leg had nothing left to close) and the legs created.
 */
export function fillOrder(book: Book, o: SimOrder, price: number, time: number, spec: FillSpec, ids: Ids, hooks: Hooks = {}): { fill: SimFill | null; legs: SimOrder[]; deferred?: boolean } {
  const pos = book.position;
  if (o.role === "close" && o.flatten && pos.net !== 0) Object.assign(o, { side: pos.net > 0 ? 1 : 0, size: Math.abs(pos.net) });
  let size = o.size;
  if (o.role === "order") {
    if (hooks.deferOpening && exposureAfter(pos.net, o.side, size).opens) return { fill: null, legs: [], deferred: true };
    const reason = hooks.guard?.(o, size, pos, time) ?? null;
    if (reason) {
      Object.assign(o, { status: STATUS.rejected, updatedAt: time, rejectReason: reason });
      return { fill: null, legs: [] };
    }
  } else {
    // Bracket legs and closes protect or flatten the position; they never open or add to one.
    const reduces = pos.net !== 0 && Math.sign(pos.net) !== sideSign(o.side);
    if (!reduces) {
      cancel(o, time);
      // A waiting close_position whose position something else flattened first still does its post-flat cancel.
      if (pos.net === 0) cancelOnFlat(book, o, time);
      return { fill: null, legs: [] };
    }
    size = Math.min(size, Math.abs(pos.net));
  }
  const before = pos.net;
  const pnl = applyFill(pos, o.side, size, price, time, spec, ids);
  Object.assign(o, { status: STATUS.filled, fillVolume: size, filledPrice: price, updatedAt: time });
  const fill: SimFill = { orderId: o.id, side: o.side, size, price, time, profitAndLoss: pnl, fees: feesFor(size, spec) };
  hooks.onFill?.(fill);
  if (o.role === "sl" || o.role === "tp") {
    for (const s of book.orders) if (s.parentId === o.parentId && s.id !== o.id && s.status === STATUS.open) cancel(s, time);
  }
  // Bracket legs of the old position go when it is flat or reversed. Closes are not cancelled
  // here: each closes what is open when it fills (and cancels itself if nothing it can reduce is),
  // so a close sent after an add that reopens the position still applies to it.
  if (pos.net === 0 || Math.sign(pos.net) !== Math.sign(before)) {
    for (const s of book.orders) if ((s.role === "sl" || s.role === "tp") && s.status === STATUS.open) cancel(s, time);
  }
  if (pos.net === 0) cancelOnFlat(book, o, time);
  // Brackets protect what the fill opened: none for a fill that only reduced the position (its legs
  // would sit on the wrong side), and only the part beyond flat for one that went through it.
  const legs: SimOrder[] = [];
  const opened = exposureAfter(before, o.side, size);
  if (o.role === "order" && pos.net !== 0 && opened.opens) {
    const legSize = before !== 0 && Math.sign(pos.net) !== Math.sign(before) ? Math.abs(pos.net) : size;
    if (o.stopLossBracket) legs.push(newLeg(o, "sl", o.stopLossBracket, price, legSize, time, spec.tickSize, ids));
    if (o.takeProfitBracket) legs.push(newLeg(o, "tp", o.takeProfitBracket, price, legSize, time, spec.tickSize, ids));
    book.orders.push(...legs);
  }
  return { fill, legs };
}

/**
 * The bar's open: market orders placed at or before it fill at the open plus
 * slippage (sim-broker.js#fillAtOpen). Their bracket legs are live from this bar on.
 */
export function openBar(book: Book, bar: BarOHLC, spec: FillSpec, ids: Ids, hooks: Hooks = {}): SimFill[] {
  const fills: SimFill[] = [];
  const due = book.orders.filter((o) => o.status === STATUS.open && o.type === ORDER_TYPES.market && o.placedAt <= bar.t);
  for (const o of due.sort((a, b) => a.id - b.id)) {
    if (o.status !== STATUS.open) continue;
    const { fill, deferred } = fillOrder(book, o, marketFillPrice(bar.o, o.side, spec), bar.t, spec, ids, hooks);
    if (deferred) break; // pass 1 stops at the first opening fill; pass 2 continues in order
    if (fill) fills.push(fill);
  }
  return fills;
}

/**
 * marketFill "now": an order arriving at replay moment `time`, inside the bar that opened at
 * `open` (containingBar), fills at once at arrivalFillPrice, stamped `time`. Its bracket legs are
 * live from `time` (activeFrom), so they are checked from the first bar opening at or after it:
 * the containing bar's range is never used for them (its high or low may come before the fill),
 * as for any order placed inside a bar. Returns the fill, or null when the order doesn't fill on
 * arrival (it then rests, or was rejected or cancelled by fillOrder's rules).
 */
export function fillOnArrival(book: Book, o: SimOrder, open: number, time: number, spec: FillSpec, ids: Ids, hooks: Hooks = {}): SimFill | null {
  const price = arrivalFillPrice(o, open, spec);
  if (price === null) return null;
  return fillOrder(book, o, price, time, spec, ids, hooks).fill;
}

/** Fill price of a triggered resting order on the bar. */
export function restingFillPrice(o: SimOrder, bar: BarOHLC, spec: FillSpec): number {
  return isStopType(o.type) ? stopFillPrice(bar, o.side, o.stopPrice as number, spec) : onTick(limitFillPrice(bar, o.side, o.limitPrice as number), spec.tickSize);
}

/**
 * The bar's range, once it has closed: every resting order live on this bar
 * that its high/low reached fills, stops before limits (sim-broker.js#onBar),
 * then by order id. A stop-loss leg created by a fill inside the bar is
 * checked against the same bar too (pessimistic: the stop is assumed hit
 * after the entry), at its own price less slippage, since the gap rule needs
 * an open that came before the entry. Trailing stops ratchet afterwards.
 * Fills inside the bar are stamped at the bar's close. Limits are enforced
 * per fill, in this order, against the position left by the fills before it.
 */
export function closeBar(book: Book, bar: BarOHLC, spec: FillSpec, ids: Ids, hooks: Hooks = {}, trail = true, queue: QueueModel | null = null): SimFill[] {
  const prints = queue?.printsIn ? queue.printsIn(bar.t) : null;
  if (queue && prints && prints.t.length) return settleTape(book, bar.t, Infinity, spec, ids, hooks, trail, queue, prints, bar);
  return closeByBar(book, bar, spec, ids, hooks, trail, queue);
}

/** closeBar's bar rule (see closeBar): the minute's range, never its prints. */
function closeByBar(book: Book, bar: BarOHLC, spec: FillSpec, ids: Ids, hooks: Hooks, trail: boolean, queue: QueueModel | null): SimFill[] {
  const end = bar.t + MINUTE;
  const fills: SimFill[] = [];
  // Under the queue model a reached limit also needs a trade through it or its queue traded (queueFills); stops as ever.
  const fillsHere = (o: SimOrder) => triggers(o, bar) && (queue === null || !isLimitType(o.type) || queueFills(o, bar, queue));
  const hit = book.orders
    .filter((o) => o.status === STATUS.open && o.type !== ORDER_TYPES.market && o.activeFrom <= bar.t && fillsHere(o))
    .sort((a, b) => Number(isStopType(b.type)) - Number(isStopType(a.type)) || a.id - b.id);
  for (const o of hit) {
    if (o.status !== STATUS.open) continue;
    const { fill, legs, deferred } = fillOrder(book, o, restingFillPrice(o, bar, spec), end, spec, ids, hooks);
    if (deferred) break; // pass 1 stops at the first opening fill; pass 2 continues in order
    if (fill) fills.push(fill);
    if (fill && queue) o.fillStamp = "bar-close";
    for (const leg of legs) {
      if (leg.role !== "sl" || !isStopType(leg.type) || leg.status !== STATUS.open || !triggers(leg, bar)) continue;
      const price = onTick((leg.stopPrice as number) + sideSign(leg.side) * spec.slippageTicks * spec.tickSize, spec.tickSize);
      const r = fillOrder(book, leg, price, end, spec, ids, hooks);
      if (r.fill) fills.push(r.fill);
    }
  }
  if (trail) for (const o of book.orders) if (o.status === STATUS.open && o.activeFrom <= bar.t) trailStep(o, bar, spec.tickSize, end);
  return fills;
}

/** A broker-side trailing stop: after the bar, the stop follows the bar's extreme at the trail distance, never loosening. */
export function trailStep(o: SimOrder, bar: BarOHLC, tick: number, time: number): void {
  if (o.type !== ORDER_TYPES.trailing_stop || o.trailDistance === null || o.stopPrice === null) return;
  const next = o.side === 1 ? onTick(bar.h - o.trailDistance, tick) : onTick(bar.l + o.trailDistance, tick);
  if (o.side === 1 ? next > o.stopPrice : next < o.stopPrice) Object.assign(o, { stopPrice: next, updatedAt: time });
}

/** A print reaches a resting order: a stop on a print at or through it; a limit through it by a tick, or on its queue. */
function tapeTrigger(o: SimOrder, price: number, size: number, aggressor: number, mark: number, q: QueueModel): "stop" | "through" | "queue" | null {
  if (isStopType(o.type)) {
    const stop = o.stopPrice as number;
    return (o.side === 0 ? price >= stop : price <= stop) ? "stop" : null;
  }
  if (!isLimitType(o.type) || o.limitPrice === null) return null;
  const limit = o.limitPrice;
  const eps = q.tickSize / 4;
  if (o.side === 0 ? price <= limit - q.tickSize + eps : price >= limit + q.tickSize - eps) return "through";
  // A print at the price into the order's side (a buy rests on the bid: a seller hit it) trades the queue ahead of it.
  const into = o.side === 0 ? aggressor === -1 : aggressor === 1;
  if (!(Math.abs(price - limit) < eps && into)) return null;
  if (o.queueMark === undefined || mark > o.queueMark) {
    o.queueTraded = (o.queueTraded ?? 0) + size;
    o.queueMark = mark;
  }
  // Filled at the print that traded past the queue: on a second settle of the minute (its count already made), at the
  // same print again, never at an earlier one.
  if (mark >= (o.queueMark as number) && queueDone(o)) return "queue";
  return null;
}

/**
 * Settle the minute opening at `minute` on the store's trade tape (BACKTESTER_FILL_MODEL "queue" with a tape for the
 * day), its prints before `upTo` (the minute's close, or the clock inside it) not settled yet (the cursor): print by
 * print, in the data's order, every resting order live by then (placed at or before the print; a bracket leg from the
 * print after the fill that made it) fills at the first print that reaches it (tapeTrigger), stamped at that print's
 * time: a stop at its price, or the print's when it traded through it (a gap), less slippage; a limit at its price.
 * Orders at one print: stops first, then by id (as closeBar). The cursor moves only on the last pass (`last`: the
 * client's second pass), so the deferring first pass leaves the prints to it; a queue counts each print once
 * (queueMark). Trailing stops ratchet on the bar when the whole minute is settled (`bar` given), as closeBar.
 */
export function settleTape(book: Book, minute: number, upTo: number, spec: FillSpec, ids: Ids, hooks: Hooks, last: boolean, q: QueueModel, p: MinutePrints, bar: BarOHLC | null = null): SimFill[] {
  // A print's mark is minute x MARK_STRIDE + its index: more prints in a minute would collide with the next minute's marks
  // (the cursor and queueMark would skip or recount prints), so such a minute settles by the bar rule at its close, and
  // nothing settles before it (a clock inside it: the close does it all, so no queue volume is counted twice).
  if (overStride(minute, p.t.length)) {
    if (!bar) return [];
    const fills = closeByBar(book, bar, spec, ids, hooks, last, q);
    // The bar rule can be less strict than the tape here for one kind of stop: one whose activeFrom falls inside the
    // minute (placed at a moment within it). The bar rule reads only orders live from the bar's open, so it never judges
    // that stop on this bar, while the tape would have read the prints after it. Bracket legs from a fill inside the
    // minute are judged too, pessimistically, on the whole bar. So a stop live from inside the minute at a price inside
    // the bar's range is the one at risk, and it is named (the last pass only). A stop modified mid-minute keeps its
    // activeFrom, so it is not named; its new price is judged on the bar. The store has never reached the stride (its
    // busiest minute is 38% of it), so this is a guard for data it doesn't hold.
    if (last) {
      for (const o of book.orders) {
        if (o.status !== STATUS.open || !isStopType(o.type) || o.activeFrom < bar.t || o.activeFrom >= bar.t + MINUTE) continue;
        if (o.stopPrice === null || o.stopPrice < bar.l || o.stopPrice > bar.h) continue;
        process.stderr.write(`[backtester-fills] order ${o.id} (stop ${o.stopPrice}) survived the over-stride minute at ${new Date(minute).toISOString()} on the bar rule; its prints were not read, so the tape might have filled it\n`);
      }
    }
    return fills;
  }
  const fills: SimFill[] = [];
  const order = (a: SimOrder, b: SimOrder) => Number(isStopType(b.type)) - Number(isStopType(a.type)) || a.id - b.id;
  const base = (minute / MINUTE) * MARK_STRIDE;
  const done = q.cursor ? q.cursor.get() : -Infinity;
  let settled = done;
  for (let i = 0; i < p.t.length; i++) {
    const t = p.t[i];
    if (t >= upTo) break;
    const mark = base + i;
    if (mark <= done) continue;
    const live = book.orders.filter((o) => o.status === STATUS.open && o.type !== ORDER_TYPES.market && o.activeFrom <= t && (o.role === "order" || o.activeFrom < t)).sort(order);
    for (const o of live) {
      if (o.status !== STATUS.open) continue;
      const how = tapeTrigger(o, p.price[i], p.size[i], p.side[i], mark, q);
      if (!how) continue;
      const price = how === "stop"
        ? onTick((o.side === 0 ? Math.max(o.stopPrice as number, p.price[i]) : Math.min(o.stopPrice as number, p.price[i])) + sideSign(o.side) * spec.slippageTicks * spec.tickSize, spec.tickSize)
        : (o.limitPrice as number);
      const { fill, deferred } = fillOrder(book, o, price, t, spec, ids, hooks);
      if (deferred) return fills; // pass 1 stops at the first opening fill; pass 2 settles from the cursor again
      if (fill) {
        fills.push(fill);
        o.fillStamp = "trade";
        if (how !== "stop") o.fillModel = how;
      }
    }
    settled = mark;
  }
  if (last && q.cursor && settled > done) q.cursor.set(settled);
  if (last && bar) for (const o of book.orders) if (o.status === STATUS.open && o.activeFrom <= bar.t) trailStep(o, bar, spec.tickSize, bar.t + MINUTE);
  return fills;
}
