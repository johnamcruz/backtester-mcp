/**
 * get_level_flow from the derived store: the inputs of levelflow.ts#levelFlow (projectx-mcp's computation) built from
 * history instead of a live feed, and the completeness rules history can check.
 *
 * - Prints: the day's trade tape (tape.ts): every print with the side the flow engine inferred (flowengine.ts#inferSide:
 *   the quote rule against the touch in force before it, else the tick rule), ms times (µs / 1000).
 * - The visible book (VisibleBook): the L1 touch with its size plus the L2 levels behind it (MBP-10), keyed by tick, with
 *   the flow engine's rules (flowengine.ts#clearThrough: at every L1 change the levels through the touch go and the touch
 *   takes the L1 size; an L2 add or update sets a level, a remove clears it), except that an L2 row at or through the
 *   touch is left out (the engine applies it; for its imbalance the difference is one level for one µs). Live's book is timed by receive time and
 *   changes per depth message; here a change is the difference of a level's size across one exchange timestamp (all
 *   L1 and L2 rows sharing a µs are one update), so a level moving between L1 and L2 inside one µs is no pull and add.
 * - Warmup: the book is rebuilt from LEVEL_WARMUP_MS before the window (or the session's start, if later). A level whose
 *   size is not known when it first changes (an L2 update or remove, or a touch, at a price the warmup never showed)
 *   gives no change; when that happens at an asked price inside the window the result is incomplete.
 * - Baselines: the store's flow minutes (flowstore.ts) of the session before since's minute.
 * - Complete only when the window lies in one trading session, every minute of it has the day's tape, the day has L2,
 *   the book is valid (both sides seen) at since and at asOf, no asked level was unknown when it changed, and no print in
 *   a band lacks a side. Nothing at or after asOf + 1 ms is read (asOf is clamped to the replay clock by the caller).
 */
import { etDate, type EtDate } from "./calendar.js";
import type { QuoteState } from "./events.js";
import { LEVEL_FLOW, levelFlow, onGrid, type LevelChange, type LevelEntry, type LevelNormal, type LevelPrint, type NormalMinute } from "./levelflow.js";
import { MINUTE_MS, minuteOf, type MinuteRecord } from "./orderflow.js";
import type { Columns } from "./parquet.js";

/** How long before the window the book is rebuilt from. */
export const LEVEL_WARMUP_MS = 10 * 60_000;
/** How far back the approach's print is searched (minutes, within the same ET day). */
export const BEFORE_LOOKBACK_MINUTES = 60;

type BookSide = "bid" | "ask";
const key = (side: BookSide, k: number) => `${side === "bid" ? "b" : "a"}${k}`;

/**
 * The visible book (L1 touch + L2 behind it) keyed by tick index, fed in time order. Changes are emitted per exchange
 * timestamp (µs): each level touched in a group gives one change from its size before the group to its size after.
 */
export class VisibleBook {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  private touch: { bid: number | null; ask: number | null } = { bid: null, ask: null };
  seenBid = false;
  seenAsk = false;
  /** When both sides had first been seen (ms); null while not. */
  validFrom: number | null = null;
  private readonly known = new Set<string>();
  private cur = -Infinity;
  /** Size of each level touched in the current group before it (undefined: not known). */
  private pre = new Map<string, { side: BookSide; k: number; size: number | undefined }>();
  readonly changes: LevelChange[] = [];
  /** Levels whose first change had no known size before it: [ms, side, tick index]. */
  readonly unknown: Array<{ t: number; side: BookSide; k: number }> = [];

  constructor(private readonly tick: number) {}

  get valid(): boolean {
    return this.seenBid && this.seenAsk;
  }

  private at(tUs: number): void {
    if (tUs < this.cur) throw new Error(`book rows out of time order at ${new Date(tUs / 1000).toISOString()}`);
    if (tUs !== this.cur) this.flush();
    this.cur = tUs;
  }

  /** Remember a level's size before the group's first touch of it; `zero`: it is known to be empty (a new level). */
  private note(side: BookSide, k: number, zero = false): void {
    const id = key(side, k);
    if (this.pre.has(id)) return;
    const grid = side === "bid" ? this.bids : this.asks;
    this.pre.set(id, { side, k, size: this.known.has(id) ? (grid.get(k) ?? 0) : zero ? 0 : undefined });
  }

  private set(side: BookSide, k: number, size: number, zero = false): void {
    this.note(side, k, zero);
    const grid = side === "bid" ? this.bids : this.asks;
    if (size > 0) grid.set(k, size);
    else grid.delete(k);
  }

  /** The changes of the group that just ended. */
  flush(): void {
    const ms = this.cur / 1000;
    for (const [id, p] of this.pre) {
      const after = (p.side === "bid" ? this.bids : this.asks).get(p.k) ?? 0;
      this.known.add(id);
      if (p.size === undefined) this.unknown.push({ t: ms, side: p.side, k: p.k });
      else if (after !== p.size) this.changes.push({ t: ms, side: p.side, price: onGrid(p.k * this.tick, this.tick), size: after, prevSize: p.size });
    }
    this.pre.clear();
  }

  /** The full L1 state after a bid or ask row at `tUs` (flowengine.ts#quoteState and #clearThrough). */
  quote(tUs: number, q: QuoteState): void {
    this.at(tUs);
    if (q.bid !== null && (q.bidSize ?? 0) > 0) this.seenBid = true;
    if (q.ask !== null && (q.askSize ?? 0) > 0) this.seenAsk = true;
    if (this.valid && this.validFrom === null) this.validFrom = tUs / 1000;
    if (q.bid !== null) {
      const top = Math.round(q.bid / this.tick);
      for (const k of [...this.bids.keys()]) if (k > top) this.set("bid", k, 0);
      // A touch above the last one is a new level (nothing rested there); else its size before is what the book knew.
      if ((q.bidSize ?? 0) > 0) this.set("bid", top, q.bidSize as number, this.touch.bid !== null && top > this.touch.bid);
      this.touch.bid = top;
    }
    if (q.ask !== null) {
      const top = Math.round(q.ask / this.tick);
      for (const k of [...this.asks.keys()]) if (k < top) this.set("ask", k, 0);
      if ((q.askSize ?? 0) > 0) this.set("ask", top, q.askSize as number, this.touch.ask !== null && top < this.touch.ask);
      this.touch.ask = top;
    }
  }

  /**
   * An L2 row at `tUs`: act 0 add, 1 update, 2 remove (flowengine.ts#level). L2 holds the levels behind the touch: a row
   * at or through the current touch of its side is left out (the touch's size is L1's), so a level that just became the
   * touch is not removed by the L2 row that dropped it from behind the touch.
   */
  level(tUs: number, side: BookSide, price: number, size: number, act: number): void {
    this.at(tUs);
    const k = Math.round(price / this.tick);
    const touch = side === "bid" ? this.touch.bid : this.touch.ask;
    if (touch !== null && (side === "bid" ? k >= touch : k <= touch)) return;
    this.set(side, k, act === 2 ? 0 : size, act === 0);
  }

  /** Visible size at a price now (0 when none). */
  sizeAt(side: BookSide, price: number): number {
    return (side === "bid" ? this.bids : this.asks).get(Math.round(price / this.tick)) ?? 0;
  }

  /** Sizes of the `n` best levels of each side. */
  topSizes(n: number): number[] {
    const best = (m: Map<number, number>, desc: boolean) => [...m.entries()].sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0])).slice(0, n).map(([, s]) => s);
    return [...best(this.bids, true), ...best(this.asks, false)];
  }
}

/** What levelstore reads from the derived store (store.ts DerivedStore), so tests can give it a small one. */
export interface LevelSource {
  /** The day's sessions (UTC ms), whether it has L2, and its contract; null: no stored day. */
  dayInfo(root: string, date: EtDate): { sessions: Array<[number, number]>; l2: boolean; contract: string | null } | null;
  /** The day's raw L1 and L2 rows of the minutes [from, to] (columns of store.ts L1_COLUMNS, L2_COLUMNS). */
  bookRows(root: string, date: EtDate, from: number, to: number): Promise<{ l1: Columns | null; l2: Columns | null }>;
  printsIn(root: string, code: string, minute: number): { t: Float64Array; price: Float64Array; size: Uint32Array; side: Int8Array } | null;
  flowRecords(root: string, code: string, from: number, to: number, cutoff: number): { byMinute: Map<number, MinuteRecord> } | null;
}

export interface StoreLevelArgs {
  root: string;
  code: string;
  prices: number[];
  since: number;
  asOf: number;
  tick: number;
  bandTicks: number;
  /** The session start of since (tradingDayStart): the baselines' first minute. */
  sessionFrom: number;
}

const sideOf = (s: number): LevelPrint["side"] => (s === 1 ? "buy" : s === -1 ? "sell" : null);

/** The trading session (merged across 00:00 ET) holding `t`, from the stored days around it; null when none. */
function sessionAt(src: LevelSource, root: string, t: number): [number, number] | null {
  const spans = [etDate(t - 86_400_000), etDate(t), etDate(t + 86_400_000)]
    .flatMap((d) => src.dayInfo(root, d)?.sessions ?? [])
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of spans) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged.find(([a, b]) => t >= a && t < b) ?? null;
}

/** get_level_flow's values from the store, with what history could not see. */
export async function storeLevelFlow(src: LevelSource, a: StoreLevelArgs): Promise<{ complete: boolean; reasons: string[]; normal: LevelNormal; levels: LevelEntry[] }> {
  const { root, code, since, asOf, tick } = a;
  const start = Math.min(since, asOf - LEVEL_FLOW.longDeltaMs);
  const reasons: string[] = [];
  const session = sessionAt(src, root, asOf);
  if (!session || start < session[0]) reasons.push("the window is not inside one trading session");
  const warmFrom = Math.max(session ? session[0] : start, start - LEVEL_WARMUP_MS);
  // The book: every L1 and L2 row of the days the warmup and the window touch, through asOf (never after it).
  const book = new VisibleBook(tick);
  const dates = [...new Set([etDate(warmFrom), etDate(asOf)])];
  for (const date of dates) {
    const info = src.dayInfo(root, date);
    if (!info || !info.l2) reasons.push(`no depth (L2) data for ${date}`);
    if (!info) continue;
    if (info.contract !== code) reasons.push(`the stored book of ${date} is another contract month (${info.contract ?? "none"})`);
    const { l1, l2 } = await src.bookRows(root, date, Math.max(warmFrom, minuteOf(warmFrom)), asOf);
    const inSession = (ms: number) => ms >= warmFrom && ms <= asOf && info.sessions.some(([x, y]) => ms >= x && ms < y);
    let q: QuoteState = { bid: null, bidSize: null, ask: null, askSize: null };
    let i = 0;
    let j = 0;
    const n1 = l1 ? l1.ts.length : 0;
    const n2 = l2 ? l2.ts.length : 0;
    for (;;) {
      const t1 = l1 && i < n1 ? l1.ts[i] : Infinity;
      const t2 = l2 && j < n2 ? l2.ts[j] : Infinity;
      if (t1 === Infinity && t2 === Infinity) break;
      // L1 before L2 at the same µs, as the flow engine reads them (flowstore.ts#computeFlowDay).
      if (t1 <= t2) {
        const c = l1 as Columns;
        const k = c.type[i];
        if (inSession(t1 / 1000) && (k === 0 || k === 1)) {
          q = k === 0 ? { ...q, bid: c.price[i], bidSize: c.vol[i] } : { ...q, ask: c.price[i], askSize: c.vol[i] };
          book.quote(t1, q);
        }
        i++;
      } else {
        const c = l2 as Columns;
        const act = c.act[j];
        const side = c.side[j];
        if (inSession(t2 / 1000) && (act === 0 || act === 1 || act === 2) && (side === 0 || side === 1)) book.level(t2, side === 0 ? "bid" : "ask", c.price[j], c.vol[j], act);
        j++;
      }
    }
  }
  book.flush();
  if (book.validFrom === null || book.validFrom > since) reasons.push("the book was not valid (both sides seen) from the window's start");
  const asked = a.prices.map((p) => Math.round(onGrid(p, tick) / tick));
  if (book.unknown.some((u) => u.t >= since && u.t <= asOf && asked.includes(u.k))) reasons.push("an asked level changed before its size was known (outside the warmup's view)");
  // Prints: the tape, minute by minute from start through asOf; the approach searched back from since.
  const prints: LevelPrint[] = [];
  let missing = false;
  for (let m = minuteOf(start); m <= asOf; m += MINUTE_MS) {
    const p = src.printsIn(root, code, m);
    if (!p) {
      missing = true;
      continue;
    }
    for (let k = 0; k < p.t.length; k++) if (p.t[k] >= start && p.t[k] <= asOf) prints.push({ t: p.t[k], price: p.price[k], size: p.size[k], side: sideOf(p.side[k]) });
  }
  if (missing) reasons.push("no trade tape for part of the window (not built, another contract month, or a day without L1)");
  let before: LevelPrint | null = null;
  for (let m = minuteOf(since), n = 0; !before && n <= BEFORE_LOOKBACK_MINUTES && etDate(m) === etDate(since); m -= MINUTE_MS, n++) {
    const p = src.printsIn(root, code, m);
    if (!p) break;
    for (let k = p.t.length - 1; k >= 0; k--) {
      if (p.t[k] <= since) {
        before = { t: p.t[k], price: p.price[k], size: p.size[k], side: sideOf(p.side[k]) };
        break;
      }
    }
  }
  const rec = minuteOf(since) > a.sessionFrom ? src.flowRecords(root, code, a.sessionFrom, minuteOf(since) - MINUTE_MS, asOf) : null;
  const minutes: NormalMinute[] = rec ? [...rec.byMinute.values()].filter((r) => r.t < minuteOf(since)) : [];
  const r = levelFlow({
    prices: a.prices,
    tick,
    bandTicks: a.bandTicks,
    since,
    asOf,
    prints,
    before,
    changes: book.changes.filter((c) => c.t >= since && c.t <= asOf),
    resting: (side, price) => (book.valid ? book.sizeAt(side, price) : null),
    topSizes: book.valid ? book.topSizes(LEVEL_FLOW.restingLevels) : null,
    minutes,
  });
  if (r.sideless) reasons.push("a print in a band had no inferred aggressor side");
  return { complete: reasons.length === 0, reasons, normal: r.normal, levels: r.levels };
}
