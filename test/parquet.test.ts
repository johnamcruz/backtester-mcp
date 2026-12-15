import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { parquetWriteFile } from "hyparquet-writer";
import { describe, expect, it } from "vitest";
import { ParquetFile, compressors } from "../src/parquet.js";
import { encodePageCache } from "../src/pageindex.js";
import { L1_COLUMNS, L2_COLUMNS, readDay, rowAt } from "../src/store.js";
import { tmp } from "./helpers.js";
import { writeL1 } from "./orderbook.js";

const T = Date.parse("2024-03-05T15:00:00Z");

describe("parquet", () => {
  it("reads one zstd row group at a time, timestamps as exact µs", async () => {
    const file = join(tmp(), "l1.parquet");
    writeL1(file, [
      [[T + 0.001, 2, 18000.25, 3], [T + 1000.5, 0, 18000, 7]],
      [[T + 864e5, 1, 18010.5, 2]],
    ]);
    const f = await ParquetFile.open(file);
    expect(f.rowGroups).toEqual([
      { index: 0, rowStart: 0, rows: 2 },
      { index: 1, rowStart: 2, rows: 1 },
    ]);
    expect(f.columnNames).toEqual(["ts", "type", "price", "vol"]);
    const g0 = await f.read(0, ["ts", "type", "price", "vol"]);
    expect([...g0.ts]).toEqual([T * 1000 + 1, T * 1000 + 1000500]);
    expect([...g0.type]).toEqual([2, 0]);
    expect([...g0.price]).toEqual([18000.25, 18000]);
    expect([...g0.vol]).toEqual([3, 7]);
    const g1 = await f.read(1, ["price"]);
    expect([...g1.price]).toEqual([18010.5]);
    // A row range inside a group.
    expect([...(await f.read(0, ["vol"], 1)).vol]).toEqual([7]);
    expect([...(await f.read(0, ["vol"], 0, 1)).vol]).toEqual([3]);
    expect([...(await f.read(0, ["vol"], 2, 2)).vol]).toEqual([]);
    await expect(f.read(2, ["ts"])).rejects.toThrow(/no row group 2/);
    await expect(f.read(0, ["nope"])).rejects.toThrow(/no column nope/);
  });

  it("gives a row group's ts range from the statistics (µs floored to ms), or null without them", async () => {
    const file = join(tmp(), "st.parquet");
    writeL1(file, [[[T + 0.9, 2, 1, 1], [T + 5000.4, 2, 1, 1]]]);
    const f = await ParquetFile.open(file);
    expect(f.tsRange(0)).toEqual({ min: T, max: T + 5000 });
    expect(f.tsRange(1)).toBeNull();
    // Statistics given as µs (a bigint) are floored too; none at all: null.
    const stats = f.metadata.row_groups[0].columns[0].meta_data!.statistics!;
    stats.min_value = BigInt(T * 1000 + 999);
    stats.max_value = BigInt(T * 1000 + 5000999);
    expect(f.tsRange(0)).toEqual({ min: T, max: T + 5000 });
    stats.min_value = undefined;
    stats.min = undefined;
    expect(f.tsRange(0)).toBeNull();
  });

  it("reads snappy files too, and explains a Node without zstd", async () => {
    const file = join(tmp(), "s.parquet");
    writeL1(file, [[[T, 2, 1, 1]]], "SNAPPY");
    expect([...(await (await ParquetFile.open(file)).read(0, ["price"])).price]).toEqual([1]);
    expect(() => compressors(null).ZSTD(new Uint8Array(1))).toThrow(/Node 22.15 or later/);
  });

  // ── a row range inside a group: only the pages holding it are read (the local data has no offset index) ──

  const ROWS = 6_000;
  /** Two row groups, small pages (many per chunk), no offset index (as the Arrow-written local data). */
  function multiPage(file: string): { ts: bigint[]; side: number[]; price: number[] } {
    const ts = Array.from({ length: ROWS }, (_, i) => BigInt(T) * 1000n + BigInt(i * 1_333));
    const side = Array.from({ length: ROWS }, (_, i) => (i * 5) % 2);
    const price = Array.from({ length: ROWS }, (_, i) => 18000 + ((i * 41) % 300) * 0.25);
    parquetWriteFile({
      filename: file,
      codec: "ZSTD",
      compressors: { ZSTD: (b: Uint8Array) => new Uint8Array(zstdCompressSync(b)) },
      rowGroupSize: [1_000, ROWS - 1_000],
      pageSize: 2_048,
      schema: [
        { name: "schema", num_children: 3 },
        { name: "ts", type: "INT64", repetition_type: "REQUIRED", logical_type: { type: "TIMESTAMP", isAdjustedToUTC: false, unit: "MICROS" } },
        { name: "side", type: "INT32", repetition_type: "REQUIRED" },
        { name: "price", type: "DOUBLE", repetition_type: "REQUIRED" },
      ],
      columnData: [
        { name: "ts", data: BigInt64Array.from(ts), offsetIndex: false },
        { name: "side", data: Int32Array.from(side), offsetIndex: false },
        { name: "price", data: Float64Array.from(price), offsetIndex: false },
      ],
    });
    return { ts, side, price };
  }
  const COLS = ["ts", "side", "price"];

  it("a range inside a group equals the same rows of the whole group, at every page boundary and one row either side, reading only its pages", async () => {
    const file = join(tmp(), "pages.parquet");
    const src = multiPage(file);
    const f = await ParquetFile.open(file);
    expect(f.metadata.row_groups[1].columns.every((c) => c.offset_index_offset === undefined)).toBe(true);
    const whole = await f.read(1, COLS);
    expect([...whole.ts]).toEqual(src.ts.slice(1_000).map(Number));
    expect([...whole.price]).toEqual(src.price.slice(1_000));
    const pages = await f.pageLocations(1, COLS);
    expect(pages).not.toBeNull();
    const starts = [...new Set(Object.values(pages!).flatMap((p) => p.map((x) => Number(x.first_row_index))))].sort((a, b) => a - b);
    expect(starts.length).toBeGreaterThan(5);
    const n = ROWS - 1_000;
    const edges = [...new Set(starts.flatMap((s) => [s - 1, s, s + 1]).concat([0, 1, n - 1, n]).filter((x) => x >= 0 && x <= n))];
    const cases: Array<[number, number]> = [];
    for (const a of edges) for (const b of edges) if (a <= b && (cases.length < 400 || b - a < 3)) cases.push([a, b]);
    for (const [a, b] of cases) {
      const part = await f.read(1, COLS, a, b);
      for (const c of COLS) expect([...part[c]], `${c} [${a}, ${b})`).toEqual([...whole[c].subarray(a, b)]);
    }
    // Bytes: a range of a few rows reads its pages and the headers, far under the whole chunks.
    const full = f.metadata.row_groups[1].columns.reduce((s, c) => s + Number(c.meta_data!.total_compressed_size), 0);
    const before = f.bytesRead;
    await f.read(1, COLS, 2_500, 2_510);
    expect(f.bytesRead - before).toBeLessThan(full / 3);
    // The whole group is read as before (one fetch of the chunks, no page walk).
    const g = await ParquetFile.open(file);
    await g.read(1, COLS);
    expect(g.bytesRead).toBeGreaterThanOrEqual(full);
    expect(g.pagesWalked).toBe(0);
  });

  it("falls back to reading the whole chunks when the page walk does not add up (never a different value)", async () => {
    const file = join(tmp(), "pages.parquet");
    multiPage(file);
    const ok = await ParquetFile.open(file);
    const want = await ok.read(1, COLS, 1_234, 3_456);
    const bad = await ParquetFile.open(file);
    // The metadata's row count no longer matches the pages: the walk is refused for every column.
    bad.metadata.row_groups[1].num_rows = BigInt(Number(bad.metadata.row_groups[1].num_rows) + 1);
    expect(await bad.pageLocations(1, COLS)).toBeNull();
    const got = await bad.read(1, COLS, 1_234, 3_456);
    for (const c of COLS) expect([...got[c]]).toEqual([...want[c]]);
    const full = bad.metadata.row_groups[1].columns.reduce((s, c) => s + Number(c.meta_data!.total_compressed_size), 0);
    expect(bad.bytesRead).toBeGreaterThanOrEqual(full);
  });
});

describe("the page-location cache on disk", () => {
  const ROWS = 6_000;
  const COLS = ["ts", "side", "price"];
  function file(path: string, rows = ROWS): void {
    parquetWriteFile({
      filename: path,
      codec: "ZSTD",
      compressors: { ZSTD: (b: Uint8Array) => new Uint8Array(zstdCompressSync(b)) },
      rowGroupSize: [1_000, rows - 1_000],
      pageSize: 2_048,
      schema: [
        { name: "schema", num_children: 3 },
        { name: "ts", type: "INT64", repetition_type: "REQUIRED", logical_type: { type: "TIMESTAMP", isAdjustedToUTC: false, unit: "MICROS" } },
        { name: "side", type: "INT32", repetition_type: "REQUIRED" },
        { name: "price", type: "DOUBLE", repetition_type: "REQUIRED" },
      ],
      columnData: [
        { name: "ts", data: BigInt64Array.from({ length: rows }, (_, i) => BigInt(T) * 1000n + BigInt(i * 977)), offsetIndex: false },
        { name: "side", data: Int32Array.from({ length: rows }, (_, i) => (i * 3) % 2), offsetIndex: false },
        { name: "price", data: Float64Array.from({ length: rows }, (_, i) => 18000 + ((i * 29) % 500) * 0.25 + rows), offsetIndex: false },
      ],
    });
  }
  const truth = async (path: string, a: number, b: number) => {
    const w = await (await ParquetFile.open(path)).read(1, COLS);
    return Object.fromEntries(COLS.map((c) => [c, [...w[c].subarray(a, b)]]));
  };
  const same = (got: Record<string, Float64Array>, want: Record<string, number[]>) => {
    for (const c of COLS) expect([...got[c]], c).toEqual(want[c]);
  };

  it("a later process takes the pages from the cache (no walk); same values; another file in the same folder has its own", async () => {
    const dir = tmp();
    const cache = join(dir, "cache");
    const path = join(dir, "a.parquet");
    file(path);
    const want = await truth(path, 1_500, 2_200);
    const a = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await a.read(1, COLS, 1_500, 2_200), want);
    expect([a.pagesWalked, a.pagesCached]).toEqual([3, 0]);
    expect(readdirSync(cache).filter((f) => f.endsWith(".json")).length).toBe(1);
    const b = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await b.read(1, COLS, 1_500, 2_200), want);
    expect([b.pagesWalked, b.pagesCached]).toEqual([0, 3]);
    expect(b.bytesRead).toBeLessThan(a.bytesRead);
    const c = await ParquetFile.open(path, { pageCacheDir: cache });
    await c.read(1, ["ts"], 10, 20);
    expect([c.pagesWalked, c.pagesCached]).toEqual([0, 1]);
    // Columns asked later are added to the file, the ones it held kept.
    const other = join(dir, "other");
    await (await ParquetFile.open(path, { pageCacheDir: other })).read(1, ["ts", "price"], 10, 20);
    const e = await ParquetFile.open(path, { pageCacheDir: other });
    await e.read(1, ["side"], 10, 20);
    expect([e.pagesWalked, e.pagesCached]).toEqual([1, 0]);
    const e2 = await ParquetFile.open(path, { pageCacheDir: other });
    same(await e2.read(1, COLS, 1_500, 2_200), want);
    expect([e2.pagesWalked, e2.pagesCached]).toEqual([0, 3]);
    // A file of the same name in another folder, sharing the cache folder: its own cache file and values.
    mkdirSync(join(dir, "b"));
    const twin = join(dir, "b", "a.parquet");
    file(twin, ROWS + 300);
    const t1 = await ParquetFile.open(twin, { pageCacheDir: cache });
    same(await t1.read(1, COLS, 1_500, 2_200), await truth(twin, 1_500, 2_200));
    expect(t1.pagesWalked).toBe(3);
    const t2 = await ParquetFile.open(twin, { pageCacheDir: cache });
    await t2.read(1, COLS, 1_500, 2_200);
    const p2 = await ParquetFile.open(path, { pageCacheDir: cache });
    await p2.read(1, COLS, 1_500, 2_200);
    expect([t2.pagesCached, p2.pagesCached]).toEqual([3, 3]);
    // Without a folder nothing is kept.
    const d = await ParquetFile.open(path);
    await d.read(1, COLS, 1_500, 2_200);
    expect(d.pagesWalked).toBe(3);
  });

  it("the source file changed (size, or only its mtime): walked again, its own values", async () => {
    const dir = tmp();
    const cache = join(dir, "cache");
    const path = join(dir, "a.parquet");
    file(path);
    await (await ParquetFile.open(path, { pageCacheDir: cache })).read(1, COLS, 100, 900);
    // Rewritten with other data (another size).
    file(path, ROWS + 700);
    const want = await truth(path, 100, 900);
    const a = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await a.read(1, COLS, 100, 900), want);
    expect([a.pagesWalked, a.pagesCached]).toEqual([3, 0]);
    // Only the mtime moved: walked again too.
    const st = statSync(path);
    utimesSync(path, st.atime, new Date(st.mtimeMs + 5_000));
    const b = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await b.read(1, COLS, 100, 900), want);
    expect([b.pagesWalked, b.pagesCached]).toEqual([3, 0]);
  });

  it("a truncated, altered or unwritable cache gives the same values (walked again); pages that don't decode fall back to the whole chunks", async () => {
    const dir = tmp();
    const cache = join(dir, "cache");
    const path = join(dir, "a.parquet");
    file(path);
    const want = await truth(path, 2_000, 4_321);
    await (await ParquetFile.open(path, { pageCacheDir: cache })).read(1, COLS, 2_000, 4_321);
    const [name] = readdirSync(cache).filter((f) => f.endsWith(".json"));
    const cf = join(cache, name);
    const good = readFileSync(cf, "utf8");
    for (const bad of [good.slice(0, good.length / 2), good.replace(/"pages":\[\[(\d)/, (m, d) => m.slice(0, -1) + ((Number(d) + 1) % 10)), "{}", "not json"]) {
      writeFileSync(cf, bad);
      const f = await ParquetFile.open(path, { pageCacheDir: cache });
      same(await f.read(1, COLS, 2_000, 4_321), want);
      expect(f.pagesCached).toBe(0);
    }
    // A cache file that passes its checks but whose pages are cut in the wrong places (a lie): the read fails to decode
    // them and falls back to the whole chunks.
    const f0 = await ParquetFile.open(path);
    const rows = Number(f0.metadata.row_groups[1].num_rows);
    const lies: Record<string, { start: number; end: number; pages: Array<{ offset: bigint; compressed_page_size: number; first_row_index: bigint }> }> = {};
    for (const c of f0.metadata.row_groups[1].columns) {
      const m = c.meta_data!;
      const start = Number(m.dictionary_page_offset || m.data_page_offset);
      const end = start + Number(m.total_compressed_size);
      const mid = start + Math.floor((end - start) / 2) + 3;
      lies[m.path_in_schema[0]] = { start, end, pages: [{ offset: BigInt(start), compressed_page_size: mid - start, first_row_index: 0n }, { offset: BigInt(mid), compressed_page_size: end - mid, first_row_index: BigInt(Math.floor(rows / 2)) }] };
    }
    writeFileSync(cf, encodePageCache(f0.cacheKey(1), lies));
    // Rows inside the second (lying) page only: decoding starts mid-page and fails.
    const want2 = await truth(path, Math.floor(rows / 2) + 100, 4_321);
    const l = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await l.read(1, COLS, Math.floor(rows / 2) + 100, 4_321), want2);
    expect(l.pagesCached).toBe(3);
    // The lie is dropped: the same instance and a later process walk the pages again (and the cache is rewritten).
    expect(existsSync(cf)).toBe(false);
    same(await l.read(1, COLS, Math.floor(rows / 2) + 100, 4_321), want2);
    expect(l.pagesWalked).toBe(3);
    const l2 = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await l2.read(1, COLS, Math.floor(rows / 2) + 100, 4_321), want2);
    expect([l2.pagesWalked, l2.pagesCached]).toEqual([0, 3]);
    // Pages that decode but don't cover the rows asked (the last page's first row told 5 too early: true offsets, so it
    // decodes, but the range's last 5 rows get nothing): counted short, read whole, same values.
    const real = (await (await ParquetFile.open(path)).pageLocations(1, COLS))!;
    const short: typeof lies = {};
    for (const c of f0.metadata.row_groups[1].columns) {
      const m = c.meta_data!;
      const start = Number(m.dictionary_page_offset || m.data_page_offset);
      const pg = real[m.path_in_schema[0]];
      expect(Number(pg[pg.length - 1].first_row_index) - Number(pg[pg.length - 2].first_row_index)).toBeGreaterThan(5);
      short[m.path_in_schema[0]] = { start, end: start + Number(m.total_compressed_size), pages: pg.map((x, i) => (i === pg.length - 1 ? { ...x, first_row_index: x.first_row_index - 5n } : x)) };
    }
    const lastStart = Math.max(...Object.values(real).map((pg) => Number(pg[pg.length - 1].first_row_index)));
    writeFileSync(cf, encodePageCache(f0.cacheKey(1), short));
    const want3 = await truth(path, Math.max(lastStart, rows - 20), rows);
    const sh = await ParquetFile.open(path, { pageCacheDir: cache });
    same(await sh.read(1, COLS, Math.max(lastStart, rows - 20), rows), want3);
    expect(sh.pagesCached).toBe(3);
    expect(existsSync(cf)).toBe(false);
    // A cache folder that can't be made (a file in its place): no cache, same values.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "x");
    const u = await ParquetFile.open(path, { pageCacheDir: blocked });
    same(await u.read(1, COLS, 2_000, 4_321), want);
  });
});

// ── the local order-book data (Arrow-written, DATA_PAGE v1, no offset index); skipped without it ──

const DATA = "/Volumes/CRUZ SSD/Futures-Foundation-Model/data";
const BOOK = "/Volumes/CRUZ SSD/nq_orderbook/nq_l2_parquet";
const REAL = existsSync(join(DATA, "derived", "NQ", "manifest.json")) && existsSync(BOOK);

describe.skipIf(!REAL)("a real stored day's row groups (2024-03-05; skipped without the local data)", () => {
  it("every column's pages are found from its v1 headers; a 15-minute range equals the whole group's rows and reads a small part of it", async () => {
    const day = readDay(DATA, "NQ", "2024-03-05")!;
    const from = Date.parse("2024-03-05T15:05:00Z");
    for (const [ref, cols] of [[day.l1!, L1_COLUMNS], [day.l2!, L2_COLUMNS]] as const) {
      const a = rowAt(ref.index, from, ref.rows);
      const b = rowAt(ref.index, from + 15 * 60_000, ref.rows);
      const f = await ParquetFile.open(join(BOOK, ref.file));
      const pages = await f.pageLocations(ref.rowGroup, cols);
      expect(Object.keys(pages ?? {}).sort()).toEqual([...cols].sort());
      const before = f.bytesRead;
      const part = await f.read(ref.rowGroup, cols, a, b);
      const used = f.bytesRead - before;
      const whole = await (await ParquetFile.open(join(BOOK, ref.file))).read(ref.rowGroup, cols);
      for (const c of cols) expect(Buffer.from(part[c].buffer).equals(Buffer.from(whole[c].subarray(a, b).slice().buffer)), `${ref.file} ${c}`).toBe(true);
      const full = f.metadata.row_groups[ref.rowGroup].columns.filter((c) => cols.includes(c.meta_data!.path_in_schema[0])).reduce((s, c) => s + Number(c.meta_data!.total_compressed_size), 0);
      expect(used).toBeLessThan(full * 0.2);
    }
  }, 300_000);
});
