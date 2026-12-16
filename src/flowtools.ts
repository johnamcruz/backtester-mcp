import {
  EMPTY_BAR_FLOW,
  EMPTY_BAR_READS,
  MINUTE_MS,
  barFlow,
  barReads,
  cumulativeDeltas,
  flowWindow,
  recentSpansRead,
  recentVolumeSums,
  rthCumulativeDeltas,
  sessionVolumeNormals,
  rthWindow,
  type BarFlow,
  type BarReads,
  type MinuteRecord,
} from "./orderflow.js";
import { tradingDayStart } from "./risk.js";


/**
 * get_bars' opt-in order flow, as projectx-mcp's src/flowtools.ts#barsWithFlow:
 * each bar [t, t + span) gets the sum of its minute rows (barFlow), plus trade
 * OFI and delta over the last n spans for each n in `windows`; only minute and
 * hour bars carry it; when flow is unavailable every bar gets empty flow and
 * `orderFlow.note` says why. The minutes come from the derived store's flow
 * (flowstore.ts) instead of a live feed.
 */

/**
 * Micro roots whose bars carry the full-size contract's flow (flowtools.ts#FLOW_SOURCE_ROOT):
 * MNQ bars carry NQ's, MES bars ES's (the local data has no ES: those get none).
 */
export const FLOW_SOURCE_ROOT: Readonly<Record<string, string>> = Object.freeze({ MNQ: "NQ", MES: "ES" });

/** The contract whose flow a contract's bars carry: BT.MNQ.M24 -> BT.NQ.M24, BT.MES -> BT.ES; any other, itself. */
export function flowSourceContract(contractId: string): string {
  const parts = contractId.split(".");
  const src = parts.length >= 2 ? FLOW_SOURCE_ROOT[parts[1]] : undefined;
  if (!src) return contractId;
  parts[1] = src;
  return parts.join(".");
}

export const COMPLETE =
  "complete=true means: every minute of the bar is in the derived store's order flow, ended by the replay clock, with L1 data in it (a quote change or a trade), " +
  "on the contract the bar belongs to (the roll table; not in an exception stretch), and every print sided or the session's opening auction print " +
  "(its first print at or after 18:00 ET: matched in the auction, it has no side and counts in volume only). " +
  "Sides are inferred (the quote rule against the L1 quote in force strictly before the print, else the tick rule): history has no aggressor flag. " +
  "Times are exchange times. imbalance is null on days without L2 data. " +
  "ofiQuote is unvalidated: how history's L1 updates group into live's per-message book states is not calibrated yet. " +
  "Use a bar only when all its minutes are complete.";


export type FlowWindows = Record<string, { ofiTrade: number | null; delta: number | null }>;
export type BarWithFlow<B> = B & { flow: BarFlow & BarReads & { windows: FlowWindows } };

/**
 * cvd and rthCvd are given for bars of the sessions of this many calendar days before now's trading day, and of that
 * day (projectx-mcp flowtools.ts#SESSION_READ_DAYS). There "now" is the replay clock, so a replayed run sees exactly
 * the reach live would have had at that moment. Live's bound exists to cap work; here it is kept for parity, so a
 * reader sees the same nulls at the same age.
 */
export const SESSION_READ_DAYS = 4;

/** The span of bar starts whose cvd and rthCvd are served at `now` (flowtools.ts#withFlow): last minute in [floor, ceil). */
export function sessionReach(now: number): { floor: number; ceil: number } {
  const today = tradingDayStart(new Date(now)).getTime();
  // 2 h of slack for a DST change, as live.
  const floor = tradingDayStart(new Date(today - SESSION_READ_DAYS * 24 * 3600_000 + 2 * 3600_000)).getTime();
  return { floor, ceil: today + 2 * 24 * 3600_000 };
}

/** The first minute the session sums need: the start of the earliest in-reach session of a bar (null: no bar is in reach). */
export function sessionReadFrom(bars: Array<{ t: string }>, minutes: number, now: number): number | null {
  const { floor, ceil } = sessionReach(now);
  const starts = bars.map((b) => Date.parse(b.t)).filter((t) => Number.isFinite(t) && t + (minutes - 1) * MINUTE_MS >= floor && t + (minutes - 1) * MINUTE_MS < ceil);
  return starts.length ? Math.max(floor, tradingDayStart(new Date(Math.min(...starts))).getTime()) : null;
}

/** Minutes a bar size spans (minute and hour bars); null for units that carry no flow. */
export function spanMinutes(unit: string, unitNumber: number): number | null {
  return unit === "minute" ? unitNumber : unit === "hour" ? unitNumber * 60 : null;
}

/**
 * The minutes [from, to] the bars' flow and windows read (null: no bar has a usable time): back far enough for the
 * deepest window and for the RECENT_BARS spans before the first bar (volumeVsRecent; none for bars too long to have them), as live's withFlow.
 */
export function flowRange(bars: Array<{ t: string }>, minutes: number, windows: number[]): { from: number; to: number } | null {
  const span = minutes * MINUTE_MS;
  const starts = bars.map((b) => Date.parse(b.t)).filter(Number.isFinite);
  if (!starts.length) return null;
  const deepest = Math.max(1, ...windows);
  return { from: Math.min(...starts) - Math.max(deepest - 1, recentSpansRead(minutes)) * span, to: Math.max(...starts) + span - MINUTE_MS };
}

/** Every bar with empty flow and null windows. */
export function plainFlow<B extends { t: string }>(bars: B[], windows: number[]): Array<BarWithFlow<B>> {
  const noWindows = () => Object.fromEntries(windows.map((n) => [String(n), { ofiTrade: null, delta: null }]));
  return bars.map((b) => ({ ...b, flow: { ...EMPTY_BAR_FLOW, ...EMPTY_BAR_READS, windows: noWindows() } }));
}

/**
 * The bars with their flow from the minute records (flowtools.ts#withFlow). `now` is the replay clock (the reach of
 * cvd and rthCvd, sessionReach) and `tick` the flow source's tick size (the stacked fields need it; poc does not).
 * `byMinute` must hold the minutes of the bars (from flowRange: with the RECENT_BARS spans before them) and, for cvd and rthCvd, every minute from sessionReadFrom() on. The
 * result's `sessionNote` is set when a bar falls outside the reach (live's `orderFlow.sessionNote`).
 */
export function flowBars<B extends { t: string }>(
  byMinute: ReadonlyMap<number, MinuteRecord>,
  bars: B[],
  minutes: number,
  windows: number[],
  largePrint: number,
  reads: { now: number; tick: number | null },
): { bars: Array<BarWithFlow<B>>; sessionNote?: string } {
  const span = minutes * MINUTE_MS;
  const memo = new Map<number, BarFlow>();
  const spanFlow = (start: number) => {
    let f = memo.get(start);
    if (!f) memo.set(start, (f = barFlow(byMinute, start, minutes, largePrint)));
    return f;
  };
  const lastOf = (start: number) => start + (minutes - 1) * MINUTE_MS;
  const { floor, ceil } = sessionReach(reads.now);
  const inReach = (start: number) => Number.isFinite(start) && lastOf(start) >= floor && lastOf(start) < ceil;
  const starts = bars.map((b) => Date.parse(b.t)).filter(Number.isFinite);
  const reach = starts.filter(inReach);
  let cvd = new Map<number, number | null>();
  let rthCvd = new Map<number, number | null>();
  const sessions: Array<{ start: number; open: number; close: number }> = [];
  if (reach.length) {
    const sessionFrom = Math.max(floor, tradingDayStart(new Date(Math.min(...reach))).getTime());
    const sessionTo = Math.max(...reach.map(lastOf));
    cvd = cumulativeDeltas(byMinute, sessionFrom, sessionTo);
    rthCvd = rthCumulativeDeltas(byMinute, sessionFrom, sessionTo);
    for (let s = sessionFrom; s <= sessionTo; s = tradingDayStart(new Date(s + 30 * 3600_000)).getTime()) sessions.push({ start: s, ...rthWindow(s) });
  }
  // Every bar in reach has a session starting at or before its last minute (the list starts at the earliest such session).
  const sessionOf = (last: number) => {
    let found: (typeof sessions)[number] | null = null;
    for (const x of sessions) if (x.start <= last) found = x;
    return found;
  };
  // The session's normal volume per minute before each in-reach bar (the stacked runs' VsNormal; flowtools.ts#withFlow), one pass for all of them.
  const normals = sessionVolumeNormals(byMinute, reach, minutes);
  // The volume of the RECENT_BARS spans before each bar (volumeVsRecent; flowtools.ts#withFlow), from the same minutes as the bars.
  const recent = recentVolumeSums(spanFlow, starts, minutes);
  const out = bars.map((b) => {
    // A time that does not parse (NaN) finds no minutes: empty flow and null windows.
    const start = Date.parse(b.t);
    const f = spanFlow(start);
    const r = f.complete ? barReads(byMinute, start, minutes, f.vwap, reads.tick, cvd, rthCvd, inReach(start) ? sessionOf(lastOf(start)) : null, normals.get(start) ?? null, recent.get(start) ?? null) : { ...EMPTY_BAR_READS };
    return { ...b, flow: { ...f, ...r, windows: Object.fromEntries(windows.map((n) => [String(n), flowWindow(spanFlow, start, span, n)])) } };
  });
  const sessionNote =
    reach.length < starts.length
      ? `cvd and rthCvd are given only for bars of the last ${SESSION_READ_DAYS} calendar days' sessions (from ${new Date(floor).toISOString()}); other bars have them null.`
      : undefined;
  return { bars: out, ...(sessionNote ? { sessionNote } : {}) };
}
