import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { BarSeries, MINUTE } from "./bars.js";
import { etDate, etDayBounds, sessionsOf, type EtDate } from "./calendar.js";
import { EMPTY_QUOTE, normalizeL1, normalizeL2, queueAhead, type DepthEvent, type MinuteBars, type QuoteEvent, type QuoteState, type TradeEvent } from "./events.js";
import { ParquetFile } from "./parquet.js";
import type { DayInfo } from "./levelstore.js";
import { firstAt, readTape, type Tape } from "./tape.js";
import { FLOW_FORMAT, flowRecords, readFlowDay, type FlowDay, type FlowSummary } from "./flowstore.js";
import { quarantineHashOf, type Conflict, type MinuteRun, type Outside, type Quarantined } from "./dayassign.js";
import type { MinuteRecord } from "./orderflow.js";
import { scheduleOf, type RollSchedule, type RollTable } from "./rolltable.js";

/**
 * The precomputed store: raw one-minute bars of the local NQ order-book data
 * (built from L1 trades by `build-store`), per ET day, with an index into the
 * source parquet for the day's events. Layout, under BACKTESTER_DATA_DIR:
 *
 *   derived/<ROOT>/manifest.json          what was built: months, days, gaps, the roll table, contracts
 *   derived/<ROOT>/days/YYYY-MM-DD.json.gz one ET day: its bars, event index, quote states
 *   derived/<ROOT>/flow/YYYY-MM-DD.json.gz one ET day's order flow per minute (flowstore.ts)
 *   derived/<ROOT>/assign/YYYYMM.json      one month's day assignment report (dayassign.ts), for the manifest
 *
 * Which contract a bar belongs to comes only from the reviewed roll table
 * (rolltable.ts), applied to each minute.
 *
 * Only NQ has order-book data; MNQ reads NQ's (MNQ tracks NQ).
 */

export const STORE_FORMAT = 2;
/**
 * Flow day files kept decoded per DerivedStore (least recently used out first). A trading harness asks for about 21
 * days of hour bars every cycle (30 ET days with weekends, plus the session read-back), so the bound covers at least 32
 * ET days: below it every call re-decodes every day (447 hour bars: 93 -> 201 ms). A decoded day is about 3.5 MB of heap
 * (per-minute columns with volume at price; measured on March 2024), so 48 days stay under ~170 MB however long a replay runs.
 */
export const FLOW_DAYS_CACHED = 48;
export const L1_COLUMNS = ["ts", "type", "price", "vol"];
export const L2_COLUMNS = ["ts", "side", "price", "vol", "depth", "act"];

/** Where one day's rows sit in the source, and its minute index ([minute open ms, first row]). */
export interface SourceRef {
  /** Relative to the source folder, e.g. "l1/202403.parquet". */
  file: string;
  /** The parquet file's size and modification time, so a changed source is rebuilt. */
  size: number;
  mtime: number;
  rowGroup: number;
  rows: number;
  /** Rows inside the day's Globex hours (the rest are dropped: out of the ET day, weekend, daily break). */
  kept: number;
  index: Array<[number, number]>;
}

export interface DayFile {
  format: number;
  root: string;
  date: EtDate;
  /** The roll table's contract at the day's 00:00 ET (null: none), e.g. "M24". */
  contract: string | null;
  /** Globex hours of the day, UTC ms; rows outside them are dropped. */
  sessions: Array<[number, number]>;
  l1: (SourceRef & { trades: number }) | null;
  l2: SourceRef | null;
  /** The best-quote state at the day's first kept row (carried over midnight within a session) and after its last. */
  quoteStart: QuoteState;
  quoteEnd: QuoteState;
  bars: MinuteBars;
}

export interface DaySummary {
  contract: string | null;
  l1Rows: number;
  l1Kept: number;
  trades: number;
  bars: number;
  l2Rows: number | null;
  l2Kept: number | null;
}

export interface Manifest {
  format: number;
  root: string;
  /** The source folder (l1/ and l2/ monthly parquet) the store was built from. */
  source: string;
  /** Months (YYYYMM) whose L1 file was read; the store covers their ET days. */
  months: string[];
  /** Months asked for with no L1 file. */
  missingMonths: string[];
  days: Record<EtDate, DaySummary>;
  /**
   * Weekdays of built months without L1 trades / without L2 rows (full holidays listed apart), and
   * `minutes`: runs of the minutes the market was expected to trade (calendar.ts#expectedRanges: Globex
   * hours and the reviewed CME holiday calendar) without a single L1 row, oldest first.
   */
  gaps: { l1: EtDate[]; l2: EtDate[]; holidays: EtDate[]; minutes: MinuteRun[] };
  /**
   * How source row groups were assigned to ET days (dayassign.ts): every date two row groups had rows on
   * (the one kept, the others' rows there left out), every row group with more than 1% of its rows outside
   * its own day, the quarantined row groups left out (quarantine-nq.ts, with its hash), and built months
   * without an assignment report (built before reports existed: rebuild them).
   */
  assignment: { conflicts: Conflict[]; outside: Outside[]; quarantined: Quarantined[]; quarantineHash: string; unchecked: string[] };
  /** The roll table the bars are assigned by, with its hash (runs pin it). */
  rollTable: RollTable & { hash: string };
  /** Day files left out: unreadable, or built from a source file that has changed or is gone since. */
  dropped: Array<{ date: EtDate; reason: string }>;
  /** Per contract code: its first and last bar, bar count and the days holding them. */
  contracts: Record<string, { first: string; last: string; bars: number; days: EtDate[] }>;
  /** The order flow built (flowstore.ts): its format and the days whose flow is current. Absent: none built. */
  flow?: FlowSummary;
  /** The days with a current trade tape (tape.ts; BACKTESTER_FILL_MODEL "queue" fills at trade time on these only). */
  tape?: { format: number; days: EtDate[] };
}

export const storeDir = (dataDir: string, root: string) => join(dataDir, "derived", root);
export const manifestPath = (dataDir: string, root: string) => join(storeDir(dataDir, root), "manifest.json");
export const dayPath = (dataDir: string, root: string, date: EtDate) => join(storeDir(dataDir, root), "days", `${date}.json.gz`);
export const assignPath = (dataDir: string, root: string, month: string) => join(storeDir(dataDir, root), "assign", `${month}.json`);
/** Present while build-store rewrites the store (written first, removed after the new manifest): the store isn't used then. */
export const buildingPath = (dataDir: string, root: string) => join(storeDir(dataDir, root), "building.json");

/** How to rebuild a refused store. */
export const REBUILD_HINT =
  "Rebuild it over all its months: npm run build-store -- --from <first YYYYMM> --to <last YYYYMM> (unchanged days are skipped); or set BACKTESTER_STORE=off to use the CSV series on purpose.";

/** Write via a temp file and rename, so a reader never sees half a file. */
export function writeAtomic(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function writeDay(dataDir: string, day: DayFile): void {
  writeAtomic(dayPath(dataDir, day.root, day.date), gzipSync(JSON.stringify(day)));
}

/** A day file, or null when there is none or it is of another format. Throws when it is unreadable (truncated). */
export function readDay(dataDir: string, root: string, date: EtDate): DayFile | null {
  const p = dayPath(dataDir, root, date);
  if (!existsSync(p)) return null;
  let d: DayFile;
  try {
    d = JSON.parse(gunzipSync(readFileSync(p)).toString("utf8")) as DayFile;
  } catch (e) {
    throw new Error(`unreadable store day file ${p}: ${(e as Error).message}`);
  }
  return d.format === STORE_FORMAT ? d : null;
}

/** Dates of the day files present, oldest first. */
export function listDays(dataDir: string, root: string): EtDate[] {
  const dir = join(storeDir(dataDir, root), "days");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d{4}-\d\d-\d\d\.json\.gz$/.test(f))
    .map((f) => f.slice(0, 10))
    .sort();
}

export function readManifest(dataDir: string, root: string): Manifest | null {
  const p = manifestPath(dataDir, root);
  if (!existsSync(p)) return null;
  const m = JSON.parse(readFileSync(p, "utf8")) as Manifest;
  return m.format === STORE_FORMAT ? m : null;
}

/** The data's contract for each bar of a day, from the roll table (null: no contract). */
export function barContracts(day: DayFile, schedule: RollSchedule): Array<string | null> {
  return day.bars.t.map((t) => schedule.dataContractAt(t));
}

/**
 * A day of the store without order-book data (the manifest's gaps.l1: no trade, no day file) served from the root's
 * price CSV instead: the front contract's minutes of that day (roll table), the CSV's back-adjusted prices less the
 * contract's constant adjustment (the CSV's close minus the raw close, the same on every day the data is on the
 * contract: measured on the nearest store days of the contract before and after), volume as is, no order flow.
 */
export interface PriceFallback {
  date: EtDate;
  code: string;
  /** CSV minus raw, in price; subtracted from the CSV's OHLC. */
  offset: number;
  /** The neighbouring store days it was measured on, each with its offset and the share of matched minutes at it. */
  measured: Array<{ date: EtDate; offset: number; share: number; minutes: number }>;
  /** The day's served minutes of the CSV, as the CSV has them (not yet adjusted), oldest first. */
  rows: BarSeries;
}

/** One gap day as get_server_config.dataGaps lists it: bars from the price CSV (bars: true) or none at all. */
export interface DataGap {
  day: EtDate;
  bars: boolean;
  flow: false;
}

export interface DayEvents {
  trades: TradeEvent[];
  quotes: QuoteEvent[];
  depth: DepthEvent[];
}

/**
 * Reads the derived store of BACKTESTER_DATA_DIR (once per process, like the
 * CSV files): which contracts the clock sees, a contract's raw bars, and a
 * day's normalized events from the source parquet.
 */
export class DerivedStore {
  private readonly manifests = new Map<string, Manifest | null>();
  private readonly refusals = new Map<string, string | null>();
  private readonly hashes = new Map<string, string | null>();
  private readonly series = new Map<string, BarSeries>();
  private readonly flowDays = new Map<string, FlowDay | null>();
  private readonly fallbacks = new Map<string, PriceFallback | null>();
  /** One decoded trade tape per root (the day the fill loop is on): "root.date" -> the tape and the day's contract. */
  private readonly tapes = new Map<string, { key: string; tape: Tape | null; contract: string | null }>();
  /** levelstore.ts's day facts, a few days held. */
  private readonly dayInfos = new Map<string, DayInfo | null>();

  constructor(
    private readonly dataDir: string,
    /** Overrides the manifest's source folder for event reads (BACKTESTER_ORDERBOOK_DIR). */
    private readonly sourceDir: string | null = null,
    /** The root's price CSV (back-adjusted, continuous), for the store's days without order-book data; null: none. */
    private readonly prices: ((root: string, from: number, to: number) => BarSeries | null) | null = null,
    /** How many decoded flow days to keep (least recently used out first). */
    private readonly flowDaysCached: number = FLOW_DAYS_CACHED,
    /** The page-location cache of the order-book reads (parquet.ts); null: none. */
    private readonly pageCacheDir: string | null = null,
  ) {}

  /** The decoded flow days held, least recently used first ("root.date"). */
  flowDayKeys(): string[] {
    return [...this.flowDays.keys()];
  }

  /** The number of decoded flow days held (a bound of `flowDaysCached`). */
  flowDaysHeld(): number {
    return this.flowDays.size;
  }

  /** The manifest's gap days (gaps.l1) the store has no bars for, oldest first. */
  private gapDays(root: string): EtDate[] {
    const m = this.manifest(root);
    return m ? m.gaps.l1.filter((date) => !m.days[date]?.bars) : [];
  }

  /** The contracts the roll table puts the data on during a day's Globex hours (the roll table only: no CSV read). */
  private codesOf(date: EtDate, schedule: RollSchedule): string[] {
    const codes = new Set<string>();
    for (const [a, b] of sessionsOf(date)) {
      for (const seg of schedule.segments) if (seg.contract !== null && seg.from < b && seg.to > a) codes.add(seg.contract);
    }
    return [...codes];
  }

  /**
   * One gap day's bars of `code` from the price CSV (PriceFallback), or null: the CSV has no minute of the day's
   * Globex hours on `code`, or `code` has no store day to measure its adjustment on (the day has no bars at all).
   * Reads only the day's rows and the neighbouring store days' rows from the CSV (BarStore.slice), never the file whole.
   */
  private fallbackFor(root: string, date: EtDate, code: string): PriceFallback | null {
    const key = `${root}.${date}.${code}`;
    if (this.fallbacks.has(key)) return this.fallbacks.get(key) ?? null;
    let out: PriceFallback | null = null;
    const m = this.manifest(root);
    const schedule = scheduleOf(root);
    const { start, end } = etDayBounds(date);
    const day = m && schedule ? this.prices?.(root, start, end) ?? null : null;
    if (m && schedule && day) {
      const sessions = sessionsOf(date);
      const keep: number[] = [];
      for (let i = 0; i < day.length; i++) {
        const t = day.t[i];
        if (sessions.some(([a, b]) => t >= a && t < b) && schedule.dataContractAt(t) === code) keep.push(i);
      }
      if (keep.length) {
        const days = m.contracts[code]?.days ?? [];
        const before = [...days].reverse().find((d) => d < date);
        const after = days.find((d) => d > date);
        const measured = [before, after].filter((d): d is EtDate => !!d).map((d) => ({ date: d, ...this.adjustment(root, code, d, schedule) })).filter((x) => x.minutes > 0);
        if (measured.length) {
          const pick = (col: Float64Array) => Float64Array.from(keep, (i) => col[i]);
          out = { date, code, offset: measured[0].offset, measured, rows: new BarSeries(pick(day.t), pick(day.o), pick(day.h), pick(day.l), pick(day.c), pick(day.v)) };
        }
      }
    }
    this.fallbacks.set(key, out);
    return out;
  }

  /** The CSV's close minus the store's on a store day's minutes of `code`: the most common difference (ticks), its share. */
  private adjustment(root: string, code: string, date: EtDate, schedule: RollSchedule): { offset: number; share: number; minutes: number } {
    const day = readDay(this.dataDir, root, date);
    const counts = new Map<number, number>();
    let n = 0;
    const t = day?.bars.t ?? [];
    // Only the CSV rows over the day's own minutes are needed.
    const csv = t.length ? this.prices?.(root, t[0], t[t.length - 1] + 1) ?? null : null;
    if (day && csv) {
      const owner = barContracts(day, schedule);
      for (let i = 0; i < day.bars.t.length; i++) {
        if (owner[i] !== code) continue;
        const k = csv.lowerBound(day.bars.t[i]);
        if (k >= csv.length || csv.t[k] !== day.bars.t[i]) continue;
        const d = Math.round((csv.c[k] - day.bars.c[i]) * 4) / 4;
        counts.set(d, (counts.get(d) ?? 0) + 1);
        n++;
      }
    }
    const [offset, hits] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [0, 0];
    return { offset, share: n ? Math.round((hits / n) * 1000) / 1000 : 0, minutes: n };
  }

  /**
   * The store's gap days (gaps.l1), optionally only those from `from` to `to` (inclusive): each with whether the price
   * CSV serves its bars; none has order flow. Reads only those days' rows of the CSV.
   */
  dataGaps(root: string, from: EtDate | null = null, to: EtDate | null = null): DataGap[] {
    const m = this.manifest(root);
    const schedule = scheduleOf(root);
    if (!m || !schedule) return [];
    const stored = new Set(this.gapDays(root));
    return m.gaps.l1
      .filter((day) => (from === null || day >= from) && (to === null || day <= to))
      .map((day) => ({ day, bars: stored.has(day) && this.codesOf(day, schedule).some((code) => this.fallbackFor(root, day, code)), flow: false as const }));
  }

  /**
   * The root's manifest, read once; null when there is no store, or when the store
   * is refused (`refusal` says why): a build is running or was interrupted, it is
   * of another store format, built with another roll table (its contract
   * index would be wrong) or another quarantine table (it could serve mistimed
   * rows), or some of its months weren't assigned by the current day assignment.
   */
  manifest(root: string): Manifest | null {
    if (!this.manifests.has(root)) {
      const p = manifestPath(this.dataDir, root);
      const text = existsSync(p) ? readFileSync(p, "utf8") : null;
      let m: Manifest | null = null;
      let refused: string | null = null;
      try {
        m = text === null ? null : (JSON.parse(text) as Manifest);
      } catch {
        refused = "manifest unreadable";
      }
      const schedule = scheduleOf(root);
      if (existsSync(buildingPath(this.dataDir, root))) refused = "a build-store run is in progress or was interrupted";
      else if (!m) {
        // No store, or an unreadable manifest (refused above).
      } else if (m.format !== STORE_FORMAT) refused = `store format ${m.format}, not ${STORE_FORMAT}`;
      else if (!schedule || m.rollTable?.hash !== schedule.hash) refused = "built with another roll table";
      else if (!m.assignment) refused = "built before day assignment (no assignment in manifest)";
      else if (m.assignment.quarantineHash !== quarantineHashOf(root)) refused = "built with another quarantine table";
      else if (m.assignment.unchecked.length) refused = `months ${m.assignment.unchecked.join(", ")} not assigned by the current day assignment`;
      if (refused) {
        process.stderr.write(`[backtester-mcp] the derived store ${storeDir(this.dataDir, root)} is not used: ${refused}. ${REBUILD_HINT}\n`);
        m = null;
      }
      this.refusals.set(root, refused);
      this.manifests.set(root, m);
      this.hashes.set(root, m && text ? createHash("sha256").update(text).digest("hex") : null);
    }
    return this.manifests.get(root) ?? null;
  }

  /** Why the root's store exists but isn't used, or null (no store, or a usable one). */
  refusal(root: string): string | null {
    this.manifest(root);
    return this.refusals.get(root) ?? null;
  }

  /** The sha256 of the root's manifest file as read (runs pin it), or null without a usable one. */
  manifestHash(root: string): string | null {
    this.manifest(root);
    return this.hashes.get(root) ?? null;
  }

  /** Whether the store covers `ms` for `root`: it falls on an ET day of a built month, inside the roll table. */
  covers(root: string, ms: number): boolean {
    const m = this.manifest(root);
    return !!m && m.months.includes(etDate(ms).slice(0, 7).replace("-", "")) && !!scheduleOf(root)?.covers(ms);
  }

  /** The front (active) contract code at `ms` when the store covers it (roll table), else null. */
  frontAt(root: string, ms: number): string | null {
    return this.covers(root, ms) ? (scheduleOf(root)?.activeAt(ms) ?? null) : null;
  }

  /** Moments in (from, to] when the root's data leaves a contract (roll table). */
  switchesBetween(root: string, from: number, to: number): Array<{ at: number; off: string }> {
    return this.manifest(root) ? (scheduleOf(root)?.switchesBetween(from, to) ?? []) : [];
  }

  has(root: string, code: string): boolean {
    return !!this.manifest(root)?.contracts[code];
  }

  /** A contract's raw one-minute bars: every built minute the data has on it, oldest first. */
  bars(root: string, code: string): BarSeries {
    const key = `${root}.${code}`;
    let s = this.series.get(key);
    if (s) return s;
    const m = this.manifest(root);
    const entry = m?.contracts[code];
    if (!m || !entry) throw new Error(`no stored bars for ${root} ${code}`);
    const cols: number[][] = [[], [], [], [], [], []];
    const push = (t: number, o: number, h: number, l: number, c: number, v: number) => {
      cols[0].push(t);
      cols[1].push(o);
      cols[2].push(h);
      cols[3].push(l);
      cols[4].push(c);
      cols[5].push(v);
    };
    // The days without order-book data the price CSV serves for this contract, merged in date order.
    const schedule = scheduleOf(root);
    const fills = schedule
      ? this.gapDays(root)
          .filter((date) => this.codesOf(date, schedule).includes(code))
          .flatMap((date) => this.fallbackFor(root, date, code) ?? [])
      : [];
    const fill = (f: PriceFallback) => {
      const r = f.rows;
      for (let i = 0; i < r.length; i++) push(r.t[i], r.o[i] - f.offset, r.h[i] - f.offset, r.l[i] - f.offset, r.c[i] - f.offset, r.v[i]);
    };
    let fi = 0;
    for (const date of entry.days) {
      while (fi < fills.length && fills[fi].date < date) fill(fills[fi++]);
      const day = readDay(this.dataDir, root, date);
      if (!day) throw new Error(`store day file ${date} of ${root} is missing or of another format: rebuild with build-store`);
      const owner = barContracts(day, scheduleOf(root) as RollSchedule);
      const b = day.bars;
      for (let i = 0; i < b.t.length; i++) {
        if (owner[i] !== code) continue;
        push(b.t[i], b.o[i], b.h[i], b.l[i], b.c[i], b.v[i]);
      }
    }
    while (fi < fills.length) fill(fills[fi++]);
    const [t, o, h, l, c, v] = cols.map((x) => Float64Array.from(x));
    s = new BarSeries(t, o, h, l, c, v);
    this.series.set(key, s);
    return s;
  }

  /**
   * A contract month's bars as live's history shows them (get_bars): live, every listed expiry trades at once, so
   * the new front's bars reach back before it became the front (its back-month trading). The local data holds the
   * front only, so before the data's switch to `code` (its roll in the table) its history is the previous
   * contract's bars shifted by the spread at the switch: `code`'s first bar's open minus the previous contract's
   * last close before it (adjacent minutes: every switch is at 00:00 ET, inside the overnight session). Minutes
   * where `code` has bars of its own before the switch (an exception stretch) keep them. One contract back: about
   * a quarter of history before the roll. Until `code`'s first bar after the switch is closed at `cutoff` the
   * spread isn't known, and only its own bars are served (no bar is made up from a later price). The prices are
   * tick multiples (a difference of two); the volume is the previous contract's (the front's activity). Fills,
   * quotes and settlement never read this: they use `bars` (only the contract's own data).
   */
  history(root: string, code: string, cutoff: number): BarSeries {
    const own = this.bars(root, code);
    const roll = scheduleOf(root)?.table.rolls.find((r) => r.to === code);
    if (!roll || !this.has(root, roll.from)) return own;
    const at = Date.parse(roll.at);
    const k = own.lowerBound(at);
    if (k >= own.length || own.t[k] + MINUTE > cutoff) return own;
    const key = `${root}.${code}.history`;
    const cached = this.series.get(key);
    if (cached) return cached;
    const prev = this.bars(root, roll.from);
    const j = prev.lowerBound(at) - 1;
    if (j < 0) return own;
    const spread = own.o[k] - prev.c[j];
    const cols: number[][] = [[], [], [], [], [], []];
    const push = (s: BarSeries, i: number, d: number) => {
      cols[0].push(s.t[i]);
      cols[1].push(s.o[i] + d);
      cols[2].push(s.h[i] + d);
      cols[3].push(s.l[i] + d);
      cols[4].push(s.c[i] + d);
      cols[5].push(s.v[i]);
    };
    // Merge, oldest first: the previous contract's minutes before the switch (shifted), and every own bar, which
    // wins a minute both have.
    let a = 0;
    for (let i = 0; i < own.length; i++) {
      while (a <= j && prev.t[a] < own.t[i]) push(prev, a++, spread);
      if (a <= j && prev.t[a] === own.t[i]) a++;
      push(own, i, 0);
    }
    while (a <= j) push(prev, a++, spread);
    const [t, o, h, l, c, v] = cols.map((x) => Float64Array.from(x));
    const s = new BarSeries(t, o, h, l, c, v);
    this.series.set(key, s);
    return s;
  }

  /**
   * The order-flow minute records of contract month `code` of `root` for minutes
   * [from, to] as of `cutoff` (flowstore.ts#flowRecords: nothing at or after the
   * cutoff is used). Null when the store has no current flow.
   */
  flowRecords(root: string, code: string, from: number, to: number, cutoff: number): { byMinute: Map<number, MinuteRecord>; missingDays: EtDate[] } | null {
    const m = this.manifest(root);
    const schedule = scheduleOf(root);
    if (m?.flow?.format !== FLOW_FORMAT || !schedule) return null;
    const read = (date: EtDate) => {
      const key = `${root}.${date}`;
      const held = this.flowDays.has(key);
      const day = held ? (this.flowDays.get(key) ?? null) : readFlowDay(this.dataDir, root, date);
      // Most recently used last; the oldest goes when over the bound.
      this.flowDays.delete(key);
      this.flowDays.set(key, day);
      while (this.flowDays.size > Math.max(1, this.flowDaysCached)) this.flowDays.delete(this.flowDays.keys().next().value as string);
      return day;
    };
    return flowRecords(read, m.flow, schedule, code, from, to, cutoff);
  }

  /**
   * One ET day's normalized events in [from, to) (UTC ms, default the whole
   * day), read from the source parquet: trades and quote states from L1
   * (the quote state replayed from the day's start), L2 changes through the
   * minute index. Rows outside the day's Globex hours are left out. It reads
   * whatever range it is asked for: a caller serving the model must clamp `to`
   * at the replay cutoff, and should cache decoded days. (get_bars' order flow
   * doesn't read events at call time: it is computed at build time, flowstore.ts.)
   */
  async events(root: string, date: EtDate, opts: { from?: number; to?: number; l2?: boolean } = {}): Promise<DayEvents> {
    const m = this.manifest(root);
    const day = readDay(this.dataDir, root, date);
    if (!m || !day) throw new Error(`no stored day ${date} for ${root}`);
    const src = this.sourceDir ?? m.source;
    const from = opts.from ?? -Infinity;
    const to = opts.to ?? Infinity;
    const inRange = (tUs: number) => tUs / 1000 >= from && tUs / 1000 < to;
    const out: DayEvents = { trades: [], quotes: [], depth: [] };
    if (day.l1) {
      const f = await ParquetFile.open(join(src, day.l1.file), { pageCacheDir: this.pageCacheDir });
      const cols = await f.read(day.l1.rowGroup, L1_COLUMNS, 0, Number.isFinite(to) ? rowAt(day.l1.index, Math.ceil(to / 60000) * 60000, day.l1.rows) : day.l1.rows);
      const l1 = normalizeL1(cols, day.sessions, day.quoteStart ?? EMPTY_QUOTE);
      out.trades = l1.trades.filter((e) => inRange(e.t));
      out.quotes = l1.quotes.filter((e) => inRange(e.t));
    }
    if (day.l2 && opts.l2 !== false) {
      const f = await ParquetFile.open(join(src, day.l2.file), { pageCacheDir: this.pageCacheDir });
      const a = Number.isFinite(from) ? rowAt(day.l2.index, Math.floor(from / 60000) * 60000, day.l2.rows) : 0;
      const b = Number.isFinite(to) ? rowAt(day.l2.index, Math.ceil(to / 60000) * 60000, day.l2.rows) : day.l2.rows;
      const cols = await f.read(day.l2.rowGroup, L2_COLUMNS, a, b);
      out.depth = normalizeL2(cols, day.sessions).filter((e) => inRange(e.t));
    }
    return out;
  }

  /** A day's sessions, whether it has L2 rows, its contract and its L1 minutes (levelstore.ts DayInfo); null: no stored day. Held per day. */
  dayInfo(root: string, date: EtDate): DayInfo | null {
    const k = `${root}.${date}`;
    if (!this.dayInfos.has(k)) {
      const day = readDay(this.dataDir, root, date);
      if (this.dayInfos.size >= 8) this.dayInfos.delete(this.dayInfos.keys().next().value as string);
      this.dayInfos.set(k, day ? { sessions: day.sessions, l2: !!day.l2 && day.l2.kept > 0, contract: day.contract, l1Minutes: new Set((day.l1?.index ?? []).map(([m]) => m)) } : null);
    }
    return this.dayInfos.get(k) ?? null;
  }

  /** How many L1 and L2 rows bookRows returns for the minutes from `from`'s to `to`'s, from the minute index (nothing read). */
  bookRowCount(root: string, date: EtDate, from: number, to: number): number {
    const day = readDay(this.dataDir, root, date);
    if (!day) return 0;
    const minute = (x: number) => Math.floor(x / 60000) * 60000;
    const n = (ref: SourceRef | null) => (ref ? rowAt(ref.index, minute(to) + 60000, ref.rows) - rowAt(ref.index, minute(from), ref.rows) : 0);
    return n(day.l1) + n(day.l2);
  }

  /**
   * A day's raw L1 and L2 rows of the minutes from `from`'s to `to`'s (UTC ms), through the minute index: the caller
   * filters by time (never past its clock) and by session (levelstore.ts). Null for a part the day doesn't have.
   */
  async bookRows(root: string, date: EtDate, from: number, to: number): Promise<{ l1: Record<string, Float64Array> | null; l2: Record<string, Float64Array> | null }> {
    const m = this.manifest(root);
    const day = readDay(this.dataDir, root, date);
    if (!m || !day) return { l1: null, l2: null };
    const src = this.sourceDir ?? m.source;
    const minute = (x: number) => Math.floor(x / 60000) * 60000;
    const read = async (ref: SourceRef | null, cols: string[]) => {
      if (!ref) return null;
      const f = await ParquetFile.open(join(src, ref.file), { pageCacheDir: this.pageCacheDir });
      return f.read(ref.rowGroup, cols, rowAt(ref.index, minute(from), ref.rows), rowAt(ref.index, minute(to) + 60000, ref.rows));
    };
    // The L2 rank (depth) is not read: the book is keyed by price.
    // L1 and L2 are read side by side (two files).
    const [l1, l2] = await Promise.all([read(day.l1, L1_COLUMNS), read(day.l2, L2_COLUMNS.filter((c) => c !== "depth"))]);
    return { l1, l2 };
  }

  /**
   * The prints of contract month `code` of `root` in the minute opening at `minute` (UTC ms), from the day's trade tape
   * (tape.ts), or null: no tape for that ET day (not built, stale, a day without L1), or the day's data is another
   * contract (the tape is the front month's). One decoded day is held per root.
   */
  printsIn(root: string, code: string, minute: number): { t: Float64Array; price: Float64Array; size: Uint32Array; side: Int8Array } | null {
    const date = etDate(minute);
    const key = `${root}.${date}`;
    let held = this.tapes.get(root);
    if (!held || held.key !== key) {
      const day = readDay(this.dataDir, root, date);
      const tape = day && day.l1 ? readTape(this.dataDir, root, date, { file: day.l1.file, rowGroup: day.l1.rowGroup, rows: day.l1.rows }) : null;
      held = { key, tape, contract: day ? day.contract : null };
      this.tapes.set(root, held);
    }
    const { tape, contract } = held;
    // Only the days the manifest lists (built with a current tape): a run pinned to the manifest fills the same way.
    const listed = this.manifest(root)?.tape?.days ?? [];
    if (!tape || contract !== code || !listed.includes(date)) return null;
    const a = firstAt(tape, minute);
    const b = firstAt(tape, minute + 60000);
    return { t: tape.t.subarray(a, b), price: tape.price.subarray(a, b), size: tape.size.subarray(a, b), side: tape.side.subarray(a, b) };
  }

  /**
   * The last print of contract `code` strictly before `t` (UTC ms), from the tape: the market at that moment. Searched in
   * the minute that opened at `minute` (the minute holding `t`) and then back, minute by minute, over at most
   * LAST_PRINT_LOOKBACK_MINUTES earlier minutes of the same ET day (one decoded tape day is held per root), so a moment on
   * a minute boundary reads the minute before, never the open of the minute after it. Null without a tape (as printsIn)
   * or with no print in the look-back: the bar's open is then the price.
   */
  lastPrint(root: string, code: string, t: number, minute: number): number | null {
    const date = etDate(minute);
    for (let k = 0; k <= LAST_PRINT_LOOKBACK_MINUTES; k++) {
      const m = minute - k * 60000;
      if (etDate(m) !== date) break;
      const p = this.printsIn(root, code, m);
      if (!p) return null;
      let last = -1;
      for (let i = 0; i < p.t.length && p.t[i] < t; i++) last = i;
      if (last >= 0) return p.price[last];
    }
    return null;
  }

  /**
   * The size resting ahead of a limit order placed at `t` (UTC ms) at `price` on `side` of `root`'s book on ET day
   * `date` (events.ts#queueAhead), from the L1 quotes and L2 changes in the QUEUE_WINDOW_MS before `t` (the quote state
   * rebuilt from the window's first quotes). Null when the day has no order-book data or the book doesn't show the price.
   */
  async queueAt(root: string, date: EtDate, t: number, side: 0 | 1, price: number): Promise<number | null> {
    const m = this.manifest(root);
    const day = readDay(this.dataDir, root, date);
    if (!m || !day || !day.l1) return null;
    const src = this.sourceDir ?? m.source;
    const from = t - QUEUE_WINDOW_MS;
    const minute = (x: number) => Math.floor(x / 60000) * 60000;
    const inWindow: Array<[number, number]> = day.sessions.map(([a, b]) => [Math.max(a, from), Math.min(b, t)] as [number, number]).filter(([a, b]) => a < b);
    if (!inWindow.length) return null;
    const f1 = await ParquetFile.open(join(src, day.l1.file), { pageCacheDir: this.pageCacheDir });
    const c1 = await f1.read(day.l1.rowGroup, L1_COLUMNS, rowAt(day.l1.index, minute(from), day.l1.rows), rowAt(day.l1.index, minute(t) + 60000, day.l1.rows));
    const quote = normalizeL1(c1, inWindow, EMPTY_QUOTE, { quotes: false }).end;
    let depth: DepthEvent[] = [];
    if (day.l2) {
      const f2 = await ParquetFile.open(join(src, day.l2.file), { pageCacheDir: this.pageCacheDir });
      const c2 = await f2.read(day.l2.rowGroup, L2_COLUMNS, rowAt(day.l2.index, minute(from), day.l2.rows), rowAt(day.l2.index, minute(t) + 60000, day.l2.rows));
      depth = normalizeL2(c2, inWindow);
    }
    return queueAhead(quote, depth, side, price);
  }
}

/** How far back queueAt reads the book before an order: the quote state and the L2 levels last changed in it. */
export const QUEUE_WINDOW_MS = 5 * 60000;
/** How many minutes before the moment's own lastPrint searches for the last print (a quiet market's last trade). */
export const LAST_PRINT_LOOKBACK_MINUTES = 5;

/** The first row of the first indexed minute at or after `minute` (ms), or `total` when none is. */
export function rowAt(index: Array<[number, number]>, minute: number, total: number): number {
  for (const [t, row] of index) if (t >= minute) return row;
  return total;
}
