# backtester-mcp

**A replay broker: an MCP server that implements the futures-trading-harness broker interface over local historical bars, with a replay clock and simulated fills.**

It answers with the same tools, inputs, results and errors as [projectx-mcp](https://github.com/johnamcruz/projectx-mcp) (TopstepX), so it is a drop-in replacement at the level of the [broker MCP interface](https://github.com/johnamcruz/futures-trading-harness/blob/main/docs/BROKER-MCP-INTERFACE.md): same tool names, input schemas and result shapes, plus a few extra result fields. Only three things are simulated: the **data** (your one-minute CSVs), the **clock** (a file the replay driver advances), and the **fills** (the rules of the harness backtester's simulated broker). Use it to backtest a harness end to end, or to replay a day the way it would have traded live.

> [!NOTE]
> This repository holds code only. It ships no market data: bring your own, keep it outside the repo, and point `BACKTESTER_DATA_DIR` at it. Market data is usually licensed by its vendor or exchange; don't commit or redistribute it. Run state, journals and clock files stay out of the repo too (`.gitignore` covers them).

## What the model gets

| Area | Tools |
|---|---|
| Session | `get_server_config`: trading enabled, the guardrails, `serverTime` (the replay clock), `replay: true`, the replay window, clock and data range per symbol, the window's days without source data (`dataGaps`), run and fill settings |
| Accounts | `list_accounts`, `get_account_snapshot` (balance, positions with their trade so far, working orders, today's P&L vs. the loss limit) |
| Market data | `search_contracts`, `get_contract`, `list_available_contracts`, `get_bars` (closed bars up to the replay clock; with `includeOrderFlow`, [order flow](#order-flow-get_bars-includeorderflow) per bar for NQ and MNQ), `get_quote` (last close) |
| Trading | `place_order` (market, limit, stop, trailing stop, join bid/ask, with stop-loss/take-profit brackets), `modify_order`, `cancel_order`, `close_position`, `partial_close_position` |
| History | `list_open_orders`, `search_orders`, `list_open_positions`, `search_trades` (fills, with [trade metrics](#trade-metrics) on closing fills) |
| Learning | `get_performance` (per-fill statistics plus round-trip grading), `journal_add`, `journal_read` |

These are the same 20 tools as projectx-mcp, with the same input fields, defaults and result shapes. The server also serves an operating guide (the MCP resource `backtester://guide`, the first half of [AGENTS.md](AGENTS.md)), MCP server instructions, and a `trading_session` prompt.

## Setup

Requires Node.js 20.12 or later (22.15 or later to build the [derived store](#local-order-book-data-the-derived-store-nq-and-mnq) or read its events: zstd).

```bash
git clone https://github.com/johnamcruz/backtester-mcp && cd backtester-mcp
npm install
npm run build          # tsc -> dist/
cp .env.example .env   # then set BACKTESTER_DATA_DIR and a clock
```

`node dist/index.js` serves MCP over stdio; `node dist/index.js --http` (or `MCP_TRANSPORT=http`) serves Streamable HTTP at `/mcp`, which requires `MCP_HTTP_AUTH_TOKEN`, as in projectx-mcp. The server writes only MCP messages to stdout; it logs to stderr.

### Data

`BACKTESTER_DATA_DIR` is a folder of one-minute files, one per root:

```text
<data>/NQ_1min.csv   ES_1min.csv   YM_1min.csv   RTY_1min.csv   GC_1min.csv   SI_1min.csv   CL_1min.csv
```

```csv
datetime,open,high,low,close,volume
2024-03-05 15:00:00+00:00,20466.0,20495.75,20464.5,20490.75,6162.0
```

- Timestamps are UTC (`YYYY-MM-DD HH:MM:SS+00:00` or ISO with `Z`) and mark the bar's **open**; rows are oldest first (a duplicate timestamp keeps the first row). Each file is one back-adjusted continuous series.
- Micros replay their mini's file at the micro's tick value: MNQ→`NQ_1min.csv`, MES→ES, MYM→YM, M2K→RTY, MGC→GC, SIL→SI, MCL→CL.
- Only the one-minute file is read; `get_bars` builds every other bar size from it.
- A file is loaded once per process, when first needed, before the run's lock is taken.

| Contract | Tick | $/tick | Data file | | Contract | Tick | $/tick | Data file |
|---|---|---|---|---|---|---|---|---|
| MNQ | 0.25 | 0.50 | NQ | | NQ | 0.25 | 5.00 | NQ |
| MES | 0.25 | 1.25 | ES | | ES | 0.25 | 12.50 | ES |
| MYM | 1 | 0.50 | YM | | YM | 1 | 5.00 | YM |
| M2K | 0.1 | 0.50 | RTY | | RTY | 0.1 | 5.00 | RTY |
| MGC | 0.1 | 1.00 | GC | | GC | 0.1 | 10.00 | GC |
| SIL | 0.005 | 5.00 | SI | | SI | 0.005 | 25.00 | SI |
| MCL | 0.01 | 1.00 | CL | | CL | 0.01 | 10.00 | CL |

Contracts are listed only when their file exists. Ids are `BT.<ROOT>` (one continuous series per root); `name` is the front-month ticker at the replay time (`MNQH24`), which is what the harness's contract translator reads.

### Local order-book data: the derived store (NQ and MNQ)

For NQ there is a second source, closer to live: the raw NQ L1/L2 order-book data (monthly parquet, `l1/YYYYMM.parquet` and `l2/YYYYMM.parquet`, zstd, one row group per US/Eastern day; read only, never copied into the repo). A one-time build turns it into a compact store under `BACKTESTER_DATA_DIR/derived/`, and the server then answers NQ and MNQ the way projectx-mcp answers live TopstepX data: one contract per expiry, raw front-contract prices, rolls on their dates, no back-adjustment.

```bash
# Node 22.15+ (zstd). Reads the parquet one ET day at a time; about 100 s and 2 MB of store per month
# with the order flow (about 30 s and 0.8 MB with --no-flow).
BACKTESTER_DATA_DIR=/path/to/data BACKTESTER_ORDERBOOK_DIR=/path/to/nq_l2_parquet \
  npm run build-store -- --from 202105 --to 202511
```

- **Order flow.** The build also computes `get_bars`' [order flow](#order-flow-get_bars-includeorderflow) per minute from every L1 and L2 row (`derived/NQ/flow/`); `--no-flow` skips it.
- **Days from the rows' own times.** A row group is meant to hold one ET day, but some don't (a file whose clock runs late spills into the next day). So each row group's rows are counted per ET date (from the parquet statistics when they put every row on one date, else by reading its timestamps), and each date of the month is served by one row group: of those with rows on it, the one with the most rows on that date (then the largest share of its rows there, then the first); a build is refused if a row group left out would have more rows on the date than the one kept. A day file reads only its own date's hours from its row group, so a row group can serve two dates. When two row groups have rows on one date, the others' rows there are left out and the manifest records it (`assignment.conflicts`); every row group with more than 1% of its rows outside its own day is listed too (`assignment.outside`). A day no row group serves any more loses its day file. (Before this, a row group was dated by its middle row, and a later one for the same date was dropped: the late Sunday file of 2024-06-09 took Monday 2024-06-10's place and the real Monday, 6.1 million rows, was lost; 2022-11-21 likewise.) Each month's report is `derived/NQ/assign/YYYYMM.json`; months built before reports existed, or with another quarantine table, are `assignment.unchecked`.
- **Refused stores fail loudly.** The server doesn't use a store that is being built or whose build was interrupted (`derived/NQ/building.json`, written before any day file and removed after the new manifest, which is written last and atomically), of another store format, built with another roll table or quarantine table, without `assignment` (built before it), or with unchecked months. A new run then fails every call with the reason and the fix (`npm run build-store` over all the store's months; unchanged days are skipped) instead of falling back to the CSV series, and `get_server_config.dataStore` shows `{usable: false, refused, fix}`. `BACKTESTER_STORE=off` selects the CSV series on purpose. Runs already pinned keep their pin rules.
- **Quarantine.** Source row groups with a wrong clock are never served: the reviewed table `src/quarantine-nq.ts` (below), matched by file and row group; one whose row count no longer matches the review is still left out and flagged (`rowsChanged`). The manifest lists them (`assignment.quarantined`, with the table's hash).
- **Holidays.** `src/holidays-cme.ts` is the reviewed CME Globex calendar of the equity index futures for 2021-2025 (closed trade dates and early closes, from CME's holiday calendar and notices, each checked against the data). Rows of a closed trade date are dropped (no session the evening before it, none on it until 18:00 ET: e.g. a stray print on 2022-12-26). Early closes don't cut rows; they shorten the expected hours.
- **Idempotent and resumable.** Months in order, one ET day at a time. A day whose file already matches its source (file, size, modification time, row group, rows), its hours and the quote state carried into it is skipped, so a stopped build continues where it was and a rerun changes nothing; a truncated day file is rebuilt. One build at a time per store (`derived/NQ/build.lock`). Progress goes to stderr. Options: `--source` / `--data-dir` (instead of the env vars).
- **Bars.** One-minute bars from the L1 trades only: UTC minute open, half-open minutes, OHLC from trade prices in the data's order, volume = the sum of trade sizes. A minute without trades has no bar, as in live `get_bars`. Rows outside the CME Globex hours of their ET day (the 17:00-18:00 ET break, Friday 17:00 to Sunday 18:00, closed holidays) are dropped from that day; rows of another ET date belong to that date (below).
- **Contracts: the roll table.** The data holds one contract at a time and no contract column. Which contract it is on comes **only** from a reviewed table, `src/rolltable-nq.ts` (below; also in the manifest as `rollTable`, with its hash): no heuristic at runtime, no look-ahead, and never a contract past its expiry (third Friday 09:30 ET; what the data holds after that is not served). The table was derived per roll with `scripts/derive-roll-table.ts` (an unshipped dev tool, outside `src/` and the build; run it with `npx tsx` against a built store and the CSV): while the raw data is on contract X, the back-adjusted CSV's close minus the raw close is X's constant adjustment, whatever day the CSV itself rolled, so a step in that offset is a raw switch and its level names the contract. Every switch is at 00:00 ET (the vendor's day-file boundary). The rule by era (`calendar.ts` `rollStart`): **through U22 the Thursday before the expiry week** (third Friday minus 8 days), **from Z22 the expiry-week Monday** (third Friday minus 4 days). MNQ uses NQ's prices and volume (MNQ tracks NQ) at MNQ's tick value. Bars outside the table (before 2021-04-01, where the CSV can't referee) are not served.
- **Ids and the front month.** `BT.<ROOT>.<month code><yy>`, e.g. `BT.MNQ.M24` (`name` `MNQM24`, `symbolId` `F.US.MNQ`), stable across runs. `activeContract` is true for the table's front month at the replay clock; it changes at the **start of the CME trading day (18:00 ET) in which the data rolls**, so a trading day has one front month (the harness caches the front per trading day). From that 18:00 until the data's 00:00 ET switch (about 6 hours) the new front has no bars yet: none are made up, and orders that would open a position on it are refused (errorCode 5, `No bars yet on MNQM24: the replay data rolls to it at 00:00 ET`); the old month still has its bars. From the new front's first closed bar after the switch, `get_bars` for it reaches back before the switch as live's does ([below](#local-order-book-data-the-derived-store-nq-and-mnq): back-month history). `search_contracts` and `list_available_contracts` return the front month only; `get_contract` and `get_bars` answer any contract month the store has bars for.
- **Roll settlement (an intentional difference from live).** When the data leaves a contract for good (its roll in the table, even when the data comes back to it after that, as M22's expiry-day file; or the end of a later stretch on it), a position on it and its working orders are settled at that moment, as `close_position` flattens: the position closes at the contract's last bar close, without slippage (as after `BACKTESTER_END`), then every order still working on it is cancelled. The closing fill has `rollSettlement: true` and its round trip `reason: "roll"`; every order that ended cancelled (bracket legs the close cancelled included) shows `rollSettlement: true`; the journal gets a `close_position`-like `exit` entry (its flatten result) tagged `roll_settlement`. A stretch the data spends on another contract and comes back from (2023-12-03 and 12-06, 2022-06-17, 2025-02-09) is a data gap, not a settlement: positions and orders stay and nothing fills on bars while the contract has none; `close_position` and reducing market orders fill at once at its last close (as after the window), other reducing orders (a protective stop) rest, and only orders that open exposure are refused. Live, the old month trades on until it expires; the local data has no bars for it, and a position there could otherwise be neither closed nor stopped.
- **Gaps** are in `derived/NQ/manifest.json`: weekdays without L1 trades or without L2 rows (`gaps.l1`, `gaps.l2`; closed holidays are `holidays`), and `gaps.minutes`: runs `{from, to, minutes}` (`to` exclusive, the shape of live's `get_order_flow` `coverage.gaps`; this server has no `get_order_flow`, and `get_bars` carries no gaps) of the minutes the market was expected to trade without a single L1 row. Expected minutes (`calendar.ts` `expectedRanges`): Sunday 18:00 ET to Friday 17:00 ET without the 17:00-18:00 ET daily halt, the holiday calendar's closures and early closes, and before trade date 2021-06-28 the daily 16:15-16:30 ET halt CME had until then. The gaps stay in the manifest: nothing per bar marks them. **Days without order-book data** (`gaps.l1`: no trade, no day file; 21 weekdays of 2022-2024, e.g. 2023-08-25 and 2023-09-04) are served from the root's price CSV (`NQ_1min.csv`): the front contract's minutes of the day (the roll table), inside the day's Globex hours, at the CSV's back-adjusted prices less the contract's constant adjustment (the CSV's close minus the raw close, the same on every day the data is on a contract: measured on the contract's nearest store day before the gap and after it, the most common difference; on the local data both always agree, at 86-100% of matched minutes but one day at 59%), volume as is, with no order flow (`flow.complete: false`, every value null, as live shows a minute without flow; `orderFlow.note` names the day). Fills, quotes, settlement and back-month history use those bars like any other (`store.ts` `PriceFallback`). At the day's edges the prices run on from the store's within a tick or three inside a session (larger steps are the weekend or holiday gaps between sessions). A gap day the CSV has no minute of, or whose contract has no store day to measure on, has no bars. **`get_server_config.dataGaps`** (replay only, like `window`; live never sends it) lists, per root the store serves (`{"NQ": [...], "MNQ": [...]}`, MNQ on NQ's data), the ET trading days of the replay window in `gaps.l1`, oldest first, each `{day, bars, flow: false}`: `bars: true` for a day the CSV serves (traded normally, without order flow), `bars: false` for one with no bars from either source (the front contract still shows and `get_bars` returns the last bar before it, so a driver skips it: the harness replay driver runs no cycle on it and does not count it as a session). Full holidays are not listed; L2-only gap days have their bars and flow (only `imbalance` is null) and are not listed either. It is a fact of the source's calendar, like the holidays, not of prices, so the whole window is listed, not cut at the clock (`dataStore` stays as of the clock); a trading day starts 18:00 ET the evening before, and an unset `BACKTESTER_START` or `BACKTESTER_END` leaves that side open. `{}` without a store (CSV series, store off or refused). `dropped` lists day files left out (unreadable, or built from a source file that changed or is gone).
- **Events.** The store keeps an index (per day and minute, the row in the source parquet), not a copy of the events. `DerivedStore.events(root, date, {from, to})` reads one day's normalized events from the source: trades `{t, price, size}`, best-quote states `{t, bid, bidSize, ask, askSize}` and L2 changes `{t, side, price, size, rawSize, act, rank}` (`t` in µs, UTC; data order, ties kept; `rank` is the level's position among the non-empty levels behind the touch, not a tick distance). See `src/events.ts`. It reads whatever range it is given: a tool serving the model must clamp `to` at the replay cutoff, and should cache decoded days. `get_bars`' [order flow](#order-flow-get_bars-includeorderflow) doesn't read events at call time: the build computes it.

**Precedence, pinned per run.** A run's data source is pinned in its `state.json` at its first call (`settings.data`: `useStore`, the manifest's hash, its months, the roll table's hash, and the price CSV's size and modification time, which the gap days' bars come from: a run whose CSV changed is refused; the CSV is read only at those days, by seeking, never loaded whole) and every process of the run honours it: a run never switches source. Where the store covers the clock at that first call (an ET day of a built month inside the roll table), NQ and MNQ come from it (`BT.MNQ.M24`); otherwise, with `BACKTESTER_STORE=off`, and for runs created before pinning, the CSV series (`BT.MNQ`) for the whole run. Past the run's store months (after the last built month, an unbuilt month, or outside the roll table) a store run behaves as after `BACKTESTER_END`: reads work, closes and market orders that reduce a position fill at the last close, and orders that open exposure are refused with a message saying so. A process with the store off, or a store rebuilt since the run started, is refused with a clear error; start a new run instead. Every other root always uses its CSV. `get_server_config.dataStore` shows the run's store as of the clock only (months, the front month, contracts that started by then).

**What live shows and what history can show around a roll.** Live, every listed expiry trades at once: TopstepX's `get_bars` for the next contract month returns its back-month history before it becomes the front, and the old contract keeps trading until it expires. The local data has the front contract only, so a contract month has bars of its own only while the data was on it (per the table); after the data leaves it, its bars stop and what was open on it is settled. **Back-month history.** So that the new front's lookback spans the roll as live's does (a harness asks for the front month only, and its multi-timeframe read needs weeks of history the day after a roll), `get_bars` for a contract month serves, before the data's switch to it (its roll in the table), the previous contract's one-minute bars shifted by the spread at the switch: the new contract's first bar's open minus the previous contract's last close before it (adjacent minutes: every switch is at 00:00 ET, inside the overnight session; e.g. M24 to U24, 2024-06-17: +260.5). Minutes the new contract has bars of its own before the switch (an exception stretch, as H24's 2023-12-06) keep them. It reaches one contract back (about a quarter of history before the roll). Until the new contract's first bar after the switch is closed, the spread is not known and only its own bars are served: no bar is made from a later price. The prices are tick multiples; the volume is the previous contract's (the front's activity; live's back month trades thinner), and those minutes carry no order flow of the new contract. Only `get_bars` reads it: fills, quotes, positions and settlement use the contract's own bars. Before the store's first built month there is nothing to serve. The store starts at its first built month: a clock in that month sees only the bars since then.

#### Quarantine (NQ)

From `src/quarantine-nq.ts`: late Sunday files. Each runs late by a constant offset, measured against the vendor's one-minute CSV of the same market (the lag at which the file's per-minute volume correlates with the CSV's and its closes sit at one back-adjustment offset); the same Sunday's L2 row group ends at the same late time.

| Sunday | L1 row group | L2 row group | Late by | Evidence |
|---|---|---|---|---|
| 2022-11-20 | `l1/202211` #18 (117038 rows) | `l2/202211` #16 | 319 min | trades 04:19Z-06:28Z Monday; dated by its middle row it took Monday 2022-11-21's place (that day lost) |
| 2024-02-18 | `l1/202402` #16 (37416) | `l2/202402` #14 | 41 min | trades 03:50Z-05:41Z, 31% past 00:00 ET |
| 2024-03-10 | `l1/202403` #8 (187190) | `l2/202403` #9 | 94 min | trades 23:33Z-05:34Z (opens 22:00Z), 17.5% past 00:00 ET |
| 2024-06-09 | `l1/202406` #8 (180515) | `l2/202406` #7 | 243 min | trades 02:03Z-08:04Z Monday; took Monday 2024-06-10's place (that day lost) |
| 2025-06-29 | `l1/202506` #27 (278345) | `l2/202506` #25 | 148 min | trades 00:27Z-06:28Z, 33% past 00:00 ET |
| 2025-07-20 | `l1/202507` #18 (148908) | `l2/202507` #17 | 69 min | trades 23:08Z-05:09Z, 11% past 00:00 ET |

#### Roll table (NQ)

From `src/rolltable-nq.ts` (the table covers 2021-04-01 00:00 ET to 2025-12-01 00:00 ET; the CSV starts 2021-04-25, so the H21 roll can't be checked and data before the table is not served). Each switch was found as the first minute of a step in the CSV-minus-raw offset. Review evidence (full build 2021-05..2025-11, bars served per contract by this table): each contract's offset sits at its mode for this share of its minutes: M21 98.8%, U21 97.4%, Z21 98.1%, H22 98.4%, M22 97.3%, U22 97.4%, Z22 97.4%, H23 99.8%, M23 99.4%, U23 99.7%, Z23 99.3%, H24 97.6%, M24 99.0%, U24 97.9%, Z24 97.3%, H25 97.7%, M25 97.8%, U25 99.3%, Z25 98.3% (independently re-derived in review: 96-99.8%); the days off the mode are the CSV's own later rolls (drift of a few points, never a spread) and partial days; checked and not switches (the CSV wandering on a partial day, or drifting after its own Sunday roll): 2021-05-11, 2022-11-21, 2023-06-11, 2023-12-10, 2024-03-10, 2024-06-10, 2025-06-29, 2025-07-20.

| Roll | Data switch | Rule of its era | Notes |
|---|---|---|---|
| M21 → U21 | 2021-06-10 00:00 ET (2021-06-10 04:00Z) | same | rule (era 1, Thursday) |
| U21 → Z21 | 2021-09-09 00:00 ET (2021-09-09 04:00Z) | same | rule (era 1) |
| Z21 → H22 | 2021-12-09 00:00 ET (2021-12-09 05:00Z) | same | rule (era 1) |
| H22 → M22 | 2022-03-10 00:00 ET (2022-03-10 05:00Z) | same | rule (era 1) |
| M22 → U22 | 2022-06-09 00:00 ET (2022-06-09 04:00Z) | same | rule (era 1); the 2022-06-17 file is back on M22 (exception) |
| U22 → Z22 | 2022-09-08 00:00 ET (2022-09-08 04:00Z) | same | rule (era 1; first trade 00:01 ET) |
| Z22 → H23 | 2022-12-12 00:00 ET (2022-12-12 05:00Z) | same | rule (era 2 from here, Monday) |
| H23 → M23 | 2023-03-13 00:00 ET (2023-03-13 04:00Z) | same | rule (era 2) |
| M23 → U23 | 2023-06-12 00:00 ET (2023-06-12 04:00Z) | same | rule (era 2) |
| U23 → Z23 | 2023-09-11 00:00 ET (2023-09-11 04:00Z) | same | rule (era 2) |
| Z23 → H24 | 2023-12-11 00:00 ET (2023-12-11 05:00Z) | same | rule (era 2); 2023-12-03 evening and 2023-12-06 were on H24 (exceptions) |
| H24 → M24 | 2024-03-11 00:00 ET (2024-03-11 04:00Z) | same | rule (era 2); the 03-10 file also holds H24 rows past 00:00 ET Monday (dropped) |
| M24 → U24 | 2024-06-17 00:00 ET (2024-06-17 04:00Z) | same | rule (era 2) |
| U24 → Z24 | 2024-09-12 00:00 ET (2024-09-12 04:00Z) | 2024-09-16 | EARLY: Thursday 00:00 ET, four days before the rule's 2024-09-16 |
| Z24 → H25 | 2024-12-16 00:00 ET (2024-12-16 05:00Z) | same | rule (era 2) |
| H25 → M25 | 2025-03-17 00:00 ET (2025-03-17 04:00Z) | same | rule (era 2) |
| M25 → U25 | 2025-06-16 00:00 ET (2025-06-16 04:00Z) | same | rule (era 2) |
| U25 → Z25 | 2025-09-15 00:00 ET (2025-09-15 04:00Z) | same | rule (era 2) |

| Exception | From | To | Contract | Notes |
|---|---|---|---|---|
| 1 | 2022-06-17 00:00 ET (2022-06-17 04:00Z) | 2022-06-18 00:00 ET (2022-06-18 04:00Z) | M22 | the expiry-day file is back on M22 (offset +35.5, thin volume); cut at M22's expiry 09:30 ET: the trades after it are unassigned |
| 2 | 2023-12-03 00:00 ET (2023-12-03 05:00Z) | 2023-12-04 00:00 ET (2023-12-04 05:00Z) | H24 | Sunday evening on the back month (25 bars) |
| 3 | 2023-12-06 00:00 ET (2023-12-06 05:00Z) | 2023-12-07 00:00 ET (2023-12-07 05:00Z) | H24 | one day on the back month (836 bars, offset -201.75) |
| 4 | 2025-02-09 00:00 ET (2025-02-09 05:00Z) | 2025-02-10 00:00 ET (2025-02-10 05:00Z) | none | Sunday file with one print 92.75 points off the H25 level, matching no contract (H25-M25 spread about 207): unassigned |

### Configuration

Every option is in [.env.example](.env.example). Settings come from the environment (an MCP client's `env` block, or the variables a harness forwards) or a `.env` file in the working directory (`BACKTESTER_ENV_FILE` names another).

| Variable | Default | Meaning |
|---|---|---|
| `BACKTESTER_DATA_DIR` | required | Folder of `<ROOT>_1min.csv` files, and of the derived store `derived/` (`npm run build-store`) |
| `BACKTESTER_STORE` | `on` | `off` serves only the CSV series, even where the derived store covers the clock |
| `BACKTESTER_FLOW_LARGE_PRINT` | `10` | `get_bars` order flow: prints of at least this many contracts count in `largeBuy` / `largeSell`, and `get_server_config.barFields` states it (projectx-mcp's `PROJECTX_FLOW_LARGE_PRINT`: keep the two equal) |
| `BACKTESTER_BARS_ORDER_FLOW` | `false` | `true` makes `get_bars` add order flow when a call leaves `includeOrderFlow` out; an explicit `includeOrderFlow` (even `false`) wins (projectx-mcp's `PROJECTX_BARS_ORDER_FLOW`) |
| `BACKTESTER_BARS_FLOW_WINDOWS` | none | Comma-separated window sizes (at most 5, each a whole number 1-50 written in digits only, no duplicates, e.g. `5,20`) `get_bars` uses when a call leaves `flowWindows` out; explicit `flowWindows` win; anything else is a config error at startup (projectx-mcp's `PROJECTX_BARS_FLOW_WINDOWS`) |
| `BACKTESTER_ORDERBOOK_DIR` | the store's source | The order-book parquet folder (`l1/`, `l2/`): `build-store`'s source, and where events are read from |
| `BACKTESTER_PAGE_CACHE_DIR` | `~/.backtester-mcp/page-cache` | Where reads of a few minutes of the order book (`get_level_flow`, the queue model, events) keep the page locations of the parquet row groups they read, so a later process (the harness starts one per decision) reads only the pages it needs without walking the page headers again. `off`: no cache (each process walks them, about a second per day on a slow disk). One file per source file and row group, valid only for that file's size and mtime, with a checksum; a missing, stale or damaged file is ignored and rebuilt. Deleting the folder costs time, never a value |
| `BACKTESTER_CLOCK_FILE` | | Replay clock file, `{ "now": "<ISO>" }`, re-read on every call |
| `BACKTESTER_NOW` | | Fixed replay time when there is no clock file (one of the two is required) |
| `BACKTESTER_START` / `BACKTESTER_END` | none | The replay window (ISO, UTC); `END` must be after `START` |
| `BACKTESTER_RUN_ID` | `default` | Names the run (letters, digits, `.`, `_`, `-`) |
| `BACKTESTER_STATE_DIR` | `~/.backtester-mcp/runs/<run id>` | The run's folder: `state.json` (account, orders, fills), its lock, and the default journal |
| `BACKTESTER_ACCOUNT_ID` / `BACKTESTER_ACCOUNT_NAME` | `1` / `BACKTEST-<run id>` | The simulated account |
| `BACKTESTER_START_BALANCE` | `100000` | Starting balance |
| `BACKTESTER_BALANCE_SCHEDULE` | unset | Replay only: a JSON file of `{ at, balance, dayPnl }` entries the replay driver appends (a practice day that starts from an account state part way through an attempt). From each entry's time the balance is its `balance` plus later fills, and today's realized P&L (the daily loss limit, the account snapshot) counts its `dayPnl`. Re-read on every call; a missing file is no schedule, a malformed one fails the account read. Never a live setting; not shown in `get_server_config` |
| `BACKTESTER_SLIPPAGE_TICKS` | `1` | Ticks of slippage per market and stop fill |
| `BACKTESTER_FEES_MICRO` / `BACKTESTER_FEES_MINI` | `0.37` / `1.40` | Fees per side per contract |
| `BACKTESTER_FILL_MODEL` | `touch` | How resting limits fill (see [Queue fills](#queue-fills-backtester_fill_modelqueue)): `touch` when a bar reaches the price, as the harness's simulated broker; `queue` only on a trade through the price by a tick, or once the volume traded at the price covers the size that rested ahead of the order plus its own size (all or nothing). Pinned per run |
| `BACKTESTER_MARKET_FILL` | `now` | When market orders fill (see [Fills](#fills)): `now` at the replay moment they are placed, as live; `next-bar` at the next one-minute bar's open (the rule before this setting; runs created then keep it) |
| `BACKTESTER_JOURNAL_PATH` | `<state dir>/journal.jsonl` | The journal (same JSONL format as projectx-mcp's; the harness's order gate reads it) |
| `BACKTESTER_TRADING_ENABLED` | `false` | Order tools are refused unless `true` |
| `BACKTESTER_ALLOWED_ACCOUNT_IDS` / `BACKTESTER_ALLOWED_SYMBOLS` | any | Comma-separated; symbols are roots (`MNQ,MES`) |
| `BACKTESTER_MAX_ORDER_SIZE` / `BACKTESTER_MAX_POSITION_SIZE` | `1` / `2` | See [Guardrails](#guardrails-the-model-cannot-override) |
| `BACKTESTER_MAX_DAILY_LOSS` | `500` | `0` turns it off |
| `BACKTESTER_ENV_FILE` | `.env` | Another file to load settings from |
| `MCP_TRANSPORT`, `PORT`, `HOST`, `MCP_HTTP_AUTH_TOKEN` | stdio, `8787`, `127.0.0.1` | HTTP mode (`--http` or `MCP_TRANSPORT=http`); the token (16+ characters) is required there |

## The replay clock

The server's "now" is the replayed time, never the wall clock. It reads `BACKTESTER_CLOCK_FILE` on every call, falling back to `BACKTESTER_NOW`, and reports it as `get_server_config.serverTime`. A replay driver writes the file and moves it forward; the server reacts on the next call:

- **On every call**, before answering, the run is synced to the clock: every one-minute bar between the last synced time and now is processed in order. A bar's **open** fills market orders waiting for it (only when no bar contained the moment they were placed, or in a `next-bar` run: by default a market order fills when it is placed); its **close** (once `t + 1 min <= now`) settles resting orders against its high and low.
- `get_bars` and `get_quote` see only bars closed by now (capped at `BACKTESTER_END`). `includePartialBar: true` adds the bucket still forming, built from closed one-minute bars only.
- The clock may only move forward within a run. A clock earlier than the run's synced time is an error: start a new run instead.
- Results depend only on the data, the window, the clock sequence and the orders: the same inputs give the same fills. Nothing in fills, state or journal timestamps uses the wall clock, and nothing is random.

Drive the clock by hand with the clock CLI:

```bash
node dist/clock.js --file /tmp/clock.json --set 2024-03-05T14:30:00Z
node dist/clock.js --file /tmp/clock.json --step 1        # one minute
node dist/clock.js --file /tmp/clock.json --next-bar 5    # to the next 5-minute close
node dist/clock.js --file /tmp/clock.json                 # print it
```

### The replay window

`BACKTESTER_START` and `BACKTESTER_END` bound a run. Bars before `START` stay available to `get_bars` as lookback history; after `END`, `get_bars` is capped at `END` and nothing fills on later bars. While the clock is before `START` or after `END`, orders that add exposure answer `Blocked by risk guardrail: …`; closes, cancels and risk-reducing orders are still taken. Once no bar is left to fill on before `END` (the clock is at or past `END`, or the next bar opens after it and, with `BACKTESTER_MARKET_FILL=now`, no bar that closes by `END` contains the clock: in the last whole minute before `END` market orders still fill at once at that minute's open), `close_position`, `partial_close_position` and market orders that reduce the position fill at the last close at or before the clock (and `END`), without slippage, as the harness backtester settles a trade still open at the end of its data (reason `end`); other orders are refused with `OutsideTradingHours`.

Orders are also refused (`OutsideTradingHours`) when the market is closed at the replay time: the next one-minute bar after now falls in a later trading day (the daily break, weekends, holidays) or there is no data after now.

### Runs, isolation and the lock

All mutable state lives in the run's folder (`BACKTESTER_STATE_DIR`, by default `~/.backtester-mcp/runs/<BACKTESTER_RUN_ID>`): `state.json` and, unless `BACKTESTER_JOURNAL_PATH` says otherwise, `journal.jsonl`. Every process started with the same folder shares the run (the harness starts the server more than once: its gateway and its runner). Each call is one transaction: take the lock file (`state.json.lock`), read the clock and the state, sync, act, write atomically (write and rename), release. A lock older than 30 seconds is treated as left by a crashed process and removed; a caller gives up after 60 seconds. A run records its account and fill settings (account id, start balance, slippage, fees, the market fill rule, the fill model) when it is created and refuses a process configured differently. A run created before the market fill rule was recorded filled market orders at the next bar's open, so it keeps `next-bar`: continue it with `BACKTESTER_MARKET_FILL=next-bar` (a process with the default `now` is refused with that hint), or start a new run. Give parallel replays different run ids or folders, and don't mix server builds from before and after the market fill rule on one run (an older build doesn't check the rule). To replay again from the start, use a new run id or delete the folder.

## Guardrails the model cannot override

The same checks and semantics as projectx-mcp's, with `BACKTESTER_` names:

| Setting | Default | Effect |
|---|---|---|
| `BACKTESTER_TRADING_ENABLED` | `false` | Order tools are refused unless this is `true`. Read-only tools always work. |
| `BACKTESTER_ALLOWED_ACCOUNT_IDS` | any | Only these accounts can be traded. |
| `BACKTESTER_ALLOWED_SYMBOLS` | any | Contract roots, e.g. `MNQ,MES` (ids are `BT.<ROOT>`). |
| `BACKTESTER_MAX_ORDER_SIZE` | `1` | Maximum contracts per order. |
| `BACKTESTER_MAX_POSITION_SIZE` | `2` | Maximum absolute net position per contract, counting every resting same-side order that could fill (limit, join, stop and trailing stop) and market orders waiting for the next bar when they add to the position or go through flat (bracket legs and closes never count), also when `modify_order` grows a resting order. An order is checked (position and daily loss) when it opens exposure: the worst case ends further from flat, or the order itself goes through flat. Pure reduction and protective orders (a stop and a target covering the position) are always allowed. |
| `BACKTESTER_MAX_DAILY_LOSS` | `500` | Once realized P&L after fees for the trading day (from 17:00 CT / 18:00 ET, replay time) reaches −this amount, only orders that reduce the position are allowed. `0` turns it off. |
| `BACKTESTER_START` / `BACKTESTER_END` | none | Orders that add exposure are refused while the replay clock is outside the window. |

Refusals read `Blocked by risk guardrail: …` and are journaled as `order_blocked`, as with projectx-mcp.

**Limits at fill time.** The max position and the daily loss limit are also enforced when an order fills, as a broker enforces server-side limits: a close, a bracket leg or a reducing market order can flatten the position first, and an opposite order accepted earlier would then fill as a new entry. Before any fill of a client order, the server checks the position the fill would leave. A fill that opens exposure (grows the position or goes through flat) past `BACKTESTER_MAX_POSITION_SIZE`, or while the daily loss limit is reached, is rejected whole: the order gets status `rejected` (5) with a `rejectReason` in `search_orders` (an extra field), and nothing fills, not even the reducing half of an order going through flat. Reducing fills, bracket legs and closes are never rejected. Fills are checked one at a time against the position the fills before them left. At placement, an order that by itself only reduces the position is never refused, whatever rests beside it.

A stop or target you placed yourself (not a bracket leg) and left resting after the position closed is your own order: when it triggers it fills as a new entry if that stays within the limits, or comes back `rejected` if it would breach one. `close_position` cancels every working order on the contract once it is flat; after a partial close or an exit by your own order, cancel leftovers yourself.

## Order handling (as projectx-mcp)

The order tools answer exactly as projectx-mcp's do, so the harness treats both the same: the same inputs, result fields, statuses, messages, error codes and journal entries (`test/parity.test.ts` pins them against copies of projectx-mcp's). The live server is the reference; this server adapts to it.

- **Brackets.** `ticks` are distances: under 4 (`MIN_BRACKET_TICKS`) is refused before anything is placed (`Blocked by risk guardrail: stopLossBracket is 3 ticks; the minimum bracket distance is 4 ticks.`, journaled as `order_blocked`). The server signs them by side as projectx-mcp sends them (a long's stop negative, its target positive; a short the reverse), and the fill engine puts the stop on the loss side and the target on the profit side whatever sign the caller gave.
- **Protection.** A market entry with a `stopLossBracket` that opens (a new position, an add, or a reversal) gets `protection` in its result (`src/protect.ts`, projectx-mcp's `protectEntry` step for step): `protected` when it filled and working stops on the side opposite the new position cover all of it (`stopOrderId`, `filledSize`, `fillPrice`, `targetPlaced`); `flattened_stop_unconfirmed` when they don't (the server closes the whole position and cancels the contract's orders; the call still succeeds); `not_filled` (an error: `success: false`, `errorCode` 2 `OrderRejected`, projectx-mcp's message) when the entry was rejected at fill or hasn't filled when the call answers (no bar contains the moment, or a `next-bar` run): the server cancels it, as projectx-mcp cancels an entry not filled within its check window; `unknown` (an error starting `UNPROTECTED POSITION MAY BE OPEN`) when the flatten isn't confirmed. A resting entry with a stop-loss bracket gets `pending_fill`. Protection notes are journaled with the tag `protection`.
- **`BACKTESTER_MARKET_FILL=next-bar` can't open a bracketed market entry**: such an entry never fills when it is sent, so it always comes back `not_filled` (cancelled). Use the default `now` fill (harness replays do); enter with a limit or stop order in an old `next-bar` run.
- **`close_position`** closes the whole position at market, then, once the contract is flat, cancels every working order on it and verifies. A close that has to wait for the next bar answers `still_open`; when it fills there and leaves the contract flat, it cancels the orders that were working when it was sent (the live server's post-flat cancel), not ones sent after it. The result: `status` `flat` (success), `still_open` (the close waits for the next bar or was refused; the orders stay, so the position keeps its stop) or `legs_left`, with `close` (the close request's outcome), `positionNet`, `positionSize`, `cancelledOrderIds`, `remainingOrderIds`. On a contract already flat the close is `PositionNotFound` and the call is `flat`.
- **`canTrade`.** The simulated account has `canTrade: false` once its balance is at or below zero. Then an opening order (a reversal counts as opening) is refused with `errorCode` 4 `AccountViolation` and `Blocked by risk guardrail: account <name> has canTrade=false (locked by the firm); only orders that reduce a position are allowed.`, journaled as `order_blocked`. An order on the opposite side of the position and no larger than it always passes.
- **Tick rounding** (`src/ticks.ts`, ported from projectx-mcp): prices go onto the tick grid away from the market (stops and trailing stops: sell down, buy up; limits: buy down, sell up; a stop-limit's limit with its stop) and the result reports `snapped: { field: { from, to } }`. `modify_order` rounds `limitPrice`/`stopPrice` by the working order's side and type, passes `trailPrice` through unchanged, and journals a rounding as a `note` tagged `tick-snap`.
- **Answer budget.** projectx-mcp answers every order tool within 9.5 s; here every call is one local transaction and answers at once, with the same contracts.

## Fills

The fill engine (`src/fills.ts`) is ported from the harness's simulated broker, [`scripts/lib/backtest/sim-broker.js`](https://github.com/johnamcruz/futures-trading-harness/blob/main/scripts/lib/backtest/sim-broker.js) (the fill model the harness backtester's `engine.js` drives), cited by function in the code, so a replay fills the way a backtest does. One timing rule is the replay's own, because replay must behave like the live market: a market order sent inside a minute fills at that moment (a live market order fills within seconds), where the sim-broker, which only orders at bar boundaries, has no such case. At a bar boundary both fill at that bar's open plus slippage.

| Order | Fill |
|---|---|
| Market (entries, `close_position`, `partial_close_position`) | At once, at the replay moment it is placed, as a live market order fills within seconds: the open of the one-minute bar containing that moment (the price the minute in progress opened at: no tool shows it yet, since quotes and bars show closed bars only) plus `BACKTESTER_SLIPPAGE_TICKS` in the order's direction, stamped at the moment. Nothing after the moment is read: not that bar's high, low or close, nor later bars. When the moment is a bar's open this is the harness backtester's fill exactly. If no bar contains the moment (no trade in that minute), the order waits in `list_open_orders` for the next bar's open, the next price there is. With `BACKTESTER_MARKET_FILL=next-bar`: always the next bar opening at or after the moment (at once only when the clock sits exactly on a bar's open). In the session's last minute, and in the last whole minute before `BACKTESTER_END`, a market order fills (the bar contains the moment); other orders need a next bar in the same trading day and the window. |
| `join_bid` / `join_ask` on arrival | Join the last close. When that price is marketable at the open of the bar containing the moment (a buy at or above it, a sell at or below it) they fill at once at the limit or the better open, without slippage, stamped at the moment; otherwise they rest as limits. |
| Stop (`stop`, stop-loss legs, trailing stops) | The stop price less slippage; if the bar opens through the stop, the bar's open less slippage. |
| Limit (`limit`, take-profit legs, `join_bid`/`join_ask`) | The limit price, or a better open. No slippage. Touch fills (`BACKTESTER_FILL_MODEL=touch`, the default); with `queue`, a reached limit also needs a trade through its price or its queue traded ([Queue fills](#queue-fills-backtester_fill_modelqueue)). |
| Stop and target touched in one bar | The stop fills (the conservative reading). |
| Brackets | Legs sit `ticks` from the entry's fill price (slippage included). A market entry's legs are checked from the first bar opening at or after the fill: on its fill bar when it filled at that bar's open; from the next bar when it filled inside a bar (the rest of that bar is not checked: its high or low may have come before the fill, and the part after it is unknown, so it is left out rather than guessed; a next bar that opens through a leg fills it at that open, gap rule). A filled leg cancels its sibling (OCO); all bracket legs are cancelled when the position is flat or reverses, and a leg never opens a position. An order that only reduces the position gets no legs; one that goes through flat gets legs for the new part. |
| Limit or stop entries filled inside a bar | Their stop-loss leg is checked on the same bar too (pessimistic: the stop is assumed hit after the entry), at its own price less slippage; the take-profit leg from the next bar. Fills inside a bar are stamped at the bar's close. |
| Orders placed inside a bar | Checked from the next bar that opens at or after that moment (no look-back). Resting orders already working through that bar settle at its close, after a market fill made inside it (whether the bar's high or low came before the moment is unknown, and reading them at the moment would look ahead). |
| Modify / cancel | Take effect at once, as at a live broker (and the sim-broker's `cancel()`): a cancelled order never fills; a modified order is checked on its new terms from the bar in progress on (a bar is settled only once it closes, so the new terms apply to that whole minute, up to 59 seconds before the modify). A waiting market order can't be modified; cancel it. |
| Trailing stop | Placed at `trailPrice` (an absolute level); after each bar the stop follows the bar's extreme at the original distance, never loosening. The harness runner trails with `modify_order` instead. |
| P&L and fees | Ticks × tick value × size; fees per side per contract on every fill. Daily P&L resets at 17:00 CT (18:00 ET). |

### Queue fills (`BACKTESTER_FILL_MODEL=queue`)

A touch fill is optimistic: live, a price that is touched and turns often leaves a resting order unfilled in the queue,
and those are exactly the trades a fade at a level is made of. With `BACKTESTER_FILL_MODEL=queue` a resting limit (an
entry, a reducing limit, a take-profit leg) that a bar reaches fills only when:

- **the bar trades through its price by at least one tick** (a buy limit: the bar's low a tick or more under it; a
  sell: the high a tick or more over it); or
- **the volume traded at its price covers the size resting ahead of it plus the order's own size** (FIFO:
  `queueTraded >= queueAhead + size`). All or nothing: an order fills whole, never in part; until its own size has
  traded too, only a trade through fills it (a size-3 buy with 5 ahead needs 8 sold into the bid, not 6). The size ahead is read from the order
  book when the order is placed (or modified to a new price or a bigger size: it joins the back of the queue at its price,
  read at the modify time, and counts from the modify on, so on a day without the tape the bar rule counts from the next
  minute, never the earlier prints of the modify's own minute; a size cut keeps its place): at the best
  bid (a buy) its size, inside the spread 0, behind it the size of the last L2 change at that price in the 5 minutes
  before (`store.ts#queueAt`, `events.ts#queueAhead`). The data's book keeps about ten levels a side: a price deeper
  than that (on 2024-01-23 RTH, every price 16 ticks or more under the bid), or one whose last change was a remove (it
  may only have left the kept depth), has an unknown queue. A placement reads about 0.25 s of order-book rows. The volume at the price is the store's per-minute volume at price
  (`get_bars` flow's), on the order's side only (a buy rests on the bid: the sell-aggressor prints at its price trade
  the queue ahead of it; buy-aggressor prints there never do), counted over the minutes the order was live and reached
  (each minute once), from the minute it became live (no look-back, as every resting order).

What it does not know is counted against the order, never for it:

- the queue is unknown (`queueAhead: null`) when the book didn't show the price (deeper than the depth the data keeps,
  no quote on that side, a day without order-book data) and for a take-profit leg, which the server places inside a
  fill (the book can't be read there): such an order fills only through its price;
- the per-minute volume at price counts the prints the flow engine could side; the few it can't are left out, so the
  queue is traded no faster than it was;
- a CSV series (no store) or a minute without flow counts no volume: only a trade through fills.

**The flow format.** The store's manifest states its flow format; a server build whose `FLOW_FORMAT` differs (an old build
against a rebuilt store, or the reverse) never serves its flow as null: it says so at startup, `get_server_config`
reports it in `flowFormatError` (and fails while `BACKTESTER_BARS_ORDER_FLOW=true`), and `get_bars` with order flow is
refused, naming both formats: rebuild the server or the store. A store built without order flow is not a mismatch.

**Trade-time fills (the tape).** `build-store` writes each day's trade tape beside its flow file
(`derived/NQ/tape/<date>.bin.gz`, `src/tape.ts`): every print of the day in the data's order with the side the flow
engine inferred for it. Under `queue`, a minute whose day has a current tape for the order's contract settles print by
print (`fills.ts#closeOnTape`): a resting order live by a print (placed or modified at or before it; a bracket leg from
the print after the fill that made it, so a stop-loss is never filled on its entry's own print) fills at the first print
that reaches it, stamped at that print's time (ms): a limit at its price, through by a tick or on its queue, counted print
by print with the prints into its side; a stop at its price, or the print's when that traded through it, less slippage.
Every call settles the tape up to the replay clock first (the prints of the minute in progress so far are history, a
per-contract cursor in the run's state keeps each print settled once): an order modified or cancelled at :30 finds what
the prints before :30 did (a stop hit at :10 is filled at :10 at its old price; the modify answers that no working order
is there), and the prints after :30 meet the new terms; the minute's close settles the rest. A market order (an entry,
`close_position`, `partial_close_position`) fills at the last print before the moment plus slippage, stamped at
the moment: searched in the moment's minute and then back over at most 5 earlier minutes of the same day
(`store.ts#LAST_PRINT_LOOKBACK_MINUTES`), so a moment on a minute boundary reads the minute before it; the minute's
open only when no print is found there. The days with a tape are listed in the manifest
(`tape.days`), and only those are read, so a run pinned to a manifest fills one way. Without a tape (not built, stale, a CSV series, a
day without L1, another contract than the day's front), or in a minute of more than 100000 prints (`MARK_STRIDE`:
their print marks would collide with the next minute's; logged as a warning, the run goes on), the minute settles on the
bar's range as above, stamped at its close, and nothing of it settles before its close. For an over-stride minute that rule can be less strict than the tape for one kind of stop: a stop whose activeFrom falls inside the minute (one placed at a moment within it). The bar rule reads only orders live from the bar's open, so it never judges that stop on this bar, while the tape would have read the prints after it; a stop at a price inside the bar's range may therefore survive a minute that hit it. (Bracket legs from a fill inside the minute are judged too, pessimistically, on the whole bar. A stop modified mid-minute keeps its activeFrom, so it is judged on the bar at its new price and is not named.) Each such stop, live from inside the minute at a price inside its bar's range and still open after it, is named in a warning (`order <id> (stop <price>) survived the over-stride minute ...`). The store has never reached the stride: scanned over every one of its 1,510 tape days (2021-05 to 2025-11, the store as rebuilt on 2026-12-13), its busiest minute held 38,428 prints (2022-07-13 13:43Z, 09:43 ET), 38% of 100,000. On the real store the over-stride fallback (and only it: the bar rule for a day without a tape is reached as described above) is unreachable; it is a guard for data the store doesn't hold. The order shows which: `fillStamp` `trade` or `bar-close`; `get_server_config.fillStamp` is `trade` under
`queue`. A store built before the tape existed needs `npm run build-store` over its months again (unchanged flow days
are rebuilt once, for their tape); the rebuilt manifest differs, so a run started on the old store can't be resumed
(start a new run). **A rebuild changes the manifest's hash** (the tape and its `tape.days` are part of the manifest
every run pins): every run pinned to the store before the rebuild is refused on its next call with the reason, and
its results can't be extended or replayed on the new store; start those runs again under a new `BACKTESTER_RUN_ID`.

**Stops and server-placed legs on the tape.** Under `queue` on a day with the tape, stops (entries, stop-loss legs,
trailing stops) trigger print by print: on the first print at or through the stop, filled at the worse of the stop and
that print (a buy: `max(stop, print)`; a sell: `min`) plus slippage, stamped at the print. A bracket's stop leg is live
from the print after the one that filled its entry (never on the entry's own print). A take-profit leg the server places
inside a fill has no `queueAhead` (the book can't be read there), so it fills only on a print through its price by a
tick, never on its queue. Trailing stops ratchet on the bar, at the minute's close, as without the tape (the harness
trails its own stop with `modify_order`).

**Limits.** Fills are all or nothing (no partial fills, above). Across contracts, a minute is settled contract by
contract (each contract's prints in their own order), not print by print across them, so within one minute two
contracts' fill stamps can be out of time order, and the account's daily loss sees one contract's fills of that minute
before the other's; one contract's fills are always in order. A run trading one contract (the usual case) is not
affected.

An MNQ order reads NQ's book, prints and volume at the price (the store holds NQ only): the queue and the volume that
trades it are in the same contract, a proxy for the micro's own. The order shows how it filled: `search_orders` adds
`queueAhead` and, once filled, `fillModel` (`through` or `queue`) and `fillStamp`. Stops, stop-loss legs and market orders keep their rules (slippage, gap opens). A
run records its fill model when it is created and refuses a process set otherwise (a run created before the setting
fills on a touch).

**`close_position` and partial closes.** By default a close fills when it is sent (above), so it waits only when no bar contains the moment or in a `next-bar` run; the rules below are for a waiting close. `close_position` is always taken and means "flat after everything sent before it". It fills in arrival order with the contract's other waiting market orders and flattens whatever is open when it fills, so the position ends flat even with an add waiting beside it. If something else flattens the position first, the close stays visible as an open reduce-only order on a flat contract until its bar: it then flattens an entry sent before it that reopened the position, or cancels itself. Sending it again while one waits is a no-op (success, nothing added), unless a client market order arrived after the waiting close: then the close moves after that order (the waiting one shows `cancelled`). While a close waits, new orders are checked at placement against the flat position it will leave (a sell "reducing" a long the close will remove is an opening order: limits and the daily loss apply). Arrival is when an order was placed: one placed before a close and modified after it still counts as sent before it. `partial_close_position` never closes more than is open; while a `close_position` waits it reduces what was sent after the close, and with nothing sent after it answers `OrderPending`. Closes are never cancelled by other fills: each closes what it can when it fills and cancels itself otherwise. Orders that only reduce (closes, bracket legs) carry `reduceOnly: true` (an extra field) in order results.

**Order of fills.** A market order (or marketable join) filled when it is placed fills at that moment, after every bar event up to it. Each one-minute bar has two moments: its open (waiting market orders fill) and its close (resting orders settle against its range). All opens of a minute come before any of its closes. Within a contract the order never changes: market orders by arrival, resting orders stops first, then by order id. Across contracts, each moment runs in two passes: first every contract's fills up to (not including) its first fill that would open exposure, then the rest of every contract in the same order. So realized gains and losses at a moment on other contracts count before an opening fill: since the order inside a minute is unknown, this is pessimistic for losses (a same-minute loss can block an entry) and optimistic for gains (a same-minute gain can lift a daily-loss block). That holds for fills at a bar's open or close. A market order filled at a moment inside a minute is checked against what has settled by then: a resting stop on another contract that the minute's range takes settles at the minute's close, after it, so that loss doesn't block it (counting it would read the minute's high or low before they happened). The daily loss limit still applies to every fill after that close.

## Order flow (`get_bars` `includeOrderFlow`)

`get_bars` takes projectx-mcp's two order-flow inputs: `includeOrderFlow` (default: the server's `BACKTESTER_BARS_ORDER_FLOW`, false unless set; without flow the result is unchanged) and `flowWindows` (at most 5 sizes, each 1-50 bars). As in projectx-mcp, a call that leaves either out gets the server's configured default instead: `BACKTESTER_BARS_ORDER_FLOW` (`true` turns flow on) and `BACKTESTER_BARS_FLOW_WINDOWS` (e.g. `5,20`), so a client can call `get_bars` the same way for every broker and let each server's configuration decide. Explicit arguments always win, `includeOrderFlow: false` included; `get_server_config` reports both settings (`flow.barsOrderFlow`, `flow.barsFlowWindows`). The result has projectx-mcp's shape: a `flow` object on every bar and an `orderFlow` object beside `bars`. The fields are those of projectx-mcp's live field contract (its `docs/ORDER-FLOW-DESIGN.md`), ported function by function from its `src/orderflow.ts` and `src/flowtools.ts` into `src/orderflow.ts` and `src/flowtools.ts` here:

| `flow` field | Meaning |
|---|---|
| `bv`, `sv`, `delta` | Aggressor buy and sell volume of the bar's minutes, and `bv - sv` |
| `trades`, `volume` | Prints and their volume, sided or not |
| `vwap` | Σ(minute vwap × minute volume) / Σ volume, rounded to 10 decimals; null with no volume |
| `ofiTrade` | `(bv - sv) / (bv + sv)`; null when 0 |
| `ofiQuote` | Sum of the minutes' Cont-Kukanov-Stoikov quote OFI; null when any minute's is null (no book all minute) |
| `imbalance` | Plain mean of the minutes' time-weighted top-5 book imbalance `(B - A) / (B + A)` (each minute weighs the same, as live); null when no minute has one |
| `largeBuy`, `largeSell` | Volume of sided prints of at least `largePrint` contracts (`BACKTESTER_FLOW_LARGE_PRINT`, 10) |
| `cvd` | Session cumulative delta: Σ(bv - sv) from the trading-day start (17:00 America/Chicago) through the bar's last minute (a bar crossing a session start takes its last minute's session). Null when any minute from the session start through the bar's end is missing or incomplete |
| `rthCvd` | Σ(bv - sv) from 08:30 America/Chicago of the trading day through the bar's last minute; only for a bar that ends after 08:30 and at or before 15:00 CT (a bar straddling 08:30 counts from 08:30; one straddling 15:00 is null, not cut); null when any minute from 08:30 is missing or incomplete |
| `poc` | Point of control: the traded price with the most sided volume over the bar's minutes; a tie goes to the price nearest the bar's `vwap`, then the lower price |
| `stackedBuy`, `stackedBuyLow`, `stackedBuyHigh` | The longest run of consecutive ticks whose footprint `buyImbalance` is set (ask(P) >= 3 x bid(P - 1 tick), ratio 3, nonzero denominator), its length (0 when none) and its lowest and highest price (null when 0); equal lengths: the higher run |
| `stackedSell`, `stackedSellLow`, `stackedSellHigh` | The same for `sellImbalance` (bid(P) >= 3 x ask(P + 1 tick)) |
| `stackedBuyVolume`, `stackedSellVolume` | The run's absolute size: the aggressive side's volume (askVolume for the buy run, bidVolume for the sell run) summed over the run's levels (an MNQ bar counts NQ's contracts); 0 when there is no run; null when the run is null |
| `stackedBuyVsNormal`, `stackedSellVsNormal` | That volume per minute of the bar over the session's normal volume per minute before the bar (live's `get_level_flow` `normal.volumePerMin`: the median volume of the complete minutes with trades of the bar's trading day before its first minute, null under 5 of them), 2 decimals; missing and incomplete minutes are left out as `levelNormal` leaves them out; null under 5 such minutes, for a bar spanning 17:00 CT, or outside the 4 days' session reach of `cvd` (live: also after a failed session read, which history never has) |
| `stackedBuyMinRatio`, `stackedSellMinRatio` | The run's weakest level: the smallest ratio across the run's levels by the flag's own comparison (ask(P) / bid(P - 1 tick) for the buy run, bid(P) / ask(P + 1 tick) for the sell run), rounded down to 2 decimals (3.996 is 3.99: a reader's "at least 4:1 on every level" is never passed by rounding up); at least 3, since every level of a run is flagged (a level with nothing on the other side is never flagged, so it ends a run); null when the run length is 0 or the run is null |
| `volumeVsRecent` | The bar's `volume` over the mean `volume` of the 10 spans of its size just before it (as `windows`, whether or not a bar exists there), rounded down to 2 decimals (1.5 = 150 %); null unless all 10 are complete and start at or after the 17:00 CT start of the bar's session (so from the session's 11th bar on), or when they traded nothing. Always null for bars over 136 minutes (the bar and its 10 spans never fit in one session; no extra span is read for them). Not bound to the session reach: the minutes read for the bars reach 10 spans before the first one (`flowRange`), so a call of one bar has it too. An MNQ bar uses NQ's flow `volume` |
| `normalMinutes` | How many minutes that median is of (live's `get_level_flow` `normal.minutes`), given under 5 too; null when there is no baseline (a bar spanning 17:00 CT, outside the reach); 0 = none yet. Compare it with the minutes since 17:00 CT before the bar: far fewer is a partial sample (the store's data started late, as on 2024-01-08) |
| `complete` | Every minute of the bar is present and complete (below). Otherwise every other field is null. |
| `windows["n"]` | `{ofiTrade, delta}` over the n bar spans ending with this bar, going back by span whether or not a bar exists there; null unless every span is complete |

**The session reads (`cvd`, `rthCvd`, `poc`, `stacked*`)** are live's definitions, anchors and null rules unchanged (projectx-mcp `docs/ORDER-FLOW-DESIGN.md`, "Bars"), ported from its `src/orderflow.ts` (`barReads`, `rthWindow`, `rthCumulativeDeltas`, `pointOfControl`, `FOOTPRINT_IMBALANCE_RATIO`) and `src/flowtools.ts#withFlow`. All are null unless the bar is `complete`; `poc` and `stacked*` are also null when a minute's per-price volume does not add up to its sided volume; sessions and the 08:30 / 15:00 CT anchors are DST-correct (`rthWindow`). The replay's equivalents of live's live-only mechanics:

- **Per-price volume is stored.** Live keeps each minute's volume at price in its feed; the store's flow files now carry it too (`vap`, per minute, sided prints only; `FLOW_FORMAT` 4), so a store built before this change has no flow until `build-store` rebuilds it (the manifest's flow format is checked: a store of another flow format than this build's `FLOW_FORMAT` is refused, never served as null or stale flow: `get_bars` with flow fails naming both formats, and so does `get_server_config` while order flow is on; README "The flow format"). The tick size the `stacked*` fields need is the flow source's (NQ 0.25, `FLOW_TICK`): always known, so live's `orderFlow.tickNote` (tick not yet looked up) never appears.
- **The 4-day reach is kept, with the replay clock as "now".** `cvd` and `rthCvd` are served for bars of the sessions from the one containing "now's trading-day start minus 4 days (plus 2 h for DST)" up to 2 days after now's trading-day start; other bars have them null and `orderFlow.sessionNote` says so (live's text). "Now" is the replay clock (clamped at `BACKTESTER_END`), so a run sees at each moment exactly the reach live would have had. Live's bound caps its work; here it costs nothing (the store holds every minute) and is kept so a reader sees the same nulls at the same age, as live is the reference.
- **No 24 h history limit, no recorder, no time bound.** Live's feed keeps 24 h of minutes and reads older ones from the recorder's CSV; the store has every minute, so the session sums read straight back to the session start (at most 4 sessions) with no CSV, no truncation or read-error notes, and no 3 s budget.
- **A minute with no L1 data is incomplete, so `cvd` is null after one.** The existing completeness rule (README "Completeness") applies to the session sums: a data-less minute in the session (rare overnight; a roll inside the session also breaks it, as the minutes before it are on the other contract month) nulls `cvd` from it to the session's end and `rthCvd` if it falls at or after 08:30 CT. Live's equivalent is a gap in the feed. **Read `rthCvd` in regular hours: session `cvd` is usually null in replay.** (Plainly: on real data the session `cvd` is null on most days.): the session's first minute (the 18:00 ET open) usually holds opening-auction prints that neither the quote rule nor the tick rule can side (the engine starts each session with an empty quote and tick sign, README "Checked against the data" choice 1), so that minute is incomplete and the session sum is unknown (March 2024: 3 of 17 checked sessions had a `cvd`; `rthCvd`, which starts at 08:30 CT, is unaffected). Live has the exchange's side flag for those prints. The owner decided to keep `cvd` honest: no side is made up for the opening print, so `cvd` stays null on those days (and `bv`/`sv`/completeness of that minute are unchanged). The regular-session sum `rthCvd` is the value to read; it is correct and non-null on every complete RTH bar.

`orderFlow` is `{sourceContractId, largePrint, windows, recorded, note}` (plus `sessionNote` when a bar falls outside the reach), live's keys exactly (`test/bars-parity.test.ts` diffs them against projectx-mcp's `get_bars` when `PROJECTX_MCP_DIR` is set). Live's `get_bars` has no `coverage`, so neither does this one: what history adds goes into `note` (sides inferred, `ofiQuote` unvalidated, and the trading days in the range without order flow in the store). Minute gaps of the data are in the store's manifest (`gaps.minutes`), not in the result. `note` says what `complete` means here. Only minute and hour bars carry flow; each bar covers the whole UTC minutes `[t, t + span)`. Day and week bars, and bars with no flow history, get empty flow and a note, as on live:

- **MNQ carries NQ's flow** (same contract month): `BT.MNQ.M24` bars read `BT.NQ.M24`'s minutes, and `sourceContractId` says so. A micro is treated as its full-size contract.
- **MES** would carry ES's, but the local order-book data is NQ only: its bars get empty flow and the note `No order-flow history for BT.ES`. No other root has flow.
- **The CSV series** (`BT.MNQ`, `BT.NQ`, back-adjusted) carries none: order flow comes from the derived store's contract months, at raw prices.

**Bar-field words (`barFields`).** `get_server_config` also returns `barFields`: projectx-mcp's own one-line words for the bar flow fields a reader needs (`flow.delta`, `flow.cvd`, `flow.rthCvd`, `flow.stackedBuy`, `flow.stackedSell`, `flow.poc`, `flow.ofiTrade`, `flow.ofiQuote`, `flow.largeBuy`, `flow.largeSell`, `flow.complete`, then `flow.stackedBuyVolume`, `flow.stackedBuyVsNormal`, `flow.stackedSellVolume`, `flow.stackedSellVsNormal`, `flow.normalMinutes`, then `flow.stackedBuyLow`, `flow.stackedBuyHigh`, `flow.stackedSellLow`, `flow.stackedSellHigh`, `flow.stackedBuyMinRatio`, `flow.stackedSellMinRatio`, `flow.volumeVsRecent`: twenty-three, in live's order (the harness prints its `prompt.brokerFieldsShown`, 11 as shipped, so it shows the last twelve once it raises that to 23); `flow.imbalance` is deliberately not described, as live's, and `flow.ofiQuote`'s words, "null when the bar is incomplete or a minute had no valid book", are this server's null rule too (`barFlow` nulls an incomplete bar or any minute with no book; the comparison with live's `ofiQuote` values is still unvalidated, `orderFlow.note` says so), in the shape a trading harness prints beside the values (`{ "<dotted path on a bar>": { meaning, per?, digits? } }`). The words are live's, word for word and key for key (the five stacked-run entries' final words decided 2026-12-15 under the owner's delegation, "Decide on open issues as quant") (`barFields` in `src/config.ts` is projectx-mcp's function unchanged): live is the reference, so they change only when live's do. They are true here too, and that is why live chose them: "buyer-initiated" and "seller-initiated" name no source of the side (here sides are inferred, and `orderFlow.note` keeps saying so); "complete in this server's data" is this server's completeness (the data's own coverage, above); the large-print shares are shown per `flow.volume` (never `v`: a micro's `v` is its own volume, its flow is the full-size contract's). "A micro's bar shows its full-size contract's trades" describes MNQ only here (NQ's flow): MES bars carry empty flow (every value null, `complete: false`; no ES data), so the words stay true there, `complete` false saying the values say nothing. The large-print words carry `BACKTESTER_FLOW_LARGE_PRINT`; set it equal to live's `PROJECTX_FLOW_LARGE_PRINT` (both default 10), or the two servers state and compute different thresholds. They are words only: no field, value, fill or clock changes.

### How history approximates live

projectx-mcp computes order flow from the TopstepX market hub: trades with the exchange's aggressor flag, and a book from depth messages timed when they arrive. The local data (MarketTick NQ L1/L2) has neither the flag nor receive times. The design doc's "What history lacks" table says what to do instead; this is what `src/flowengine.ts` (the engine) and `src/flowstore.ts` (the store) do:

| Live (projectx-mcp) | History (this server) |
|---|---|
| Trade side from the `GatewayTrade` type flag (0 buy, 1 sell, else none) | **Inferred**: the quote rule against the L1 quote in force strictly before the print (an earlier exchange timestamp: a quote at the print's own µs doesn't count): at or above the ask a buy, at or below the bid a sell. A locked or crossed quote (bid >= ask), or a side not quoted yet, says nothing; then the tick rule (the sign of the last price change, kept over unchanged prices, carried through a session over 00:00 ET, reset at each session start). A print neither rule can side has no side, like a live print without a flag: its minute is incomplete. The note says so. **The opening auction print** (live's rule, `orderflow.ts#openingAuction`, `FLOW_FORMAT` 5): the trading day's first print is matched in the auction, neither a buy nor a sell. History has no flag, and a side inferred for that print is not one (in 2021-05..2025-11, 997 of 1,107 sessions have no quote or trade before it, so no side; in the other 110 a pre-open quote gave it one, 106 of them carrying the data's own opening-price statistics at the same µs). So the first print at or after 18:00 ET, and any print at its exact exchange time (µs; live compares at the hub's ms), counts in `volume` and `auctionVolume`, in no side, and is not a gap, when the data shows it is the first: a session stretch starting at 18:00 ET (never a 00:00 ET file boundary without a carried state, which is mid-session) with an L1 row in every minute from 18:00 ET to the print's. Any other sideless print still is one, e.g. a print 1 µs after it at the same price. The session baselines (`normal`, the stacked runs' VsNormal) leave its volume out, as live does. |
| Prints by exchange time (ms) | Exchange time (µs; a minute holds the same prints as with ms truncation) |
| Book, `ofiQuote` and `bookImbalance` by receive time | Exchange time: receive latency isn't recoverable |
| One L1 state per depth message | **Not validated.** One L1 state per exchange timestamp (`L1_STATE_GROUPING` in `src/flowengine.ts`): all L1 and L2 rows sharing a µs are one update; an unchanged state adds no OFI event. That groups only about 0.1% of the rows, and nobody knows yet which grouping of history reproduces live's per-message stream, so `ofiQuote` is not claimed to match live: the note says so. Minutes recorded live by projectx-mcp's flow recorder will calibrate the grouping. |
| A price-keyed book from `GatewayDepth` DomTypes | Price-keyed too: level 1 is the L1 touch, the levels behind it the L2 levels strictly outside the touch in price order (a price-keyed book where level 1 comes from L1 and the L2 ranks sit behind the touch); an L2 add or update sets the size at its price, a remove clears it; on every L1 change the levels through the new touch are removed and the touch level takes the L1 size (live's rule: a new best bid at P removes the bids above P, then sets P; the mirror for asks), so no level comes back with a stale size when the touch moves away and back; the L2 `depth` (rank among the non-empty levels, not a tick distance) isn't used. The top 5 levels per side, as live. |
| Book validity: a sized level on each side since the last Reset or disconnect | Both sides of the touch seen with size since the session start |
| Book and OFI chain start over at a Reset or a disconnect | They start over at each session start (18:00 ET, Sunday 18:00 ET) and end at each session end; across 00:00 ET the engine state carries from one day file to the next |
| L2 always there while subscribed | On a day without L2 rows (the manifest's `gaps.l2`) `bookImbalance` is null; `ofiQuote` (from L1) is still there. The day after one (its session carried over 00:00 ET) has no levels behind the touch until L2 rows arrive, so its imbalance stays null until then |
| `complete`: subscribed before the minute, settled, no silence over 10 s, the quote feed's volume agrees with the prints, every print sided with a usable timestamp | `complete`: the minute ended by the replay clock; its day's flow is current in the store; it has at least one L1 row (a quote change or a trade: the data is there, the minute-level stand-in for live's silence rule; in March 2024 the only such minutes are 76 on Sunday 2024-03-10 between the open and a reopening at 19:33 ET, when the data has nothing); the roll table puts the data on the bar's contract month then (not another contract, not unassigned, not inside an exception stretch); and every print sided or an opening auction print. Exchange timestamps are always usable, so `badTimestamps` is 0. |
| Late prints (after their minute was final) and prints replayed after a reconnect aren't applied | Neither exists: every print is in its exchange minute |
| Bar `t` as `History/retrieveBars` returns it | The bars this server builds (minutes and hours aligned to UTC), each covering `[t, t + span)` |

**No look-ahead.** Nothing at or after the replay cutoff (the clock, capped at `BACKTESTER_END`) reaches a result: a minute counts only once it has ended by the cutoff; the minute in progress and later ones are empty and incomplete (their stored values are never read), so a bar still forming (`includePartialBar`) has no flow. A minute's values use only rows inside it plus the state before it.

### The flow store, and why it is built ahead

The build computes every minute's flow from all of the day's L1 and L2 rows (`derived/NQ/flow/YYYY-MM-DD.json.gz`: the minute rows of the day's Globex hours, the source rows they came from, and the engine state at the day's end with its hash). `get_bars` only reads these small files.

**Why at build time, not lazily with a cache:** one day's flow needs every row of the day decoded (about 6 M L1 and 4-10 M L2 rows, 2.5 s and over 1 GB of memory) and the session state carried from the day before; and the harness runs a server process per replay cycle, so a cache in memory wouldn't outlive the first call. Built ahead, the flow costs about 70 s per month once (2-6 s per day), 1.2 MB of store per month, and a `get_bars` call with flow about 10 ms. It is also fixed for a run: the manifest's `flow` section (`format`, the book's `tick` and `levels`, and the days whose flow is current) is part of the manifest a run pins.

**Versioned and resumable.** `FLOW_FORMAT` (in `src/flowstore.ts`) is bumped with any change to the computation; a file of another format is rebuilt. A day's file is current when its format, its source rows (file, size, mtime, row group, rows) and the hash of the engine state it started from (the previous day's end, when the session runs on over 00:00 ET) all match; so a rebuilt day rebuilds the next day of its session, and the manifest lists a day only when its whole chain is current.

```bash
BACKTESTER_DATA_DIR=/path/to/data BACKTESTER_ORDERBOOK_DIR=/path/to/nq_l2_parquet \
  npm run build-store -- --from 202105 --to 202511        # bars and order flow; --no-flow for bars only
```

About 100-110 s per month with the flow on this machine class.

**Operating it:**

- **Building flow into an existing store changes its manifest** (the `flow` section is added or changes), so the manifest hash every run pinned no longer matches: every run in progress on that store is refused and must start again (a new `BACKTESTER_RUN_ID`). The same holds for any rebuild that changes the flow (a new `FLOW_FORMAT`).
- **`FLOW_FORMAT` 5** (the opening auction print, with the `auction` column; the tape's `TAPE_FORMAT` 2, side code 2) needs the flow rebuilt: a store of format 4 serves no flow to this build until `build-store` rebuilds it (bars are untouched).
- **The build peaks at about 4.2 GB of memory** (one day's L1 and L2 columns decoded at once; about 3 GB with `--no-flow`). Build flow between runs, not while replays are running on the same machine.

### Checked against projectx-mcp's golden vectors

`test/vectors/projectx/*.json` are byte-for-byte copies of projectx-mcp's `vectors/*.json` (schema `projectx-orderflow-vector/1`) at commit `99fa72b86f7e46de087339d7b5b9509a834518af` (projectx-mcp `feat/stack-zone-and-recent-volume`: `stack-zone.json` added (the stack zone, the runs' smallest ratios rounded down, `volumeVsRecent`: a buy run whose weakest level is 3.996:1, a sell run, a bar whose 10 spans reach into the previous session, an incomplete bar, and a bar asked alone as MNQ), and every `get_bars` bar of the other vectors gains `stackedBuyMinRatio`, `stackedSellMinRatio` and `volumeVsRecent` with no other value changed; one listed exception: `rth-reads.json`'s 3-minute bar from 14:28Z has `volumeVsRecent` null live and 1.07 here, because live's 7-week feed silence touches 13:58Z, the first minute of its 10 spans, and history has no receive time; before that, `af6138d` (projectx-mcp `fix/auction-print-side`: `opening-auction.json`, `opening-auction-late.json`, `-flagged`, `-silence`, `-skipped` and `-mismatch` added: the opening auction print from a feed live before 17:00 CT, and what keeps a sideless first print from counting (a subscription inside the 2 s grace, a flagged first print, a silence ending after 17:00 CT, a skipped item, a trade-feed mismatch in 17:00 CT's minute); the others changed only in `orderFlow.note`, which states the exception and is not compared; their data unchanged since `dd907bb` (`feat/stacked-run-volume`: the flow vectors of `e51ae50` with the stacked runs' volume, ratio and baseline count added to every `get_bars` bar of `bars-and-session.json` and `rth-reads.json`, and `stacked-runs.json`: a previous-session minute that must not count, a 10:1 on 10 contracts, a 3:1 on 300 a level, a sell run, no run, too few baseline minutes, an incomplete bar, a 5-minute bar; every bar also gains `normalMinutes`; `level-flow.json`, `get_level_flow`, unchanged)). Its eight `get_level_flow` calls match exactly with no exception: the converter keeps live's tick history (from the contract's first `get_level_flow` call: prints after the subscription, book changes with their size before at receive time, resets, the book's validity, a pruned level as a removal) and live's completeness (silences over 10 s, the median print delay, the approach only inside the covering live interval, the window ending 2 s before now). The vector does not exercise the silence or the approach-gap rule. **The golden vector never runs `src/levelstore.ts`** (the store path: the tape and the visible L1+L2 book): that path is checked by `test/levelstore.test.ts` (hand-computed values, look-ahead, every incomplete case, a real day and a real data gap when the local data is present), not against live, and `test/vectors/projectx-config/level-fields.json` (live's `levelFields` words) is pinned beside `bar-fields.json` (`test/levelflow.test.ts`; `src/levelflow.ts` is checked verbatim against live's with `PROJECTX_MCP_DIR`). `test/vectors.test.ts` pins their sha256; with `PROJECTX_MCP_DIR` pointing at a projectx-mcp checkout it also checks they equal the files at that commit (`PROJECTX_MCP_DIR=/path/to/projectx-mcp npx vitest run test/vectors.test.ts`; skipped otherwise).

`test/vectors/projectx-config/bar-fields.json` is a byte-for-byte copy of projectx-mcp's `vectors/config/bar-fields.json` (schema `projectx-bar-fields-vector/1`: the large-print threshold in, `get_server_config`'s `barFields` out, at the default 10 and at 25), taken at commit `99fa72b86f7e46de087339d7b5b9509a834518af` (projectx-mcp `feat/stack-zone-and-recent-volume`: seven entries appended; twenty-three entries in live's order: delta, cvd, rthCvd, stackedBuy, stackedSell, poc, ofiTrade, ofiQuote, largeBuy, largeSell, complete, stackedBuyVolume, stackedBuyVsNormal, stackedSellVolume, stackedSellVsNormal, normalMinutes, stackedBuyLow, stackedBuyHigh, stackedSellLow, stackedSellHigh, stackedBuyMinRatio, stackedSellMinRatio, volumeVsRecent; `flow.complete`'s opening auction sentence from `af6138d`). `test/barfields.test.ts` pins its sha256 and checks in every run, with no other checkout, that this server reproduces every case exactly (key order included) from `BACKTESTER_FLOW_LARGE_PRINT`, that `get_server_config` serves them, and that they pass the harness's broker-interface rules for `barFields` (ported; with `FTH_HARNESS_DIR` set, the harness's own `barFieldProblems` and `barFieldDocsOf` check them too). With `PROJECTX_MCP_DIR` set, `test/barfields.test.ts` also checks the copy equals live's file at that commit (`git show`; a checkout without the commit fails), and `test/bars-parity.test.ts` compares the words with live's own `barFields` and the copy with live's current file. The always-on test is a tripwire against accidental edits, not proof of equality with live: a change of the copy, its sha256 and the code together passes it, and only the `PROJECTX_MCP_DIR` run catches drift from live. So before every pull request run the suite with both checkouts set: `PROJECTX_MCP_DIR=/path/to/projectx-mcp FTH_HARNESS_DIR=/path/to/futures-trading-harness npm test`.

The converter (`test/flowvectors.ts`) turns the vectors' hub pushes into this repo's normalized events: trades at their exchange time, with the side from the vector's flag and live's opening auction verdict (computed at conversion with live's coverage: the subscription interval) (as the design doc says; the inference is tested on its own in `test/flowengine.test.ts`); depth messages through live's DomType book rules into L2 level changes, a reset per `Reset` item, and one L1 state per message; a disconnect as a reset; the subscription intervals as the data's coverage. The engine then computes each call's minutes, and the result is assembled with this repo's `orderflow.ts` and `flowtools.ts`. **Every flow field of every served call matches exactly, bit for bit**: the per-minute rows of `get_order_flow` (bv, sv, delta, volume, trades, vwap, high, low, maxPrint, large prints at two thresholds, ofiTrades, ofiQuote, bookImbalance, badTimestamps, sidelessVolume, auctionVolume, complete, cumDelta), `cumulativeDelta`, the `get_footprint` bars, and `get_bars`' `flow` and windows (MNQ to NQ, 5-minute and hour bars, windows reaching before the first bar), except these live-only cases, each listed and asserted in the test:

| Vector | Field | Live | History | Why |
|---|---|---|---|---|
| completeness | 22:04 `complete` | false | true | a silence over 10 s between hub messages: receive-time liveness |
| completeness | 22:06 `complete` | false | true | the quote feed's volume rose with no print: the trade-feed cross-check |
| completeness | 22:08 print fields | not applied | applied | a late print (received after its minute was final); history has no receive time |
| completeness | 22:09 `complete` | false | true | the silence around the disconnect touches its settle window |
| completeness | 22:10 print fields | not applied | applied | a print replayed after the resubscribe (the minute is incomplete in both) |
| completeness | 22:13 `complete`, and `cumulativeDelta.asOf` | false, 22:12 | true, 22:13 | not settled yet: live's settle grace grows with the measured receive delay |
| opening-auction-mismatch | 22:00 `complete`, the session's `cumDelta`/`cumulativeDelta`, and `get_level_flow`'s `complete` | false, null | true, known | the quote feed's volume rose with no print in 17:00 CT's minute (the trade-feed cross-check): live holds the minute incomplete and does not let the opening print stand there; history has no quote-volume feed |

Not compared: the rows' `source` (`live` there, `history` here) and the footprint's `sources`; projectx-mcp's `coverage` (its subscription state; the design doc exempts it); `orderFlow.recorded` and `note` (server texts); and `get_trades`, `get_market_depth` and `get_top_of_book`, which are views of the live feed this server doesn't have.

### Checked against the data: March 2024

Built for 202403 in a scratch data folder, the flow was compared minute by minute with an independent minute-flow dataset built from the same L1 data (the same quote-then-tick inference, CKS OFI per side), on the 27,517 minutes both have:

| Field | Agreement |
|---|---|
| `volume` | 100.00% of minutes equal |
| `bv` and `sv` (and so `delta`) | 99.92% of minutes equal; 0.003% of the volume sided differently; correlation of delta 0.99997 |
| `ofiQuote` | 86.78% of minutes equal, correlation 0.99999; 99.91% equal without the one-state-per-timestamp grouping. This compares two history computations, not history with live: `ofiQuote`'s match with live is unvalidated (above) |

The differences are choices: (1) at each 18:00 ET open this engine starts from an empty quote and no tick sign, so the opening auction's prints before any price change have no side and the minute is incomplete (measured at `FLOW_FORMAT` 4; since format 5 the opening auction print itself is not a gap, see above) (19 minutes in the month: the opens, two sparse minutes of the Sunday evening of 2024-03-10, and a reopening auction from a crossed book that evening at 19:33 ET), where the independent dataset sides them from the pre-break quote and tick; (2) at 00:00 ET the independent dataset's tick rule restarts with the day file while this one carries the session (3 minutes off by 1-2 contracts); (3) a locked or crossed quote: the independent dataset checks the ask first, this engine uses the tick rule; (4) `ofiQuote`: grouping several touch changes within one µs into one state (`L1_STATE_GROUPING`, not validated against live) changes 13% of minutes slightly; the rest are chain starts (per day file and side there, per session here). the independent dataset also has 148 minutes this store doesn't: rows in the daily break and after the Friday close, outside Globex hours, which the store drops. Not measured yet: how often the inferred side matches the exchange's flag, and which L1 grouping reproduces live's `ofiQuote`; both need minutes projectx-mcp's flow recorder has recorded live.

Live's Best rules (`FLOW_FORMAT` 2: removing the levels the touch moves through; 3: the touch level taking the L1 size) left `bv`, `sv` and `ofiQuote` unchanged; each moved the minutes' `bookImbalance` slightly (format 2 vs 1: 0.0024 on average, at most 0.25, correlation 0.998; format 3 vs 2: 0.0036 on average, at most 0.23, correlation 0.997).

## Trade metrics

Fills are grouped into **round trips** (`src/metrics.ts`), computed from the run's whole fill history and the one-minute bars, deterministic and without lookahead: only bars closed at or before the clock (capped at `BACKTESTER_END`) are read.

**Round trip.** A position episode on one contract: it opens with the fill that takes the net position away from flat (or the part of a fill beyond flat when it reverses), includes every add and partial exit, and ends with the fill that returns the position to flat or reverses it. A reversing fill ends one round trip and opens the next. Its `id` is the id of its opening fill.

**Where they appear** (extra fields only; no existing field or input changes):

| Tool | Extra fields |
|---|---|
| `search_trades` | Every fill: `roundTripId`. A fill that reduced the position: `exitReason` (`partial` when the round trip goes on, else the round trip's reason). The fill that ended a round trip: `roundTrip` (the object below). A reversing fill's `roundTripId` is the round trip it ended; the next one's id is that fill's own `id`. |
| `get_performance` | `roundTrips: { overall, byContract }`: the round trips that ended in the window (complete even if they began before it) |
| `list_open_positions`, `get_account_snapshot` | Each position: `roundTrip`, the trade so far (`open: true`; exit fields, `reason`, `r` and `rNet` null; `gross`, `fees`, `net` realized so far) |

**Per round trip** (`roundTrip`):

| Field | Definition |
|---|---|
| `direction`, `entryTime`, `entryPrice`, `entrySize` | The opening fill (its part beyond flat for a reversal) |
| `averageEntryPrice`, `maxSize`, `closedSize` | Size-weighted average of all opening and adding fills; largest open size; contracts closed |
| `exitTime`, `exitPrice`, `exitFillId` | The ending fill's time and id; size-weighted average price of all closing fills |
| `reason` | From the ending fill's order: `stop` (a stop-loss leg or client stop not moved during the trade), `trail` (a trailing stop; a stop moved with `modify_order` during the trade; or, once you cancelled or moved the initial stop's order (with `cancel_order` / `modify_order`, before the exit), a client stop placed after the trade's first minute at another price: a cancel-and-replace move; other stops, such as a scale-out stop or an add's stop, read `stop`, also when the engine cancelled a bracket leg by OCO), `target` (a take-profit leg, or a limit or `join_bid`/`join_ask` order, whatever the P&L), `close` (`close_position`, `partial_close_position` or a market order), `end` (filled at the last close after `BACKTESTER_END`), `other` |
| `partialExits`, `reversed` | Closing fills that did not end it; whether it ended by going through flat |
| `initialStop`, `risk`, `riskDollars` | The initial stop (below); `risk` = \|entryPrice − initialStop\| in price; `riskDollars` = risk ÷ tickSize × tickValue × entrySize. All null without an initial stop |
| `maePoints`, `maeTicks`, `maeDollars`, `maeR`, `maeTime` | Maximum adverse excursion (≤ 0) |
| `mfePoints`, `mfeTicks`, `mfeDollars`, `mfeR`, `mfeTime` | Maximum favourable excursion (≥ 0) |
| `barsHeld` | One-minute bars the round trip was open from the bar's open to its close |
| `gross`, `fees`, `net` | Sum of the closing fills' `profitAndLoss`; fees of all its fills (a reversing fill's fees split by size); gross − fees |
| `r`, `rNet` | gross ÷ riskDollars (the harness's `r`) and net ÷ riskDollars; null without an initial stop |

Dollars are rounded to cents, R to 0.001 (as the harness rounds it).

**Excursions.** The round trip's running P&L at a price x is *realized so far + sign × (x − average entry) × tickValue ÷ tickSize × open size* (gross). MFE is its largest value and MAE its smallest, both starting at 0 at the entry. It is sampled at every fill of the round trip (at the fill price, with the position before the fill); at the high and the low of every closed bar the position was held through whole (open from the bar's open, after any fill at that open, with no fill on the contract inside the bar); and at the open of a bar with a fill inside it when the position was held into that bar. A bar with a fill inside it contributes nothing else, since whether its high or low came before or after the fill is unknown: an entry filled inside a bar (a limit or stop entry, or a market order filled at a moment inside a bar) starts from its fill, and on the bar of a stop, target or market exit inside a bar only the bar's open and the fill count. A bar still in progress at the clock never counts as held. `…Dollars` is that P&L; `…R` = dollars ÷ riskDollars; `…Ticks` and `…Points` are the dollars per contract open at that moment (with no partial exit before it, exactly the price's distance from the average entry); `…Time` is the bar's open time (as `get_bars` labels it) or the fill's time.

**Initial stop.** The stop-loss bracket leg of the opening order, priced from the opening fill (as the fill engine places it). Otherwise, among the client `stop` and `trailing_stop` orders on the closing side that were placed before the opening fill or within the minute after it (before the trade's first bar closed and before the trade ended), still working after the fill (one filled or cancelled before it, even at the same instant, belonged to an earlier trade; the server keeps the order of events within an instant), and on the losing side of the entry at their price when they began protecting the trade: the closest to the entry. Later moves don't change it. A trailing stop's ratchets before the entry are not tracked. Stop prices (and cancels) are recorded with their order among fills at placement and at each `modify_order` from this version on; for orders in a run's state from an earlier version, the current price stands in for the original (an earlier move then reads as the initial stop, and its fill as `stop`; a cancel-and-replace made before the upgrade reads `stop`), and events at the entry's instant are ordered by time only. With several stops (scale-out stops), the closest one sets the risk for the whole entry size, so R is on the tighter stop.

**Matching the harness backtester.** The harness's `engine.js` records `r`, `mfeR`, `maeR`, `barsHeld` and `reason` per trade from `sim-broker.js#onBar`, for one fixed-size position. For such a trade the definitions here give the same values, with one documented difference: on the bar of an exit inside the bar, the harness also counts that bar's whole high and low (its MFE uses the high on a stop's bar, its MAE the low on a target's bar). Here that bar counts only its open and the fill, so `mfeR` is never above the harness's, and `maeR` matches on stop exits. The harness has no adds, partial exits or reversals; here they are part of one round trip as described above. The harness's runner-made reasons (`eod`, `max_bars`, `policy`, …) arrive here as `close_position`, so they read `close`.

**Aggregates** (`get_performance.roundTrips.overall` and `byContract`), over the round trips that ended in the window, in exit order. A round trip wins when `net > 0` and loses when `net < 0`, as the harness counts it.

| Field | Definition |
|---|---|
| `trades`, `wins`, `losses`, `scratches`, `winRate` | Counts; wins ÷ trades |
| `grossPnL`, `fees`, `netPnL` | Sums |
| `avgWin`, `avgLoss`, `expectancy` | Average net of winners, of losers, of all ($) |
| `profitFactor` | Net of winners ÷ \|net of losers\| (null with no loss) |
| `maxDrawdown` | Largest peak-to-trough fall of the realized equity curve: cumulative net per round trip, from 0 ($) |
| `tradesWithR` | Round trips with an initial stop; the R fields below use only these |
| `avgWinR`, `avgLossR`, `expectancyR` | Average `rNet` of winners, of losers, of all |
| `avgMaeRWinners`, `avgMfeRWinners`, `avgMaeRLosers`, `avgMfeRLosers` | Average `maeR` and `mfeR` of winners and of losers |
| `winnersPastMinus1R` | Share of winners whose `maeR` reached −1 (down a full R before ending a winner) |
| `avgBarsHeld` | Average `barsHeld` |

The per-fill statistics `get_performance` already returned (`overall`, `byContract`: closing fills, gross P&L per fill) are unchanged.

## Use with the harness

Register it as a broker in `~/.futures-trading-harness/brokers.json` (an entry like the harness's `topstepx` one in `mcp-configs/brokers.json`), with `"replay": true`, then select it with `FTH_BROKER=backtester` (or make it the default with `"broker": "backtester"`):

```json
{
  "brokers": {
    "backtester": {
      "description": "Replay broker over local historical bars (backtester-mcp)",
      "repo": "https://github.com/johnamcruz/backtester-mcp",
      "replay": true,
      "entryEnv": "BACKTESTER_MCP_ENTRY",
      "journal": "~/.backtester-mcp/runs/default/journal.jsonl",
      "journalEnv": "BACKTESTER_JOURNAL_PATH",
      "env": [
        "BACKTESTER_DATA_DIR", "BACKTESTER_CLOCK_FILE", "BACKTESTER_NOW", "BACKTESTER_START", "BACKTESTER_END",
        "BACKTESTER_RUN_ID", "BACKTESTER_STATE_DIR", "BACKTESTER_ACCOUNT_ID", "BACKTESTER_ACCOUNT_NAME",
        "BACKTESTER_START_BALANCE", "BACKTESTER_SLIPPAGE_TICKS", "BACKTESTER_FEES_MICRO", "BACKTESTER_FEES_MINI", "BACKTESTER_MARKET_FILL", "BACKTESTER_FILL_MODEL",
        "BACKTESTER_TRADING_ENABLED", "BACKTESTER_ALLOWED_ACCOUNT_IDS", "BACKTESTER_ALLOWED_SYMBOLS",
        "BACKTESTER_MAX_ORDER_SIZE", "BACKTESTER_MAX_POSITION_SIZE", "BACKTESTER_MAX_DAILY_LOSS",
        "BACKTESTER_JOURNAL_PATH", "BACKTESTER_MCP_ENTRY"
      ],
      "paperEnv": { "BACKTESTER_TRADING_ENABLED": "false" }
    }
  }
}
```

And in the harness home's `.env` (`~/.futures-trading-harness/.env`, or the replay's own `FTH_HOME`):

```bash
BACKTESTER_MCP_ENTRY=/absolute/path/to/backtester-mcp/dist/index.js
BACKTESTER_DATA_DIR=/absolute/path/to/your/data
BACKTESTER_CLOCK_FILE=/absolute/path/to/replay/clock.json
BACKTESTER_RUN_ID=my-replay
BACKTESTER_JOURNAL_PATH=/absolute/path/to/.backtester-mcp/runs/my-replay/journal.jsonl
BACKTESTER_TRADING_ENABLED=true
BACKTESTER_START=2024-03-01T00:00:00Z
BACKTESTER_END=2024-04-01T00:00:00Z
```

Set `BACKTESTER_JOURNAL_PATH` explicitly whenever you change the run id or state folder: the harness's order gate reads the journal from that path. The gateway, the contract translator (`MNQ` → `BT.MNQ`), the order gate and the runner talk to it through the interface as to any broker.

**The harness's clock.** For a replay, set the harness's `FTH_REPLAY_NOW` to the same time as the clock file. The harness honours it only for a replay broker: the selected broker says `"replay": true` in `brokers.json` (and shares no server or variables with a live one), and its server's `get_server_config` reports `replay: true` and a `serverTime` within 5 minutes of `FTH_REPLAY_NOW`, which this server does when both come from the same clock. Otherwise the harness refuses the override and its gate refuses new entries. A process's environment is fixed when it starts, so the harness drives one cycle per process (a fresh harness run or `autotrader.js --once` per clock step), in a harness home of its own (`FTH_HOME`). See the harness's `docs/HARNESS-DESIGN.md`, "Replay clock".

### Conformance check

From a futures-trading-harness checkout, with a clock in session:

```bash
BACKTESTER_DATA_DIR=/path/to/data BACKTESTER_NOW=2024-03-05T15:00:00Z BACKTESTER_STATE_DIR=$(mktemp -d) \
  node scripts/check-broker-mcp.js --symbol MNQ -- node /absolute/path/to/backtester-mcp/dist/index.js
```

It lists the tools, makes read-only calls, and ends with `conforms to the broker MCP interface`. Replay-only fields of `get_server_config` (`window`, `clock`, `dataStore`, `dataGaps`) are extra fields the interface allows (its `docs/BROKER-MCP-INTERFACE.md` lists `dataGaps` as optional and replay-only): a live server never sends them, and a harness without them behaves as before.

## Use with Claude (or any MCP client)

```bash
claude mcp add backtester \
  --env BACKTESTER_DATA_DIR=/path/to/data \
  --env BACKTESTER_CLOCK_FILE=/path/to/clock.json \
  --env BACKTESTER_TRADING_ENABLED=true \
  -- node /absolute/path/to/backtester-mcp/dist/index.js
```

Then move the clock with `node dist/clock.js` between turns. `npm run start:http` serves Streamable HTTP at `/mcp` (with `MCP_HTTP_AUTH_TOKEN`).

## Differences from projectx-mcp

| | projectx-mcp | backtester-mcp |
|---|---|---|
| Time | Wall clock | Replay clock (`BACKTESTER_CLOCK_FILE` / `BACKTESTER_NOW`) |
| Contract ids | `CON.F.US.MNQ.H25`, every listed expiry with its full history | `BT.MNQ.M24` per expiry where the [derived store](#local-order-book-data-the-derived-store-nq-and-mnq) covers the clock (its own bars only while the data was on that contract; `get_bars` adds the previous contract's bars shifted by the roll spread before its switch, one contract back); elsewhere `BT.MNQ`, one continuous series per root (`name` is the front-month ticker) |
| `get_bars` units | second to month | minute, hour, day, week (from one-minute data); `second` and `month` answer an error |
| `get_quote` | SignalR feed | Last closed one-minute bar; `bestBid = bestAsk = lastPrice`; `null` when no bar in 15 minutes |
| Brackets | Only with Auto OCO Brackets on the account; a "Position Brackets" refusal is journaled as an account-setup problem | Always available: a replay account is always bracket-capable, so that refusal is never simulated |
| Protection timing | Polls the fill and the stop leg within the 9.5 s budget | Reads the replay state once (final at once): an entry not filled when the call answers is cancelled (`not_filled`), a stop leg not there is not confirmed |
| `customTag` | Generated `pxm-<time>-<random>` when none is given | Generated `bt-<run id>-<order id>` (deterministic) |
| Journal | `order_sent` before each order write (for its reconcile of lost replies) | No `order_sent`: a replay call has no lost reply and no reconcile |
| Off-grid `trailPrice` in `modify_order` | Passed through; the broker decides | Passed through; the replay broker refuses it (`Rejected`) |
| `modify_order` size change when the working orders can't be read | Sent; the broker decides | A size increase is refused (`Blocked by risk guardrail: …`: it can't be checked against the limits); a size cut is taken |
| `canTrade` | Set by the firm | `false` once the simulated balance is at or below zero |
| Order flow (`get_bars` `includeOrderFlow`) | From its live market-hub feed (and the flow recorder): exchange trade-side flags, receive-time book, completeness from subscription, settle, silence and the quote-volume cross-check | From the local order-book history through the derived store (NQ, and MNQ carrying NQ's): inferred sides, exchange time, completeness from the data's own coverage ([details](#how-history-approximates-live)); no flow for the CSV series, MES or other roots |
| Days without order-book data | None: live always has its data | The day's bars from the price CSV (the front contract's, less its adjustment), no order flow; a day with no bars in either source is listed `bars: false` in `get_server_config.dataGaps` |
| Market orders | Fill at once | Fill at once, at the open of the one-minute bar containing the replay moment plus slippage (`BACKTESTER_MARKET_FILL=next-bar`: at the next bar's open) |
| Accounts | Your TopstepX accounts | One simulated account (`BACKTESTER_ACCOUNT_ID`) |
| Extra result fields | | `get_server_config`: `mode`, `replay`, `window`, `clock`, `data`, `dataStore`, `dataGaps`, `store`, run and fill settings; orders: `rejectReason`, `reduceOnly`; fills, positions, performance: [trade metrics](#trade-metrics) |
| Guardrail names | `PROJECTX_*` | `BACKTESTER_*`, plus the replay window |
| Order-flow tools | `get_order_flow`, `get_footprint`, `get_trades`, `get_market_depth`, `get_top_of_book`, `get_level_flow` | `get_level_flow` only (the others not served: order flow otherwise comes through `get_bars`) |
| `get_level_flow` (the tape and the book at given prices) | Its bounded live tick history (prints with the exchange's side flag; the `GatewayDepth` book, changes per depth message, timed by receive time); complete from its subscription, the book's validity and nothing dropped | The day's trade tape (sides **inferred**: the quote rule against the touch in force before the print, else the tick rule) and the visible book rebuilt from the store's L1 touch plus its MBP-10 L2 levels behind it (an L2 row at or through the touch left out), a change per **exchange timestamp** (all rows of one µs are one update), from a **10-minute warmup** before the window (a level that changes before its size is known gives no change, and makes the result incomplete when it is an asked price); baselines from the flow store; asOf at most the replay clock minus 2 s (live: now minus 2 s); complete only inside one session, with the day's tape and L2, the day on the asked contract month, no data hole (a minute of the window with no L1 row, or more than 10 s inside the window, or before asOf, with no L1 row: live's 10 s silence; 2022-10-14 13:41-13:55Z is one), and at most 12,000,000 book rows (one read per ET day; the cap is checked on the minute index before anything is decoded, so it bounds the decode too; a whole-minute hole before the window restarts the book, and one anywhere in the approach's 60-minute look-back stops the approach there). Measured on 2024-03-05 (prices 18000 and 17950, a fresh process): 5, 30 and 240-minute windows in 0.6-1.7 s and +270 to +620 MB once the files are in the OS cache; up to about 6 s on a cold disk (a reviewer measured 8.6 s and +733 MB for a cold 240-minute window before the cap moved ahead of the decode). Live-only rules history can't apply: its history starting at the contract's first call and the median print delay (history has no receive time). The silence rule differs in what counts: live counts any hub message (trades, depth, quotes) by receive time; history counts L1 rows (quotes and trades, not L2) by exchange time. **The visible book churns at its edge**: a level leaving or entering the 10-level depth is a remove or an add, so `bidPulled`/`askPulled` and the adds of a price far from the touch count that churn (live's book may be deeper, so these two can differ from live's there). Same keys, words (`levelFields`) and errors, in live's order |
| No equivalent | `realtime.ts`, `tunnel.ts`, Postman collection | `clock.ts` (the clock and its CLI), `fills.ts`, `bars.ts`, `metrics.ts`, the derived store (`calendar.ts`, `parquet.ts`, `events.ts`, `rolltable.ts`, `rolltable-nq.ts`, `store.ts`, `storebuild.ts`, `build-store.ts`) |

## Development and testing

```bash
npm run dev        # run from source with tsx (stdio)
npm test           # unit tests (Vitest)
npm run coverage   # tests + coverage report (thresholds in vitest.config.ts enforced)
npm run typecheck
npm run build
```

Every module in `src/` has tests in `test/`, except `index.ts`, which only wires dependencies together. Order flow: `test/flowengine.test.ts` (inference, quote OFI by hand, the book, imbalance), `test/flowstore.test.ts` (the build, completeness per gap type, the replay-clock clamp), `test/flowbars.test.ts` (`get_bars`), `test/vectors.test.ts` (projectx-mcp's golden vectors; `PROJECTX_MCP_DIR` adds the byte-identity check), and `test/barfields.test.ts` (`get_server_config.barFields` against projectx-mcp's copied bar-fields vector), and the session reads: `test/flowreads.test.ts` (live's unit tests of `cvd`, `rthCvd`, `poc`, `stacked*`), `test/flowreads-reach.test.ts` (the 4-day reach at the replay clock), `test/flowreads-props.test.ts` (cvd(bar) - cvd(previous) = delta, rthCvd likewise, signs, no look-ahead; DST days) and `test/flowreads-store.test.ts` (the same through synthetic parquet, the store and `get_bars`). Tests generate tiny synthetic CSVs and order-book parquet files in temp folders and never read real data. Each MCP tool is exercised through an in-memory MCP client; `test/replay.test.ts` runs the harness's flow (entry with a stop bracket, position, stop moved, exit, fills) and multi-day replays; `test/parity.test.ts` pins the order tools' results against projectx-mcp's (fields, types, statuses, messages); `test/metrics.test.ts` checks the trade metrics against hand-computed, tick-correct examples. An optional dev check compares them with the harness's simulated broker on the same bars: `FTH_HARNESS_DIR=/path/to/futures-trading-harness npx vitest run test/harness-parity.test.ts` (skipped without it). See [CLAUDE.md](CLAUDE.md) for the layout, the rules, and what to run before a pull request.

## License

Apache-2.0. See [LICENSE](LICENSE). The license covers this code, not any market data you use with it.
