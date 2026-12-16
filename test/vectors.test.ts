import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VECTOR_SCHEMA, expectedResults, runVector, type Vector } from "./flowvectors.js";

/**
 * projectx-mcp's golden order-flow vectors through this repo's computation
 * (converter: test/flowvectors.ts). Every flow field must equal the vector's
 * expected value exactly (bit for bit, floats included), except the cases listed
 * in EXCEPTIONS, where a live-only behaviour can't apply to history; each of
 * those is asserted too (the live value and the history value), so a change on
 * either side fails here.
 *
 * The copies in test/vectors/projectx/ are projectx-mcp's vectors/*.json at
 * PROJECTX_COMMIT (README "Order flow"). With PROJECTX_MCP_DIR pointing at a
 * projectx-mcp checkout, the last test checks they are byte-identical to the
 * files at that commit; without it, it is skipped.
 */

const DIR = join(import.meta.dirname, "vectors", "projectx");
import { PROJECTX_COMMIT } from "./flowvectors.js";
export { PROJECTX_COMMIT };
const SHA256: Record<string, string> = {
  "bars-and-session.json": "cbc5da768ab76a0219f9f6f7452d77b36e9419e31cf42a8e204612669347b04d",
  "book-fields.json": "87b8d5a225ba406a867b6fa405b0e0700cdd9d32bdca1a31a2a8d3049a1b135e",
  "completeness.json": "c72edf1eabb9f92dd629f0deeb82e14f4ebc20d67582de2e2731d800f2212455",
  "level-flow.json": "853984267056cbe82383bd54d87332a0d9d06be094518636a232b7ce37fee2b9",
  "opening-auction-flagged.json": "ae6749d8a830b167200d141add14b5d082a13c59e1e536a617f3b87b69234174",
  "opening-auction-late.json": "11b195c5d029e336a3163fa99b4faa7e103d9bfa33a27634af248b26c2a4c020",
  "opening-auction-mismatch.json": "655cc5c4a9c61fca517112eb93ae4083816e0f142fdb9d50df676cd56ee9b32c",
  "opening-auction-silence.json": "0be7d6e24ae2a278600c3493630d16fd6d6c8c33b9411cb52b6c0bacf321f278",
  "opening-auction-skipped.json": "213aa113f5e175fa5a3c632b2973f94a3fbcea8ec20e75145cb1c4137eba44b0",
  "opening-auction.json": "67ebeb27056ff7914f10226a66489dda078e3d0bfa66d4d8e05674e7b9ee0443",
  "rth-reads.json": "c1cab6d8be2549611f86c60c0fb965009a217a9f6d98b4894ee8a0526ad6f541",
  "stack-zone.json": "2d2d61451e2ba807b4f55f6b8ee6c734b5013fb1ae7078a3c793cef677f1c7d1",
  "stacked-runs.json": "826cbd70ae3e41ee133d875014cbcebf15705ae8b198d60facec41796aab32ee",
  "trade-fields.json": "90f4521bf55447946694e64dbf6d4fa46b8009a430dab0daad1fe9ac12da98d8",
};

const files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
const raw = (f: string) => readFileSync(join(DIR, f));
const load = (f: string) => JSON.parse(raw(f).toString("utf8")) as Vector;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/**
 * What is never compared, for every vector:
 * - `source` of a row ("live") and `sources` of a footprint bar (["live"]): the
 *   label of where the minute came from; here it is "history".
 * - `coverage` (get_order_flow, get_footprint): projectx-mcp's own subscription
 *   state; the design doc says it need not be reproduced.
 * - `orderFlow.recorded` and `orderFlow.note` (get_bars): the live recorder's
 *   status and live's completeness text; history has neither (its note says what
 *   complete means here).
 * - get_trades, get_market_depth and get_top_of_book: views of the live feed
 *   (its print buffer, its book, its L1 history); this server has no such tools.
 * - Trade sides: the converter passes the vector's exchange flag, as the design
 *   doc says to; history infers them (flowengine.test.ts tests the inference).
 */
const NOT_SERVED = new Set(["get_trades", "get_market_depth", "get_top_of_book"]);

interface Exception {
  /** Call index in the vector, then the path in its result. */
  call: number;
  path: Array<string | number>;
  live: unknown;
  history: unknown;
  why: string;
}

const LATE = "a print received after its minute was final: live never applies it; history has no receive time and applies every print in its exchange minute";
const REPLAYED = "a print timed before the resubscribe (replayed): live ignores it; history applies it in its exchange minute (the minute is incomplete in both)";
const printFields = (call: number, row: number, why: string, size: number) =>
  (
    [
      ["bv", 0, size],
      ["delta", 0, size],
      ["volume", 0, size],
      ["trades", 0, 1],
      ["vwap", null, 100],
      ["high", null, 100],
      ["low", null, 100],
      ["maxPrint", null, size],
      ["ofiTrades", null, 1],
    ] as const
  ).map(([field, live, history]): Exception => ({ call, path: ["rows", row, field], live, history, why }));

const MISMATCH = "17:00 CT's minute: the quote feed's session volume rose by 300 contracts the trade feed never delivered (the trade-feed cross-check); history has no quote-volume feed";
/** Every field where history can't match live, with the reason. Only completeness.json, opening-auction-mismatch.json and rth-reads.json have any. */
const EXCEPTIONS: Record<string, Exception[]> = {
  "rth-reads.json": [
    {
      call: 6,
      path: ["bars", 0, "flow", "volumeVsRecent"],
      live: null,
      // 12 contracts over the 3-minute bar from 14:28Z against its 10 spans from 13:58Z: 4 + 9 x 12 = 112; 10 x 12 / 112 = 1.0714.
      history: 1.07,
      why: "13:58Z (in the first of the bar's 10 spans): the feed's silence since the CDT day's last message ends at 13:58:10 and touches the minute (receive-time liveness), so it is incomplete in live; history has no receive time and the minute's data is there",
    },
  ],
  "opening-auction-mismatch.json": [
    { call: 2, path: ["rows", 0, "complete"], live: false, history: true, why: `22:00: ${MISMATCH}` },
    { call: 2, path: ["rows", 0, "cumDelta"], live: null, history: 0, why: "follows from 22:00 being complete in history" },
    { call: 2, path: ["rows", 1, "cumDelta"], live: null, history: 4, why: "follows from 22:00 being complete in history" },
    { call: 2, path: ["cumulativeDelta", "value"], live: null, history: 4, why: "follows from 22:00 being complete in history" },
    { call: 2, path: ["cumulativeDelta", "note"], live: "Unknown: not every minute since the session start (17:00 CT) is complete in live or recorded data.", history: undefined, why: "follows from 22:00 being complete in history" },
    { call: 3, path: ["complete"], live: false, history: true, why: `${MISMATCH}: live does not let the opening print stand in a contradicted minute` },
    { call: 3, path: ["note"], live: "Incomplete: a print in a band had no known aggressor side.", history: undefined, why: "follows from the same" },
  ],
  "completeness.json": [
    { call: 1, path: ["rows", 2, "complete"], live: false, history: true, why: "22:04: a silence over 10 s between hub messages (receive-time liveness); history has no receive time and its data is there" },
    { call: 1, path: ["rows", 4, "complete"], live: false, history: true, why: "22:06: the quote feed's session volume rose with no print (the trade-feed cross-check); history has no quote-volume feed" },
    ...printFields(1, 6, `22:08: ${LATE}`, 7),
    { call: 1, path: ["rows", 7, "complete"], live: false, history: true, why: "22:09: the silence from the last message before the disconnect touches the minute's settle window; history has the minute's data through its end" },
    ...printFields(1, 8, `22:10: ${REPLAYED}`, 9),
    { call: 1, path: ["rows", 11, "complete"], live: false, history: true, why: "22:13: not settled yet: live's settle grace grows with the measured receive delay (here 42 s, capped at 20 s), so it settles at 22:14:20, after the call at 22:14:12; history: ended by the clock" },
    { call: 1, path: ["cumulativeDelta", "asOf"], live: "2026-10-12T22:12:00.000Z", history: "2026-10-12T22:13:00.000Z", why: "follows from 22:13 being complete in history" },
  ],
};

/** The compared part of a call's result (expected or ours). */
function compared(tool: string, r: any): any {
  const c = structuredClone(r);
  if (tool === "get_order_flow") {
    delete c.coverage;
    for (const row of c.rows) delete row.source;
  } else if (tool === "get_footprint") {
    delete c.coverage;
    for (const b of c.bars) delete b.sources;
  } else if (tool === "get_bars") {
    delete c.orderFlow.recorded;
    delete c.orderFlow.note;
  }
  return c;
}

const at = (o: any, path: Array<string | number>) => path.reduce((x, k) => x?.[k], o);
const setAt = (o: any, path: Array<string | number>, v: unknown) => {
  const parent = at(o, path.slice(0, -1));
  parent[path.at(-1) as string | number] = v;
};

describe("projectx-mcp's golden order-flow vectors", () => {
  it("are the documented scenarios, byte for byte the pinned copies", () => {
    expect(files).toEqual(Object.keys(SHA256).sort());
    for (const f of files) {
      expect(sha(raw(f)), f).toBe(SHA256[f]);
      const v = load(f);
      expect(v.schema).toBe(VECTOR_SCHEMA);
      expect(`${v.name}.json`).toBe(f);
    }
  });

  for (const f of files) {
    it(`${f}: every flow field matches, except the listed live-only cases`, () => {
      const v = load(f);
      const { results } = runVector(v);
      const calls = v.steps.filter((s): s is Extract<typeof s, { call: unknown }> => "call" in s);
      const exceptions = EXCEPTIONS[f] ?? [];
      let compares = 0;
      calls.forEach((s, i) => {
        if (NOT_SERVED.has(s.call.tool)) return;
        const want = compared(s.call.tool, s.expect);
        const got = compared(s.call.tool, results[i]);
        for (const e of exceptions.filter((x) => x.call === i)) {
          expect(at(want, e.path), `${e.path.join(".")}: the vector's live value (${e.why})`).toEqual(e.live);
          expect(at(got, e.path), `${e.path.join(".")}: the history value (${e.why})`).toEqual(e.history);
          setAt(want, e.path, e.history);
        }
        expect(got, `${f} call ${i} (${s.call.tool})`).toEqual(want);
        // toEqual ignores key order: a bar's flow and windows must list their keys in the vector's (live's) order.
        if (s.call.tool === "get_bars") {
          (want as any).bars.forEach((b: any, k: number) => {
            expect(Object.keys((got as any).bars[k].flow), `${f} call ${i} bar ${k} flow keys`).toEqual(Object.keys(b.flow));
            for (const n of Object.keys(b.flow.windows)) expect(Object.keys((got as any).bars[k].flow.windows[n])).toEqual(Object.keys(b.flow.windows[n]));
          });
        }
        compares++;
      });
      expect(compares).toBeGreaterThan(0);
      // Every exception names a call that was compared.
      for (const e of exceptions) expect(NOT_SERVED.has(calls[e.call].call.tool)).toBe(false);
    });
  }

  it("the expected results of every served call are compared (none skipped by accident)", () => {
    const served = files.flatMap((f) => load(f).steps.filter((s) => "call" in s && !NOT_SERVED.has(s.call.tool)));
    const count = (tool: string) => served.filter((s) => "call" in s && s.call.tool === tool).length;
    expect([count("get_order_flow"), count("get_footprint"), count("get_bars"), count("get_level_flow"), served.length]).toEqual([25, 2, 14, 10, 51]);
    expect(files.every((f) => expectedResults(load(f)).every((e) => e !== undefined))).toBe(true);
  });

  it("the converter refuses an unknown schema", () => {
    expect(() => runVector({ ...load("trade-fields.json"), schema: "other/1" })).toThrow(/unknown vector schema/);
  });

  it.skipIf(!process.env.PROJECTX_MCP_DIR)(`the copies are byte-identical to projectx-mcp's vectors at ${PROJECTX_COMMIT.slice(0, 7)}`, () => {
    const dir = process.env.PROJECTX_MCP_DIR as string;
    for (const f of files) {
      const theirs = execFileSync("git", ["-C", dir, "show", `${PROJECTX_COMMIT}:vectors/${f}`]);
      expect(sha(theirs), f).toBe(sha(raw(f)));
    }
  });
});
