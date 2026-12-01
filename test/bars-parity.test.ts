import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barFields, loadConfig, publicConfig } from "../src/config.js";
import { flat, setup, writeData } from "./helpers.js";
import { Z, builtStore } from "./storefixture.js";

/**
 * get_bars' result shape against projectx-mcp (live, the reference), when PROJECTX_MCP_DIR points at a
 * projectx-mcp checkout (skipped without it, like the vectors' byte check): the same top-level keys, the
 * same `orderFlow` keys, and the same keys in each bar's `flow` and windows, for the same parameters, with
 * flow and without (a day bar). Live's result comes from its own `barsWithFlow` (src/flowtools.ts) over a
 * feed with no minutes, and its base keys from its get_bars handler (src/server.ts).
 */
const DIR = process.env.PROJECTX_MCP_DIR;
const keys = (o: object) => Object.keys(o).sort();
/** Key order counts for a bar's flow and windows (what a reader prints and diffs): never sorted. */
const ordered = (o: object) => Object.keys(o);

async function live(unit: string, bars: Array<{ t: string }>, windows: number[]) {
  const mod = await import(join(DIR as string, "src", "flowtools.ts"));
  // A known tick size (the replay's is always NQ's 0.25), so live adds no tickNote.
  const feed = { ensure: async () => {}, records: () => [], coverage: () => ({}), cachedTick: () => 0.25, warmTick: () => {} };
  const deps = { config: { flowLargePrint: 10 }, flow: feed, now: () => Date.parse(bars.at(-1)?.t ?? "2024-03-07T15:00:00Z"), warn: () => {} };
  return (await mod.barsWithFlow(deps, "CON.F.US.MNQ.H24", bars, unit, 1, windows)) as { bars: Array<Record<string, any>>; orderFlow: object };
}

function liveBaseKeys(): string[] {
  const src = readFileSync(join(DIR as string, "src", "server.ts"), "utf8");
  const m = /const base = \{(.*?)\};/.exec(src);
  if (!m) throw new Error("projectx-mcp get_bars: no `const base = {...}` found; update this test");
  return m[1].split(",").map((p) => p.split(":")[0].trim()).filter(Boolean);
}

describe.skipIf(!DIR)("get_bars shape against projectx-mcp", () => {
  it("has live's keys exactly: top level, orderFlow, each bar's flow and windows (minute bars with flow, day bars without)", async () => {
    const b = await builtStore();
    writeData(b.dataDir, { NQ: flat(Z("2024-03-05T14:00:00Z"), 60, 20000) });
    const { call } = await setup({ dir: b.dir, now: Z("2024-03-07T14:35:00Z") });
    for (const unit of ["minute", "day"]) {
      const mine = (await call("get_bars", { contractId: "BT.MNQ.H24", unit, unitNumber: 1, limit: 10, includePartialBar: true, includeOrderFlow: true, flowWindows: [2] })).data;
      const ref = await live(unit, mine.bars.map(({ flow: _f, ...bar }: any) => bar), [2]);
      expect(keys(mine), unit).toEqual([...liveBaseKeys(), ...keys(ref)].sort());
      expect(keys(mine.orderFlow), unit).toEqual(keys(ref.orderFlow));
      expect(ordered(mine.orderFlow), unit).toEqual(ordered(ref.orderFlow));
      expect(mine.bars.length).toBeGreaterThan(0);
      for (let i = 0; i < mine.bars.length; i++) {
        expect(keys(mine.bars[i]), unit).toEqual(keys(ref.bars[i]));
        expect(ordered(mine.bars[i].flow), unit).toEqual(ordered(ref.bars[i].flow));
        expect(ordered(mine.bars[i].flow.windows["2"]), unit).toEqual(ordered(ref.bars[i].flow.windows["2"]));
      }
    }
  });
});

/**
 * get_server_config's barFields against live's own function (projectx-mcp src/config.ts#barFields), when PROJECTX_MCP_DIR is
 * set: the same words, the same key order, at the default threshold and others, and live's vector file byte for byte the copy
 * here (barfields.test.ts checks the copy in every run). A checkout without barFields fails, never skips.
 */
describe.skipIf(!DIR)("barFields against projectx-mcp", () => {
  it("are live's barFields exactly (key order included), and live's vector is the copy here", async () => {
    const mod = await import(join(DIR as string, "src", "config.ts"));
    expect(typeof mod.barFields, "projectx-mcp src/config.ts exports no barFields: update this test or that checkout").toBe("function");
    for (const n of [10, 25, 1, 40]) expect(JSON.stringify(barFields(n)), `largePrint ${n}`).toBe(JSON.stringify(mod.barFields(n)));
    const env = { BACKTESTER_DATA_DIR: "/data", BACKTESTER_NOW: "2024-03-05T15:00:00Z" };
    expect(JSON.stringify(publicConfig(loadConfig(env)).barFields)).toBe(JSON.stringify(mod.barFields(10)));
    const theirs = readFileSync(join(DIR as string, "vectors", "config", "bar-fields.json"));
    expect(theirs.equals(readFileSync(join(import.meta.dirname, "vectors", "projectx-config", "bar-fields.json")))).toBe(true);
  });
});
