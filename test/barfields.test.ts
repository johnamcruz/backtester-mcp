import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { barFields, loadConfig, publicConfig } from "../src/config.js";
import { flat, setup, writeData } from "./helpers.js";
import { Z, builtStore } from "./storefixture.js";

/**
 * get_server_config's barFields: projectx-mcp's (live's) words for the bar flow fields a reader needs, reproduced word
 * for word and key for key (live is the reference). The copy in test/vectors/projectx-config/ is projectx-mcp's
 * vectors/config/bar-fields.json at PX_BAR_FIELDS_COMMIT, byte for byte (pinned by its sha256 below, so it is checked in
 * every run with no other checkout); its own folder keeps vectors.test.ts's list of the four flow vectors unchanged.
 * The rules below are the trading harness's broker interface rules for barFields (scripts/lib/broker/interface.js
 * barFieldProblems), ported, plus the harness's print limit on a meaning (250 characters; the entry limit is 23 here, as live's, above the harness's brokerFieldsShown 11:
 * config/runner.json brokerFieldChars, brokerFieldsShown); with FTH_HARNESS_DIR set, the harness's own code checks them too.
 * With PROJECTX_MCP_DIR set, bars-parity.test.ts compares barFields with live's own function.
 */
export const PX_BAR_FIELDS_COMMIT = "b59b8bbbee5f76f7a953f3021b526c30af20579a"; // projectx-mcp feat/stack-zone-and-recent-volume (seven entries appended: the stack zone, the smallest ratios, volumeVsRecent); re-pin to its merge commit on main
const VECTOR = join(import.meta.dirname, "vectors", "projectx-config", "bar-fields.json");
const VECTOR_SHA256 = "124cdbd5e3a0b9928f32a7f1e878182f58c6b45499c76bccf1f845aa63c9007c";
const VECTOR_SCHEMA = "projectx-bar-fields-vector/1";

const PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
const DIGITS = /^[0-6]$/;
// Copies of the harness's prompt settings (config/runner.json brokerFieldChars, brokerFieldsShown): they do not follow the
// harness if it tightens them. The FTH_HARNESS_DIR run below (the harness's own barFieldDocsOf) is the real check.
const MEANING_MAX = 250;
const ENTRIES_MAX = 23;
function barFieldProblems(v: unknown): string[] {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return ["barFields is not an object"];
  const out: string[] = [];
  const entries = Object.entries(v as Record<string, any>);
  if (entries.length > ENTRIES_MAX) out.push(`more than ${ENTRIES_MAX} entries`);
  for (const [path, e] of entries) {
    if (!PATH.test(path)) out.push(`${JSON.stringify(path)} is not a dotted path`);
    else if (e === null || typeof e !== "object" || Array.isArray(e)) out.push(`${path}: not an object`);
    else if (typeof e.meaning !== "string" || !e.meaning.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(e.meaning)) out.push(`${path}: meaning is not a non-empty one-line string`);
    else if (e.meaning.length > MEANING_MAX) out.push(`${path}: meaning is over ${MEANING_MAX} characters`);
    else if (e.per !== undefined && (typeof e.per !== "string" || !PATH.test(e.per))) out.push(`${path}: per is not a dotted path`);
    else if (e.digits !== undefined && (!Number.isInteger(e.digits) || !DIGITS.test(String(e.digits)))) out.push(`${path}: digits is not a whole number 0 to 6`);
    else if (e.per !== undefined && e.digits === undefined) out.push(`${path}: a field with per states its digits`);
  }
  return out;
}

const raw = () => readFileSync(VECTOR);
const load = () => JSON.parse(raw().toString("utf8"));
/** Key order counts: compare as JSON text, never with toEqual (which ignores it). */
const text = (x: unknown) => JSON.stringify(x);
const base = { BACKTESTER_DATA_DIR: "/data", BACKTESTER_NOW: "2024-03-05T15:00:00Z" };
const at = (obj: unknown, path: string): unknown => path.split(".").reduce<any>((o, k) => (o !== null && typeof o === "object" && k in o ? o[k] : undefined), obj);

describe("the bar-fields vector (copied from projectx-mcp)", () => {
  it("is live's file byte for byte, beside the level-fields words (test/levelflow.test.ts), at the default threshold and one other", () => {
    expect(readdirSync(join(import.meta.dirname, "vectors", "projectx-config")).filter((f) => f.endsWith(".json")).sort()).toEqual(["bar-fields.json", "level-fields.json"]);
    expect(createHash("sha256").update(raw()).digest("hex")).toBe(VECTOR_SHA256);
    const v = load();
    expect(v.schema).toBe(VECTOR_SCHEMA);
    expect(v.name).toBe("bar-fields");
    expect(v.cases.map((c: any) => c.config.largePrint)).toEqual([10, 25]);
  });

  it.skipIf(!process.env.PROJECTX_MCP_DIR)(`is byte-identical to projectx-mcp's vectors/config/bar-fields.json at ${PX_BAR_FIELDS_COMMIT.slice(0, 7)} (PROJECTX_MCP_DIR)`, () => {
    // git show fails (and so this test) when the checkout lacks the commit.
    const theirs = execFileSync("git", ["-C", process.env.PROJECTX_MCP_DIR as string, "show", `${PX_BAR_FIELDS_COMMIT}:vectors/config/bar-fields.json`], { stdio: ["ignore", "pipe", "pipe"] });
    expect(theirs.equals(raw())).toBe(true);
  });

  it("this server reproduces every case exactly, key order included, from BACKTESTER_FLOW_LARGE_PRINT", () => {
    const cases = load().cases;
    expect(cases.length).toBe(2);
    for (const c of cases) {
      const n = c.config.largePrint;
      expect(text(barFields(n)), `largePrint ${n}`).toBe(text(c.barFields));
      expect(text(publicConfig(loadConfig({ ...base, BACKTESTER_FLOW_LARGE_PRINT: String(n) })).barFields), `env ${n}`).toBe(text(c.barFields));
      expect(barFieldProblems(c.barFields)).toEqual([]);
    }
    // The default threshold is the vector's first case (both servers default to 10).
    expect(text(publicConfig(loadConfig(base)).barFields)).toBe(text(cases[0].barFields));
  });
});

describe("barFields", () => {
  it("carry the large-print threshold in effect and stay valid at any threshold", () => {
    expect(barFields(40)["flow.largeBuy"].meaning).toContain("buyer-initiated prints of at least 40 contracts each.");
    expect(barFields(40)["flow.largeSell"].meaning).toContain("seller-initiated prints of at least 40 contracts each.");
    expect(text(barFields(7))).not.toContain("at least 10 ");
    for (const n of [0, 1, 10, 25, 1000, 123456789]) expect(barFieldProblems(barFields(n))).toEqual([]);
  });

  it("sit after flow in publicConfig, then levelFields, as live's", () => {
    expect(Object.keys(publicConfig(loadConfig(base))).slice(-3)).toEqual(["flow", "barFields", "levelFields"]);
  });

  it("the ported rules refuse what the interface refuses", () => {
    const ok = { meaning: "a value" };
    for (const bad of [
      null,
      [],
      { "flow.x": { meaning: "" } },
      { "flow.x": { meaning: "   " } },
      { "flow.x": { meaning: "a\tb" } },
      { "flow.x": { meaning: "a\nb" } },
      { "flow.x": { meaning: "a\u2028b" } },
      { "flow.x": { meaning: "a\u2029b" } },
      { "flow.x": { meaning: "a\u200bb" } },
      { "flow.x": { meaning: "a\u202eb" } },
      { "flow.x": { meaning: "\ufeffab" } },
      { "flow.x": { meaning: "x".repeat(251) } },
      { "flow..x": ok },
      { "1flow": ok },
      { "flow.x": { ...ok, per: "flow volume", digits: 2 } },
      { "flow.x": { ...ok, per: "flow.volume" } },
      { "flow.x": { ...ok, digits: 7 } },
      { "flow.x": { ...ok, digits: 1.5 } },
      { "flow.x": null },
      Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i}`, ok])),
    ]) expect(barFieldProblems(bad), JSON.stringify(bad)).not.toEqual([]);
    expect(barFieldProblems({ "flow.x": { meaning: "x".repeat(250), per: "v", digits: 0 } })).toEqual([]);
  });
});

describe("barFields: the entries, their order, their lengths (live's pins)", () => {
  const ORDER = ["flow.delta", "flow.cvd", "flow.rthCvd", "flow.stackedBuy", "flow.stackedSell", "flow.poc", "flow.ofiTrade", "flow.ofiQuote", "flow.largeBuy", "flow.largeSell", "flow.complete",
    // After the eleven the harness prints by default (brokerFieldsShown 11): the stacked runs' volume and ratio (live dd907bb).
    "flow.stackedBuyVolume", "flow.stackedBuyVsNormal", "flow.stackedSellVolume", "flow.stackedSellVsNormal", "flow.normalMinutes",
    // Appended after those (live b59b8bb): the stack zone, the runs' smallest ratios and the volume against the recent bars.
    "flow.stackedBuyLow", "flow.stackedBuyHigh", "flow.stackedSellLow", "flow.stackedSellHigh", "flow.stackedBuyMinRatio", "flow.stackedSellMinRatio", "flow.volumeVsRecent"];
  it("are twenty-three, in live's order (flow.ofiQuote right after flow.ofiTrade, flow.complete before the five stacked-run volume fields, the seven new ones last), with live's word lengths at threshold 10", () => {
    expect(Object.keys(barFields(10))).toEqual(ORDER);
    expect(Object.keys(publicConfig(loadConfig(base)).barFields)).toEqual(ORDER);
    expect(Object.values(barFields(10)).map((e) => e.meaning.length)).toEqual([173, 237, 232, 204, 206, 182, 247, 236, 150, 151, 223, 237, 246, 236, 247, 229, 170, 171, 175, 176, 245, 246, 246]);
    for (const c of load().cases) expect(Object.keys(c.barFields)).toEqual(ORDER);
  });

  it("describe flow.ofiQuote in live's words and never flow.imbalance or bookImbalance (the L2 book is not a verified reconstruction)", () => {
    expect(barFields(10)["flow.ofiQuote"]).toEqual({
      meaning: "Net change in best bid and ask queue sizes over this bar, in contracts: positive = more buy-side pressure at the inside quote, negative = more sell-side. Quotes, not trades. Null when the bar is incomplete or a minute had no valid book.",
    });
    for (const n of [10, 25]) {
      expect(Object.keys(barFields(n)).filter((k) => /imbalance|bookImbalance/i.test(k))).toEqual([]);
    }
    expect(JSON.stringify(publicConfig(loadConfig(base)).barFields)).not.toMatch(/imbalance/i);
  });
});

describe("get_server_config barFields", () => {
  it("serves them, valid, built from the server's config", async () => {
    const cases = load().cases;
    const served = (await (await setup()).call("get_server_config")).data;
    expect(text(served.barFields)).toBe(text(cases[0].barFields));
    expect(barFieldProblems(served.barFields)).toEqual([]);
    const at25 = (await (await setup({ env: { BACKTESTER_FLOW_LARGE_PRINT: "25" } })).call("get_server_config")).data;
    expect(text(at25.barFields)).toBe(text(cases[1].barFields));
    // The threshold the words state is the one the bars' flow uses.
    expect(at25.flow.largePrint).toBe(25);
  });

  it("every field and every per path is on a complete MNQ flow bar this server serves", async () => {
    const b = await builtStore();
    writeData(b.dataDir, { NQ: flat(Z("2024-03-05T14:00:00Z"), 60, 20000) });
    // Threshold 1, so the fixture's size-1 prints are large prints and the shares are not trivially 0.
    const { call } = await setup({ dir: b.dir, now: Z("2024-03-07T14:35:00Z"), env: { BACKTESTER_DATA_DIR: b.dataDir, BACKTESTER_FLOW_LARGE_PRINT: "1" } });
    const fields = (await call("get_server_config")).data.barFields as Record<string, { per?: string; meaning: string }>;
    const served = (await call("get_bars", { contractId: "BT.MNQ.H24", unit: "minute", unitNumber: 1, limit: 10, includeOrderFlow: true })).data;
    const bars = served.bars;
    // The threshold the words state is the one the bars' flow used.
    expect(served.orderFlow.largePrint).toBe(1);
    expect(fields["flow.largeBuy"].meaning).toContain("at least 1 contracts each");
    // 2024-03-07 14:30Z: two buys and one sell of 1 contract (storefixture.ts).
    expect(bars[0].flow).toMatchObject({ complete: true, volume: 3, largeBuy: 2, largeSell: 1 });
    const complete = bars.filter((x: any) => x.flow?.complete === true && x.flow.volume > 0);
    expect(complete.length).toBeGreaterThan(0);
    for (const bar of complete) {
      for (const [path, e] of Object.entries(fields)) {
        expect(typeof at(bar, path), path).not.toBe("undefined");
        if (e.per) expect(typeof at(bar, e.per), e.per).toBe("number");
      }
      // A large-print share is a share: at most the bar's flow volume.
      expect(bar.flow.largeBuy + bar.flow.largeSell).toBeLessThanOrEqual(bar.flow.volume);
    }
  });

  const harness = process.env.FTH_HARNESS_DIR ?? "";
  const iface = join(harness, "scripts", "lib", "broker", "interface.js");
  it.skipIf(!harness)("pass the harness's own barFieldProblems and barFieldDocsOf (FTH_HARNESS_DIR)", async () => {
    expect(existsSync(iface), `${iface}: not a harness checkout`).toBe(true);
    const req = createRequire(import.meta.url);
    const { barFieldProblems: theirs } = req(iface);
    const { barFieldDocsOf } = req(join(harness, "scripts", "lib", "trading", "broker-fields.js"));
    for (const n of ["10", "25", "1"]) {
      const served = (await (await setup({ env: { BACKTESTER_FLOW_LARGE_PRINT: n } })).call("get_server_config")).data;
      expect(theirs(served.barFields), n).toEqual([]);
      const { docs, dropped } = barFieldDocsOf(served);
      // Live now has 23 entries; the harness prints at most brokerFieldsShown (11, config/runner.json): the rest are dropped by
      // that print limit alone (an open question for the harness), never for being invalid.
      expect(dropped.every((d: string) => /over the \d+ fields printed/.test(d)), `${n}: ${JSON.stringify(dropped)}`).toBe(true);
      expect(Object.keys(docs)).toEqual(Object.keys(served.barFields).slice(0, Object.keys(served.barFields).length - dropped.length));
    }
  });
});
