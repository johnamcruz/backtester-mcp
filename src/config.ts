import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { FOOTPRINT_IMBALANCE_RATIO, RECENT_BARS } from "./orderflow.js";

export interface Config {
  /** Folder of `<ROOT>_1min.csv` files and the derived store `derived/` (local only; never in the repo). */
  dataDir: string;
  /** Serve contract months from the derived store where it covers the clock (BACKTESTER_STORE, default on). */
  useStore: boolean;
  /** The order-book parquet folder (l1/, l2/) the store's events are read from; default: the one it was built from. */
  orderbookDir: string | null;
  /**
   * Where the order-book reads keep the page locations of the parquet row groups they read (parquet.ts, pageindex.ts),
   * so a later process skips walking the page headers (BACKTESTER_PAGE_CACHE_DIR, default ~/.backtester-mcp/page-cache;
   * "off": none). A cache only: deleting it costs a walk, never a value.
   */
  pageCacheDir: string | null;
  /** JSON file `{ "now": "<ISO>" }` the replay driver writes; re-read on every call. */
  clockFile: string | null;
  /** Fixed replay time when there is no clock file (BACKTESTER_NOW). */
  fixedNow: string | null;
  /** Replay window (ms, UTC). Trading and the account start at `start`; nothing happens after `end`. */
  start: number | null;
  end: number | null;
  runId: string;
  /** Per-run folder holding all mutable state (account, orders, fills) and, by default, the journal. */
  stateDir: string;
  statePath: string;
  startBalance: number;
  /**
   * The balance schedule (BACKTESTER_BALANCE_SCHEDULE, replay only; balance.ts): a JSON file the replay driver
   * appends `{ at, balance, dayPnl }` entries to, each setting the account's balance from that replay time on. Not
   * shown in the public config.
   */
  balanceSchedule: string | null;
  slippageTicks: number;
  feesMicro: number;
  feesMini: number;
  /**
   * When market orders fill (BACKTESTER_MARKET_FILL): "now" (the default) at the replay moment they
   * are placed, at the open of the one-minute bar containing it, as live; "next-bar" at the open of
   * the next bar starting at or after it (the rule before this setting existed). Pinned per run.
   */
  marketFill: MarketFill;
  /**
   * How resting limits fill (BACKTESTER_FILL_MODEL): "touch" (the default) when the bar reaches the price, as the
   * harness's simulated broker; "queue" only when the bar trades through the price by a tick, or when the volume
   * traded at the price since the order went live exceeds the size resting ahead of it when it was placed (FIFO;
   * README "Fills"). Pinned per run.
   */
  fillModel: FillModel;
  accountId: number;
  accountName: string;
  tradingEnabled: boolean;
  allowedAccountIds: number[];
  allowedSymbols: string[];
  maxOrderSize: number;
  maxPositionSize: number;
  maxDailyLoss: number;
  journalPath: string;
  /** get_bars' large-print threshold in contracts (BACKTESTER_FLOW_LARGE_PRINT, as projectx-mcp's PROJECTX_FLOW_LARGE_PRINT; default 10). */
  flowLargePrint: number;
  /** get_bars' includeOrderFlow when the call does not pass it (BACKTESTER_BARS_ORDER_FLOW, as projectx-mcp's PROJECTX_BARS_ORDER_FLOW; default false). */
  barsOrderFlow: boolean;
  /** get_bars' flowWindows when the call does not pass them (BACKTESTER_BARS_FLOW_WINDOWS, as projectx-mcp's PROJECTX_BARS_FLOW_WINDOWS; default none). */
  barsFlowWindows: number[];
}

type Env = Record<string, string | undefined>;

export const MARKET_FILLS = ["now", "next-bar"] as const;
export type MarketFill = (typeof MARKET_FILLS)[number];

export const FILL_MODELS = ["touch", "queue"] as const;
export type FillModel = (typeof FILL_MODELS)[number];

function marketFill(env: Env): MarketFill {
  const raw = env.BACKTESTER_MARKET_FILL?.trim().toLowerCase();
  if (!raw) return "now";
  if (!(MARKET_FILLS as readonly string[]).includes(raw)) throw new Error(`BACKTESTER_MARKET_FILL must be "now" or "next-bar", got "${env.BACKTESTER_MARKET_FILL}"`);
  return raw as MarketFill;
}

function fillModel(env: Env): FillModel {
  const raw = env.BACKTESTER_FILL_MODEL?.trim().toLowerCase();
  if (!raw) return "touch";
  if (!(FILL_MODELS as readonly string[]).includes(raw)) throw new Error(`BACKTESTER_FILL_MODEL must be "touch" or "queue", got "${env.BACKTESTER_FILL_MODEL}"`);
  return raw as FillModel;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim() ?? "";
  const value = raw.toLowerCase();
  if (!value) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${key} must be "true" or "false", got "${raw}"`);
}

/** get_bars' flowWindows limits: at most this many windows, each 1 to FLOW_WINDOW_MAX bars. */
export const FLOW_WINDOWS_MAX = 5;
export const FLOW_WINDOW_MAX = 50;

/**
 * The shared rule (identical in projectx-mcp): split on commas, trim each item, then in order: every item is
 * digits only, every value is 1-50, no duplicates, at most 5 windows. An empty or unset value means none.
 */
function flowWindows(env: Env, key: string): number[] {
  const raw = env[key]?.trim();
  if (!raw) return [];
  const items = raw.split(",").map((item) => item.trim());
  const bad = (item: string) => new Error(`${key} windows must be whole numbers from 1 to ${FLOW_WINDOW_MAX}, got "${item}"`);
  for (const item of items) if (!/^\d+$/.test(item)) throw bad(item);
  const windows = items.map(Number);
  windows.forEach((n, i) => {
    if (n < 1 || n > FLOW_WINDOW_MAX) throw bad(items[i]!);
  });
  const dup = windows.find((n, i) => windows.indexOf(n) !== i);
  if (dup !== undefined) throw new Error(`${key} has a duplicate window ${dup}`);
  if (windows.length > FLOW_WINDOWS_MAX) throw new Error(`${key} allows at most ${FLOW_WINDOWS_MAX} windows`);
  return windows;
}

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number, got "${raw}"`);
  return n;
}

function time(env: Env, key: string): number | null {
  const raw = env[key]?.trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error(`${key} must be an ISO date or time (UTC), got "${raw}"`);
  return ms;
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

const abs = (p: string) => (isAbsolute(p) ? p : resolve(p));

export function loadConfig(env: Env = process.env): Config {
  const dataDir = env.BACKTESTER_DATA_DIR?.trim() ?? "";
  if (!dataDir) {
    throw new Error(
      "BACKTESTER_DATA_DIR must be set (in the MCP client's env block or a .env file): a folder of <ROOT>_1min.csv files. " +
        "Data is never part of this repo; bring your own.",
    );
  }
  const clockFile = env.BACKTESTER_CLOCK_FILE?.trim() || null;
  const fixedNow = env.BACKTESTER_NOW?.trim() || null;
  if (!clockFile && !fixedNow) {
    throw new Error("Set BACKTESTER_CLOCK_FILE (a JSON file { \"now\": \"<ISO>\" } the replay driver advances) or BACKTESTER_NOW (a fixed replay time).");
  }
  if (fixedNow && !Number.isFinite(Date.parse(fixedNow))) throw new Error(`BACKTESTER_NOW must be an ISO time, got "${fixedNow}"`);
  const start = time(env, "BACKTESTER_START");
  const end = time(env, "BACKTESTER_END");
  if (start !== null && end !== null && end <= start) throw new Error("BACKTESTER_END must be after BACKTESTER_START.");
  const runId = env.BACKTESTER_RUN_ID?.trim() || "default";
  if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.startsWith(".")) {
    throw new Error(`BACKTESTER_RUN_ID may hold only letters, digits, ".", "_" and "-", got "${runId}"`);
  }
  const stateDir = abs(expandHome(env.BACKTESTER_STATE_DIR?.trim() || join("~/.backtester-mcp/runs", runId)));
  const allowedAccountIds = list(env.BACKTESTER_ALLOWED_ACCOUNT_IDS).map((s) => {
    const n = Number(s);
    if (!Number.isInteger(n)) throw new Error(`BACKTESTER_ALLOWED_ACCOUNT_IDS contains a non-integer: "${s}"`);
    return n;
  });
  const accountId = num(env, "BACKTESTER_ACCOUNT_ID", 1);
  if (!Number.isInteger(accountId)) throw new Error("BACKTESTER_ACCOUNT_ID must be an integer.");
  const startBalance = num(env, "BACKTESTER_START_BALANCE", 100000);
  if (startBalance <= 0) throw new Error("BACKTESTER_START_BALANCE must be positive.");
  const store = env.BACKTESTER_STORE?.trim().toLowerCase() || "on";
  if (store !== "on" && store !== "off") throw new Error(`BACKTESTER_STORE must be "on" or "off", got "${env.BACKTESTER_STORE}"`);
  const orderbookDir = env.BACKTESTER_ORDERBOOK_DIR?.trim();
  const pageCache = env.BACKTESTER_PAGE_CACHE_DIR?.trim() || "~/.backtester-mcp/page-cache";
  return {
    dataDir: abs(expandHome(dataDir)),
    useStore: store === "on",
    orderbookDir: orderbookDir ? abs(expandHome(orderbookDir)) : null,
    pageCacheDir: pageCache.toLowerCase() === "off" ? null : abs(expandHome(pageCache)),
    clockFile: clockFile ? abs(expandHome(clockFile)) : null,
    fixedNow,
    start,
    end,
    runId,
    stateDir,
    statePath: join(stateDir, "state.json"),
    startBalance,
    balanceSchedule: env.BACKTESTER_BALANCE_SCHEDULE?.trim() ? abs(expandHome(env.BACKTESTER_BALANCE_SCHEDULE.trim())) : null,
    slippageTicks: num(env, "BACKTESTER_SLIPPAGE_TICKS", 1),
    feesMicro: num(env, "BACKTESTER_FEES_MICRO", 0.37),
    feesMini: num(env, "BACKTESTER_FEES_MINI", 1.4),
    marketFill: marketFill(env),
    fillModel: fillModel(env),
    accountId,
    accountName: env.BACKTESTER_ACCOUNT_NAME?.trim() || `BACKTEST-${runId}`,
    tradingEnabled: env.BACKTESTER_TRADING_ENABLED?.trim().toLowerCase() === "true",
    allowedAccountIds,
    allowedSymbols: list(env.BACKTESTER_ALLOWED_SYMBOLS).map((s) => s.toUpperCase()),
    maxOrderSize: num(env, "BACKTESTER_MAX_ORDER_SIZE", 1),
    maxPositionSize: num(env, "BACKTESTER_MAX_POSITION_SIZE", 2),
    maxDailyLoss: num(env, "BACKTESTER_MAX_DAILY_LOSS", 500),
    journalPath: abs(expandHome(env.BACKTESTER_JOURNAL_PATH?.trim() || join(stateDir, "journal.jsonl"))),
    flowLargePrint: num(env, "BACKTESTER_FLOW_LARGE_PRINT", 10),
    barsOrderFlow: bool(env, "BACKTESTER_BARS_ORDER_FLOW", false),
    barsFlowWindows: flowWindows(env, "BACKTESTER_BARS_FLOW_WINDOWS"),
  };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export interface BarFieldEntry {
  meaning: string;
  per?: string;
  digits?: number;
}

/**
 * get_server_config's `barFields`: projectx-mcp's own words for the few get_bars flow fields a reader needs, word for
 * word and key for key (projectx-mcp src/config.ts#barFields; live is the reference: change them only with live, and
 * test/vectors/projectx-config/bar-fields.json, copied from live, pins them). { "<dotted path on a bar>": { meaning,
 * per?, digits? } }, the broker interface's rules. `largePrint` is the large-print threshold in effect
 * (config.flowLargePrint, BACKTESTER_FLOW_LARGE_PRINT; set it equal to live's PROJECTX_FLOW_LARGE_PRINT), so the words
 * state the one the values use. The large-print shares are shown per `flow.volume`, never `v`: a micro's `v` is its own
 * volume while its flow is its full-size contract's. The words name no source of the sides: here they are inferred
 * (orderFlow.note says so).
 */
export function barFields(largePrint: number): Record<string, BarFieldEntry> {
  const large = (side: "buyer" | "seller") =>
    `Share (0 to 1) of the bar's traded volume in ${side}-initiated prints of at least ${largePrint} contracts each. Null when the bar is not complete or had no trades.`;
  const Side = (s: "buy" | "sell") => (s === "buy" ? "Buy" : "Sell");
  const runVolume = (s: "buy" | "sell", what: string) =>
    `Contracts ${what} across the price levels of this bar's stacked${Side(s)} run: the run's absolute size. 0 when there is no run. Null when stacked${Side(s)} is null. A micro's bar counts its full-size contract's.`;
  const runVsNormal = (s: "buy" | "sell") =>
    `stacked${Side(s)}Volume per bar minute over the session's median volume per minute before the bar (2 decimals): 1 = a normal minute. Null under 5 baseline minutes, for a bar spanning 17:00 CT, past the 4-day reach, or after a failed or cut session read.`;
  const zone = (s: "buy" | "sell", end: "Low" | "High") =>
    `${end === "Low" ? "Lowest" : "Highest"} price of this bar's stacked${Side(s)} run; stacked${Side(s)}Low to stacked${Side(s)}High is the run's price zone (every level in it ${s === "buy" ? "buyers" : "sellers"} pressing). Null when stacked${Side(s)} is 0 or null.`;
  const minRatio = (s: "buy" | "sell") =>
    `Smallest ratio across the stacked${Side(s)} run's levels of ${s} aggression to the ${s === "buy" ? "sell aggression one tick below" : "buy aggression one tick above"}, rounded down to 2 decimals: 4 = every level at least 4:1. Null when stacked${Side(s)} is 0 or null; a level with no ${s === "buy" ? "sell below" : "buy above"} is never in a run.`;
  return {
    "flow.delta": {
      meaning: "Buyer-initiated minus seller-initiated traded volume in this bar, in contracts: positive = buyers were the aggressors, negative = sellers. Null when the bar is not complete.",
    },
    "flow.cvd": {
      meaning:
        "Buyer- minus seller-initiated volume from the session start (17:00 CT) to this bar's close: sign = net aggressor side since the start, direction over recent bars = side aggressing lately. Null if any minute since the start is incomplete.",
    },
    "flow.rthCvd": {
      meaning:
        "Same sum from 08:30 CT, the regular session open, to this bar's close; given only for bars within 08:30-15:00 CT (exchange time): null for a bar ending at or before 08:30 or after 15:00, or when any minute since 08:30 is incomplete.",
    },
    "flow.stackedBuy": {
      meaning: `Longest run of consecutive price levels in this bar where buy aggression is at least ${FOOTPRINT_IMBALANCE_RATIO}x the sell aggression one tick below (buyers pressing); 0 = none. Prices in stackedBuyLow/High. Null when unavailable.`,
    },
    "flow.stackedSell": {
      meaning: `Longest run of consecutive price levels in this bar where sell aggression is at least ${FOOTPRINT_IMBALANCE_RATIO}x the buy aggression one tick above (sellers pressing); 0 = none. Prices in stackedSellLow/High. Null when unavailable.`,
    },
    "flow.poc": { meaning: "Price with the most traded volume in this bar (ties go to the price nearest the bar's vwap, then the lower). Null when the bar is not complete or its per-price volume is unavailable." },
    "flow.ofiTrade": {
      digits: 2,
      meaning:
        "Buyer-initiated minus seller-initiated traded volume over their sum for this bar, -1 to 1: positive = buyers traded more, near 0 = about even. Null when the bar is not complete or had no trades. A micro's bar shows its full-size contract's trades.",
    },
    "flow.ofiQuote": {
      meaning:
        "Net change in best bid and ask queue sizes over this bar, in contracts: positive = more buy-side pressure at the inside quote, negative = more sell-side. Quotes, not trades. Null when the bar is incomplete or a minute had no valid book.",
    },
    "flow.largeBuy": { per: "flow.volume", digits: 3, meaning: large("buyer") },
    "flow.largeSell": { per: "flow.volume", digits: 3, meaning: large("seller") },
    "flow.complete": {
      meaning: "True when every minute of the bar is complete in this server's data (the 17:00 CT opening auction print has no buyer or seller side: volume only, not a gap); when false, the bar's other flow values are null and say nothing.",
    },
    "flow.stackedBuyVolume": { meaning: runVolume("buy", "bought by aggressive buyers (lifting the offer)") },
    "flow.stackedBuyVsNormal": { meaning: runVsNormal("buy") },
    "flow.stackedSellVolume": { meaning: runVolume("sell", "sold by aggressive sellers (hitting the bid)") },
    "flow.stackedSellVsNormal": { meaning: runVsNormal("sell") },
    "flow.normalMinutes": {
      meaning:
        "Minutes the VsNormal median is of: complete minutes with trades this session before the bar. Compare with the minutes since 17:00 CT: far fewer = a partial sample (e.g. a feed that started late). 0 = none yet; null = no baseline.",
    },
    "flow.stackedBuyLow": { meaning: zone("buy", "Low") },
    "flow.stackedBuyHigh": { meaning: zone("buy", "High") },
    "flow.stackedSellLow": { meaning: zone("sell", "Low") },
    "flow.stackedSellHigh": { meaning: zone("sell", "High") },
    "flow.stackedBuyMinRatio": { meaning: minRatio("buy") },
    "flow.stackedSellMinRatio": { meaning: minRatio("sell") },
    "flow.volumeVsRecent": {
      meaning: `This bar's flow.volume over the mean volume of the ${RECENT_BARS} same-size bar spans before it, rounded down to 2 decimals: 1.5 = 150%. Null unless all ${RECENT_BARS} are complete and in this bar's session (from 17:00 CT). A micro's bar counts its full-size contract's.`,
    },
  };
}

/** Config safe to show the model. The interface's fields first, then the replay's own. */
export function publicConfig(c: Config) {
  return {
    apiUrl: `file://${c.dataDir}`,
    username: "replay",
    tradingEnabled: c.tradingEnabled,
    allowedAccountIds: c.allowedAccountIds.length ? c.allowedAccountIds : "any",
    allowedSymbols: c.allowedSymbols.length ? c.allowedSymbols : "any",
    maxOrderSize: c.maxOrderSize,
    maxPositionSize: c.maxPositionSize,
    maxDailyLoss: c.maxDailyLoss || "off",
    journalPath: c.journalPath,
    mode: "replay" as const,
    replay: true,
    runId: c.runId,
    stateDir: c.stateDir,
    window: { start: iso(c.start), end: iso(c.end) },
    clock: c.clockFile ? { file: c.clockFile } : { fixed: c.fixedNow },
    startBalance: c.startBalance,
    slippageTicks: c.slippageTicks,
    feesPerSide: { micro: c.feesMicro, mini: c.feesMini },
    marketFill: c.marketFill,
    fillModel: c.fillModel,
    // How fills of resting orders are timed: under "queue", at the print that filled them where the store has the day's
    // trade tape (search_orders' fillStamp "trade"; else "bar-close", that order marked so); under "touch", at the bar's close.
    fillStamp: c.fillModel === "queue" ? "trade" : "bar-close",
    store: c.useStore ? "on" : "off",
    flow: { largePrint: c.flowLargePrint, source: "history" as const, barsOrderFlow: c.barsOrderFlow, barsFlowWindows: c.barsFlowWindows },
    // live's words for get_bars' flow fields, with the large-print threshold in effect.
    barFields: barFields(c.flowLargePrint),
    // live's words for get_level_flow's level keys.
    levelFields: levelFields(),
  };
}

/**
 * get_server_config's `levelFields`: projectx-mcp's words for the keys of a get_level_flow level entry, word for word
 * (projectx-mcp src/config.ts#levelFields at 39ea95b; test/vectors/projectx-config/level-fields.json, copied from live,
 * pins them). The words name no source of the sides: here they are inferred (README "Differences from projectx-mcp").
 */
export function levelFields(): Record<string, { meaning: string }> {
  const vs = (what: string, base: string) => ({ meaning: `${what} divided by ${base} (2 decimals): 1 = normal, 3 = three times normal. Null when the baseline is unknown.` });
  const normalRest = "the book's normal resting size per level (the median size of its 10 best levels a side at asOf)";
  return {
    approach: { meaning: "Where price came from: above, below or at P, by the last trade at or before since. Null when no earlier trade is kept." },
    atBuy: { meaning: "Contracts bought by aggressive buyers (lifting the offer) exactly at P during the window." },
    atSell: { meaning: "Contracts sold by aggressive sellers (hitting the bid) exactly at P during the window." },
    nearBuy: { meaning: "Aggressive buy volume within the band around P during the window, in contracts." },
    nearSell: { meaning: "Aggressive sell volume within the band around P during the window, in contracts." },
    progressTicks: {
      meaning: "How far price traded past P during the window, in ticks, in the direction it came from (from above: below P). 0 = held at P. Null without an approach or a trade.",
    },
    highTicks: { meaning: "Highest trade in the window, in ticks from P (negative = below P). Null without a trade." },
    lowTicks: { meaning: "Lowest trade in the window, in ticks from P (negative = below P). Null without a trade." },
    restingBid: { meaning: "Contracts resting on the bid at P at asOf (0 = none). Null when the book is unknown." },
    restingAsk: { meaning: "Contracts resting on the offer at P at asOf (0 = none). Null when the book is unknown." },
    bidAdded: { meaning: "Contracts added to the bid at P during the window (every increase of its size)." },
    askAdded: { meaning: "Contracts added to the offer at P during the window (every increase of its size)." },
    bidPulled: { meaning: "Contracts that left the bid at P without trading during the window: its decreases minus the sell volume traded there, 0 or more." },
    askPulled: { meaning: "Contracts that left the offer at P without trading during the window: its decreases minus the buy volume traded there, 0 or more." },
    bidRefilled: {
      meaning: "Contracts that came back on the bid at P after size left it during the window (decrease, then increase), at most the sell volume traded there: buyers replenishing the level.",
    },
    askRefilled: {
      meaning: "Contracts that came back on the offer at P after size left it during the window (decrease, then increase), at most the buy volume traded there: sellers replenishing the level.",
    },
    largestPrint: { meaning: "Size of the largest single trade within the band during the window, in contracts. Null without a trade." },
    largestPrintPrice: { meaning: "Price of that largest trade. Null without a trade." },
    largestPrintSide: { meaning: "Aggressor side of that largest trade: buy or sell. Null without a trade." },
    delta30s: { meaning: "Aggressive buy minus sell volume within the band in the last 30 seconds before asOf: positive = buyers pressing at the level, negative = sellers." },
    delta60s: { meaning: "Aggressive buy minus sell volume within the band in the last 60 seconds before asOf: positive = buyers pressing at the level, negative = sellers." },
    nearVolumeVsNormal: vs("The band's volume per minute of the window", "the session's median volume per minute"),
    delta30sVsNormal: vs("delta30s", "half the session's median absolute buy-minus-sell volume per minute"),
    delta60sVsNormal: vs("delta60s", "the session's median absolute buy-minus-sell volume per minute"),
    largestPrintVsNormal: vs("largestPrint", "the session's mean trade size"),
    restingBidVsNormal: vs("restingBid", normalRest),
    restingAskVsNormal: vs("restingAsk", normalRest),
    bidRefilledVsNormal: vs("bidRefilled", normalRest),
    askRefilledVsNormal: vs("askRefilled", normalRest),
    bidPulledVsNormal: vs("bidPulled", normalRest),
    askPulledVsNormal: vs("askPulled", normalRest),
  };
}

