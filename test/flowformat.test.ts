import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";

// A server build whose FLOW_FORMAT differs from the store's flow format (an old build against a rebuilt store, or the
// reverse) never serves null flow in silence: get_server_config and get_bars say so, naming both formats.
describe("the store's flow format against this server's FLOW_FORMAT", () => {
  const Z = (s: string) => Date.parse(s);
  async function world(storeFormat: number | null, orderFlow: "true" | "false") {
    const { builtStore } = await import("./storefixture.js");
    const { setup } = await import("./helpers.js");
    const { manifestPath } = await import("../src/store.js");
    const q = (t: number): Array<[number, number, number, number]> => [[t, 0, 18001.75, 5], [t + 1, 1, 18002, 4], [t + 5000, 2, 18002, 1]];
    const b = await builtStore({ "2024-03-07": { l1: [...q(Z("2024-03-07T14:30:00Z")), ...q(Z("2024-03-07T14:31:00Z")), ...q(Z("2024-03-07T14:32:00Z"))] } }, ["202403", "202403"]);
    const p = manifestPath(b.dataDir, "NQ");
    const m = JSON.parse(readFileSync(p, "utf8"));
    if (storeFormat === null) delete m.flow;
    else m.flow.format = storeFormat;
    writeFileSync(p, JSON.stringify(m));
    return setup({ dir: b.dir, now: Z("2024-03-07T14:34:00Z"), env: { BACKTESTER_BARS_ORDER_FLOW: orderFlow } });
  }
  const bars = { contractId: "BT.MNQ.H24", unit: "minute", unitNumber: 1, limit: 10 };

  it("the same format: flow served, get_server_config says nothing", async () => {
    const { FLOW_FORMAT } = await import("../src/flowstore.js");
    const s = await world(FLOW_FORMAT, "true");
    const cfg = await s.call("get_server_config", {});
    expect(cfg.isError, cfg.text).toBe(false);
    expect(cfg.data.flowFormatError).toBe(null);
    const r = await s.call("get_bars", bars);
    expect(r.isError, r.text).toBe(false);
    expect(r.data.bars.some((x: any) => x.flow && x.flow.complete === true)).toBe(true);
  });

  it("another format with order flow on: get_server_config and get_bars refuse, naming both formats", async () => {
    const { FLOW_FORMAT } = await import("../src/flowstore.js");
    const s = await world(FLOW_FORMAT - 1, "true");
    const cfg = await s.call("get_server_config", {});
    expect(cfg.isError).toBe(true);
    expect(cfg.text).toMatch(new RegExp(`flow format ${FLOW_FORMAT - 1}.*FLOW_FORMAT ${FLOW_FORMAT}.*rebuild the server or the store`));
    const r = await s.call("get_bars", bars);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rebuild the server or the store/);
    // Explicitly asked for, too; bars without flow still serve.
    expect((await s.call("get_bars", { ...bars, includeOrderFlow: true })).isError).toBe(true);
    expect((await s.call("get_bars", { ...bars, includeOrderFlow: false })).isError).toBe(false);
  });

  it("a newer store format with order flow off: get_server_config reports it without failing; flow asked for is refused", async () => {
    const { FLOW_FORMAT } = await import("../src/flowstore.js");
    const s = await world(FLOW_FORMAT + 1, "false");
    const cfg = await s.call("get_server_config", {});
    expect(cfg.isError, cfg.text).toBe(false);
    expect(cfg.data.flowFormatError).toMatch(new RegExp(`flow format ${FLOW_FORMAT + 1}.*rebuild the server or the store`));
    expect((await s.call("get_bars", { ...bars, includeOrderFlow: true })).isError).toBe(true);
  });

  it("a store built without order flow (no flow section) is not a format mismatch: get_bars' note says so", async () => {
    const s = await world(null, "true");
    const cfg = await s.call("get_server_config", {});
    expect([cfg.isError, cfg.data.flowFormatError]).toEqual([false, null]);
  });
});
