import { readFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { asyncBufferFromFile, parquetMetadataAsync, readOffsetIndex } from "hyparquet";
import { parquetWriteFile } from "hyparquet-writer";
import { describe, expect, it } from "vitest";
import { PAGE_CACHE_FORMAT, PAGE_HEADER_READ, cachedPages, decodePageCache, encodePageCache, pageHeader, walkPages, type PageWalkChunk } from "../src/pageindex.js";
import { tmp } from "./helpers.js";

// ── thrift compact bytes, by hand (the Arrow writer's DATA_PAGE v1 headers; hyparquet-writer writes only v2) ──
const varint = (n: number) => {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
};
const zz = (n: number) => varint(n >= 0 ? n * 2 : -n * 2 - 1);
/** field header: delta 1..15 from the previous field id, compact type. */
const fh = (delta: number, type: number) => [(delta << 4) | type];
const I32 = 5;
const STRUCT = 12;
const BINARY = 8;
/** A DATA_PAGE v1 header with statistics (binary min/max, as Arrow writes them). */
function v1Header(numValues: number, csize: number, usize = csize * 3): Uint8Array {
  const stats = [...fh(5, BINARY), ...varint(8), 1, 2, 3, 4, 5, 6, 7, 8, ...fh(1, BINARY), ...varint(8), 8, 7, 6, 5, 4, 3, 2, 1, 0];
  const dph = [...fh(1, I32), ...zz(numValues), ...fh(1, I32), ...zz(0), ...fh(1, I32), ...zz(3), ...fh(1, I32), ...zz(3), ...fh(1, STRUCT), ...stats, 0];
  return Uint8Array.from([...fh(1, I32), ...zz(0), ...fh(1, I32), ...zz(usize), ...fh(1, I32), ...zz(csize), ...fh(2, STRUCT), ...dph, 0]);
}
function dictHeader(numValues: number, csize: number): Uint8Array {
  const d = [...fh(1, I32), ...zz(numValues), ...fh(1, I32), ...zz(0), 0];
  return Uint8Array.from([...fh(1, I32), ...zz(2), ...fh(1, I32), ...zz(csize), ...fh(1, I32), ...zz(csize), ...fh(4, STRUCT), ...d, 0]);
}

describe("pageHeader: a parquet page header's type, sizes and rows (thrift compact)", () => {
  it("reads a v1 data page header with statistics, a dictionary page header; too few bytes is null", () => {
    const h = v1Header(130_000, 421_337);
    expect(pageHeader(h)).toEqual({ type: "DATA_PAGE", headerBytes: h.length, compressedSize: 421_337, rows: 130_000 });
    const d = dictHeader(3, 17);
    expect(pageHeader(d)).toEqual({ type: "DICTIONARY_PAGE", headerBytes: d.length, compressedSize: 17, rows: 0 });
    // Followed by page bytes: only the header is consumed.
    expect(pageHeader(Uint8Array.from([...h, 9, 9, 9]))?.headerBytes).toBe(h.length);
    for (let n = 0; n < h.length; n++) expect(pageHeader(h.subarray(0, n))).toBeNull();
    // Garbage is not a header.
    expect(pageHeader(Uint8Array.from([0xff, 0xff, 0xff, 0xff]))).toBeNull();
  });
});

// ── a file without an offset index, as the local order-book data (Arrow writes none) ──

const ROWS = 5_000;
function write(file: string, offsetIndex: boolean, pageSize = 4_096): void {
  const ts = BigInt64Array.from({ length: ROWS }, (_, i) => 1_709_650_800_000_000n + BigInt(i * 1_777));
  parquetWriteFile({
    filename: file,
    codec: "ZSTD",
    compressors: { ZSTD: (b: Uint8Array) => new Uint8Array(zstdCompressSync(b)) },
    rowGroupSize: [1_200, ROWS - 1_200],
    pageSize,
    schema: [
      { name: "schema", num_children: 3 },
      { name: "ts", type: "INT64", repetition_type: "REQUIRED", logical_type: { type: "TIMESTAMP", isAdjustedToUTC: false, unit: "MICROS" } },
      { name: "side", type: "INT32", repetition_type: "REQUIRED" },
      { name: "price", type: "DOUBLE", repetition_type: "REQUIRED" },
    ],
    columnData: [
      { name: "ts", data: ts, offsetIndex },
      // Few values: dictionary encoded (a dictionary page before the data pages).
      { name: "side", data: Int32Array.from({ length: ROWS }, (_, i) => (i * 7) % 2), offsetIndex },
      { name: "price", data: Float64Array.from({ length: ROWS }, (_, i) => 18000 + ((i * 37) % 400) * 0.25), offsetIndex },
    ],
  });
}

async function chunksOf(file: string, group: number): Promise<Array<PageWalkChunk & { offsetIndex: bigint | undefined; offsetLength: number | undefined }>> {
  const md = await parquetMetadataAsync(await asyncBufferFromFile(file));
  const g = md.row_groups[group];
  return g.columns.map((c) => {
    const m = c.meta_data!;
    const start = Number(m.dictionary_page_offset || m.data_page_offset);
    return { start, end: start + Number(m.total_compressed_size), rows: Number(g.num_rows), offsetIndex: c.offset_index_offset, offsetLength: c.offset_index_length };
  });
}

const reader = (file: string) => {
  const buf = readFileSync(file);
  let calls = 0;
  let bytes = 0;
  const read = async (at: number, n: number) => {
    calls++;
    const out = buf.subarray(at, Math.min(at + n, buf.length));
    bytes += out.length;
    return new Uint8Array(out);
  };
  return { read, stats: () => ({ calls, bytes }) };
};

describe("walkPages: the page locations of a column chunk without an offset index, from its page headers", () => {
  it("equals the offset index the writer itself writes for the same data (an independent oracle), every column and row group", async () => {
    const dir = tmp("btm-pages-");
    const bare = join(dir, "bare.parquet");
    const indexed = join(dir, "indexed.parquet");
    write(bare, false);
    write(indexed, true);
    const buf = readFileSync(indexed);
    for (const group of [0, 1]) {
      const a = await chunksOf(bare, group);
      const b = await chunksOf(indexed, group);
      expect(a.every((c) => c.offsetIndex === undefined)).toBe(true);
      for (let k = 0; k < a.length; k++) {
        const r = reader(bare);
        const pages = await walkPages(r.read, a[k]);
        const ix = readOffsetIndex({ view: new DataView(buf.buffer, buf.byteOffset + Number(b[k].offsetIndex), b[k].offsetLength!), offset: 0 }).page_locations;
        expect(pages).not.toBeNull();
        expect(pages!.length).toBeGreaterThan(1);
        expect(pages).toEqual(ix);
        // Headers only: one small read per page (plus the dictionary's), never the page bytes.
        expect(r.stats().calls).toBeLessThanOrEqual(pages!.length + 1);
        expect(r.stats().bytes).toBeLessThanOrEqual((pages!.length + 1) * PAGE_HEADER_READ);
      }
    }
  });

  it("refuses (null) a walk that does not end at the chunk's end or does not add up to the group's rows", async () => {
    const file = join(tmp("btm-pages-"), "bare.parquet");
    write(file, false);
    const [c] = await chunksOf(file, 1);
    const r = reader(file);
    expect(await walkPages(r.read, c)).not.toBeNull();
    expect(await walkPages(r.read, { ...c, end: c.end + 1 })).toBeNull();
    expect(await walkPages(r.read, { ...c, end: c.end - 1 })).toBeNull();
    expect(await walkPages(r.read, { ...c, rows: c.rows + 1 })).toBeNull();
    expect(await walkPages(r.read, { ...c, start: c.start + 1 })).toBeNull();
    // A read failing (or returning nothing) is a refusal, never an exception.
    expect(await walkPages(async () => new Uint8Array(0), c)).toBeNull();
    expect(await walkPages(async () => Promise.reject(new Error("EIO")), c)).toBeNull();
  });

  it("a header longer than the first read is read again, larger", async () => {
    // A v1 page whose header (with long statistics) is over PAGE_HEADER_READ bytes.
    const big = (() => {
      const longStat = new Array(PAGE_HEADER_READ + 50).fill(7);
      const stats = [...fh(5, BINARY), ...varint(longStat.length), ...longStat, 0];
      const dph = [...fh(1, I32), ...zz(10), ...fh(1, I32), ...zz(0), ...fh(1, I32), ...zz(3), ...fh(1, I32), ...zz(3), ...fh(1, STRUCT), ...stats, 0];
      return Uint8Array.from([...fh(1, I32), ...zz(0), ...fh(1, I32), ...zz(40), ...fh(1, I32), ...zz(4), ...fh(2, STRUCT), ...dph, 0]);
    })();
    const small = v1Header(5, 6);
    const bytes = Uint8Array.from([...big, 1, 2, 3, 4, ...small, 1, 2, 3, 4, 5, 6]);
    const read = async (at: number, n: number) => bytes.slice(at, at + n);
    expect(await walkPages(read, { start: 0, end: bytes.length, rows: 15 })).toEqual([
      { offset: 0n, compressed_page_size: big.length + 4, first_row_index: 0n },
      { offset: BigInt(big.length + 4), compressed_page_size: small.length + 6, first_row_index: 10n },
    ]);
  });

  it("a dictionary page after a data page, or an index page, is refused", async () => {
    const a = v1Header(5, 2);
    const d = dictHeader(2, 1);
    const bytes = Uint8Array.from([...a, 0, 0, ...d, 0]);
    const read = async (at: number, n: number) => bytes.slice(at, at + n);
    expect(await walkPages(read, { start: 0, end: bytes.length, rows: 5 })).toBeNull();
    const idx = Uint8Array.from([...fh(1, I32), ...zz(1), ...fh(1, I32), ...zz(1), ...fh(1, I32), ...zz(1), 0, 0]);
    expect(await walkPages(async (at, n) => idx.slice(at, at + n), { start: 0, end: idx.length, rows: 0 })).toBeNull();
  });
});

describe("the page-location cache: valid only for its key, whole, and fitting the chunk", () => {
  const key = { size: 1_000, mtimeMs: 1_700_000_000_123.5, group: 3, rows: 30, meta: "ab12" };
  const pages = [
    { offset: 104n, compressed_page_size: 50, first_row_index: 0n },
    { offset: 154n, compressed_page_size: 46, first_row_index: 12n },
  ];
  const chunk = { start: 100, end: 200, rows: 30 };
  it("round-trips; another key, a changed byte or another format is null", () => {
    const text = encodePageCache(key, { ts: { ...chunk, pages } });
    const got = decodePageCache(text, key);
    expect(cachedPages(got!.ts, chunk)).toEqual(pages);
    for (const k of ["size", "mtimeMs", "group", "rows"] as const) expect(decodePageCache(text, { ...key, [k]: key[k] + 1 })).toBeNull();
    expect(decodePageCache(text, { ...key, meta: "ab13" })).toBeNull();
    // Any change to the body breaks the checksum (a digit of a page offset here).
    expect(decodePageCache(text.replace("154", "155"), key)).toBeNull();
    expect(decodePageCache(text.slice(0, -5), key)).toBeNull();
    expect(decodePageCache("", key)).toBeNull();
    const other = JSON.parse(text);
    other.body.format = PAGE_CACHE_FORMAT + 1;
    expect(decodePageCache(JSON.stringify(other), key)).toBeNull();
  });
  it("cached pages that don't fit the chunk now are null", () => {
    const c = { start: 100, end: 200, pages: [[104, 50, 0], [154, 46, 12]] as Array<[number, number, number]> };
    expect(cachedPages(c, chunk)).toEqual(pages);
    expect(cachedPages(undefined, chunk)).toBeNull();
    expect(cachedPages(c, { ...chunk, end: 201 })).toBeNull();
    expect(cachedPages(c, { ...chunk, start: 99 })).toBeNull();
    expect(cachedPages(c, { ...chunk, rows: 12 })).toBeNull();
    const bad: Array<Array<[number, number, number]>> = [
      [],
      [[104, 50, 1], [154, 46, 12]], // not from row 0
      [[104, 49, 0], [154, 46, 12]], // a gap
      [[104, 50, 0], [154, 46, 0]], // rows not rising
      [[99, 55, 0], [154, 46, 12]], // before the chunk
      [[104, 50, 0], [154, 45, 12]], // not to its end
      [[104, 50, 0], [154, 46, 30]], // a first row past the group's
      [[104, 50, 0], [154, 46, 12.5]],
    ];
    for (const p of bad) expect(cachedPages({ ...c, pages: p }, chunk), JSON.stringify(p)).toBeNull();
  });
});
