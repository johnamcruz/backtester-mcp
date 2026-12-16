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
 *   a band lacks a side (an opening auction print, side code 2 on the tape, is not a gap). Nothing at or after asOf + 1 ms is read (asOf is clamped to the replay clock by the caller).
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
/** At most this many L1 and L2 rows are read for one call (about 40 bytes a row decoded); past it the result is incomplete (deterministic, never by wall time). */
export const LEVEL_ROW_CAP = 12_000_000;
/** No L1 row for longer than this inside the window is a gap (live's SILENCE_LIMIT_MS between hub messages). */
export const LEVEL_SILENCE_MS = 10_000;

type BookSide = "bid" | "ask";
/** A level's key: its tick index, doubled, plus 1 for the ask side. */
const key = (side: BookSide, k: number) => k * 2 + (side === "bid" ? 0 : 1);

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
  private readonly known = new Set<number>();
  private cur = -Infinity;
  /** Size of each level touched in the current group before it (undefined: not known). */
  private pre = new Map<number, { side: BookSide; k: number; size: number | undefined }>();
  readonly changes: LevelChange[] = [];
  /** Levels whose first change had no known size before it: [ms, side, tick index]. */
  readonly unknown: Array<{ t: number; side: BookSide; k: number }> = [];

  /** `keep`: the tick indexes whose changes are recorded (the asked prices); null records every level. */
  constructor(
    private readonly tick: number,
    private readonly keep: ReadonlySet<number> | null = null,
  ) {}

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
    // Only the recorded levels need their size before (the book itself is kept for every level).
    if (this.keep && !this.keep.has(k)) return;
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
      // No bid rests above the touch (L2 rows through it are left out), so only a falling touch clears levels: those it left.
      const was = this.touch.bid;
      if (was === null || was - top > 4096) {
        for (const k of [...this.bids.keys()]) if (k > top) this.set("bid", k, 0);
      } else for (let k = top + 1; k <= was; k++) if (this.bids.has(k)) this.set("bid", k, 0);
      // A touch above the last one is a new level (nothing rested there); else its size before is what the book knew.
      if ((q.bidSize ?? 0) > 0) this.set("bid", top, q.bidSize as number, this.touch.bid !== null && top > this.touch.bid);
      this.touch.bid = top;
    }
    if (q.ask !== null) {
      const top = Math.round(q.ask / this.tick);
      const was = this.touch.ask;
      if (was === null || top - was > 4096) {
        for (const k of [...this.asks.keys()]) if (k < top) this.set("ask", k, 0);
      } else for (let k = was; k < top; k++) if (this.asks.has(k)) this.set("ask", k, 0);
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

/** A stored day's facts: its sessions (UTC ms), whether it has L2, its contract, and the minutes its L1 has rows in. */
export interface DayInfo {
  sessions: Array<[number, number]>;
  l2: boolean;
  contract: string | null;
  l1Minutes: ReadonlySet<number>;
}

/** What levelstore reads from the derived store (store.ts DerivedStore), so tests can give it a small one. */
export interface LevelSource {
  /** The day's sessions (UTC ms), whether it has L2, and its contract; null: no stored day. */
  dayInfo(root: string, date: EtDate): DayInfo | null;
  /** The day's raw L1 and L2 rows of the minutes [from, to] (columns of store.ts L1_COLUMNS, L2_COLUMNS). */
  bookRows(root: string, date: EtDate, from: number, to: number): Promise<{ l1: Columns | null; l2: Columns | null }>;
  /** How many L1 and L2 rows bookRows would return for the same minutes (the minute index; nothing decoded). */
  bookRowCount(root: string, date: EtDate, from: number, to: number): number;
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
  /** The row cap (default LEVEL_ROW_CAP). */
  rowCap?: number;
}

const sideOf = (s: number): LevelPrint["side"] => (s === 1 ? "buy" : s === -1 ? "sell" : null);
/** A tape print as get_level_flow takes it: side code 2 is an opening auction print (no side, not a gap; tape.ts). */
const printOf = (t: number, price: number, size: number, s: number): LevelPrint => (s === 2 ? { t, price, size, side: null, auction: true } : { t, price, size, side: sideOf(s) });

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
  const session0 = session ? session[0] : start;
  const warmFrom = Math.max(session0, start - LEVEL_WARMUP_MS);
  // The approach looks back at most BEFORE_LOOKBACK_MINUTES from since, inside the session; holes are found over both.
  const lookFrom = Math.max(session0, minuteOf(since) - BEFORE_LOOKBACK_MINUTES * MINUTE_MS);
  const holeFrom = Math.min(warmFrom, lookFrom);
  const dates = [...new Set([etDate(holeFrom), etDate(warmFrom), etDate(asOf)])];
  const infos = new Map(dates.map((d) => [d, src.dayInfo(root, d)] as const));
  for (const [date, info] of infos) {
    if (date < etDate(warmFrom)) continue; // a day only the approach's look-back reaches
    if (!info || !info.l2) reasons.push(`no depth (L2) data for ${date}`);
    if (info && info.contract !== code) reasons.push(`the stored book of ${date} is another contract month (${info.contract ?? "none"})`);
  }
  // A data hole: a minute in the session, ended by asOf, with no L1 row. In the window it makes the result incomplete;
  // before it, the book (and the approach) start again after it.
  const inSessions = (ms: number) => [...infos.values()].some((info) => !!info && info.sessions.some(([x, y]) => ms >= x && ms < y));
  const hasRows = (m: number) => !!infos.get(etDate(m))?.l1Minutes.has(m);
  const holes: number[] = [];
  for (let m = minuteOf(holeFrom); m + MINUTE_MS <= asOf; m += MINUTE_MS) if (m >= session0 && inSessions(m) && !hasRows(m)) holes.push(m);
  if (holes.some((m) => m + MINUTE_MS > start)) reasons.push("the store has no data for part of the window (a gap in the data)");
  const earlier = holes.filter((m) => m + MINUTE_MS <= start);
  const cleanFrom = earlier.length ? Math.max(warmFrom, earlier[earlier.length - 1] + MINUTE_MS) : warmFrom;
  // L1 silence, below a minute (live's 10 s silence rule): any span over SILENCE_MS inside the window with no L1 row,
  // or none in the SILENCE_MS before asOf, makes the result incomplete.
  let lastL1 = cleanFrom * 1000;
  let silent = false;
  const heard = (us: number) => {
    if (us > start * 1000 && us - lastL1 > LEVEL_SILENCE_MS * 1000) silent = true;
    lastL1 = us;
  };
  // The book: the L1 and L2 rows from cleanFrom through asOf (never after it), read a few minutes at a time.
  const asked = a.prices.map((p) => Math.round(onGrid(p, tick) / tick));
  const book = new VisibleBook(tick, new Set(asked));
  const q: QuoteState = { bid: null, bidSize: null, ask: null, askSize: null };
  const cap = a.rowCap ?? LEVEL_ROW_CAP;
  let rows = 0;
  // One read per ET day (a chunked read decodes the day's pages again for every chunk), capped in rows.
  const readDates = [...new Set([etDate(cleanFrom), etDate(asOf)])];
  for (const date of readDates) {
    const info = infos.get(date) ?? src.dayInfo(root, date);
    if (!info || rows > cap) continue;
    // The cap is checked on the minute index before anything is decoded.
    rows += src.bookRowCount(root, date, cleanFrom, asOf);
    if (rows > cap) break;
    const { l1, l2 } = await src.bookRows(root, date, cleanFrom, asOf);
    const n1 = l1 ? l1.ts.length : 0;
    const n2 = l2 ? l2.ts.length : 0;
    // The rows used: from cleanFrom through asOf (µs), inside one of the day's sessions.
    const lo = cleanFrom * 1000;
    const hi = asOf * 1000;
    const spans = info.sessions.map(([x, y]) => [x * 1000, y * 1000] as const);
    const use = (us: number) => {
      if (us < lo || us > hi) return false;
      for (const [x, y] of spans) if (us >= x && us < y) return true;
      return false;
    };
    let i = 0;
    let j = 0;
    for (;;) {
      const t1 = l1 && i < n1 ? l1.ts[i] : Infinity;
      const t2 = l2 && j < n2 ? l2.ts[j] : Infinity;
      if (t1 === Infinity && t2 === Infinity) break;
      // L1 before L2 at the same µs, as the flow engine reads them (flowstore.ts#computeFlowDay).
      if (t1 <= t2) {
        const c = l1 as Columns;
        const k = c.type[i];
        const used = use(t1);
        if (used) heard(t1);
        if ((k === 0 || k === 1) && used) {
          if (k === 0) {
            q.bid = c.price[i];
            q.bidSize = c.vol[i];
          } else {
            q.ask = c.price[i];
            q.askSize = c.vol[i];
          }
          book.quote(t1, q);
        }
        i++;
      } else {
        const c = l2 as Columns;
        const act = c.act[j];
        const side = c.side[j];
        if ((act === 0 || act === 1 || act === 2) && (side === 0 || side === 1) && use(t2)) book.level(t2, side === 0 ? "bid" : "ask", c.price[j], c.vol[j], act);
        j++;
      }
    }
  }
  book.flush();
  if (silent || asOf * 1000 - lastL1 > LEVEL_SILENCE_MS * 1000) reasons.push(`the data has no L1 row for over ${LEVEL_SILENCE_MS / 1000} s in the window (a gap in the data)`);
  if (rows > cap) reasons.push(`the window needs more than ${cap} book rows: ask a shorter one`);
  if (book.validFrom === null || book.validFrom > since) reasons.push("the book was not valid (both sides seen) from the window's start");
  if (book.unknown.some((u) => u.t >= since && u.t <= asOf)) reasons.push("an asked level changed before its size was known (outside the warmup's view)");
  // Prints: the tape, minute by minute from start through asOf.
  const prints: LevelPrint[] = [];
  let missing = false;
  for (let m = minuteOf(start); m <= asOf; m += MINUTE_MS) {
    const p = src.printsIn(root, code, m);
    if (!p) {
      missing = true;
      continue;
    }
    for (let k = 0; k < p.t.length; k++) if (p.t[k] >= start && p.t[k] <= asOf) prints.push(printOf(p.t[k], p.price[k], p.size[k], p.side[k]));
  }
  if (missing) reasons.push("no trade tape for part of the window (not built, another contract month, or a day without L1)");
  // The approach: the last print at or before since, back through the session (across 00:00 ET), never before a data
  // hole (live: never across a gap), at most BEFORE_LOOKBACK_MINUTES back.
  const beforeSince = holes.filter((m) => m + MINUTE_MS <= since);
  const floor = Math.max(lookFrom, beforeSince.length ? beforeSince[beforeSince.length - 1] + MINUTE_MS : -Infinity);
  let before: LevelPrint | null = null;
  for (let m = minuteOf(since); !before && m >= floor; m -= MINUTE_MS) {
    const p = src.printsIn(root, code, m);
    if (!p) break;
    for (let k = p.t.length - 1; k >= 0; k--) {
      // floor is a minute boundary (a hole's end, since's minute less the look-back, or a session start): every print of
      // the minutes searched is at or after it.
      if (p.t[k] <= since) {
        before = printOf(p.t[k], p.price[k], p.size[k], p.side[k]);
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
  if (r.sideless) reasons.push("a print in a band had no known aggressor side");
  return { complete: reasons.length === 0, reasons, normal: r.normal, levels: r.levels };
}
