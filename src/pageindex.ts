/**
 * Page locations of a parquet column chunk from its page headers, for files written without an offset index (the local
 * order-book parquet: Arrow, no page index). With them a row range inside a row group reads only the pages holding it
 * (hyparquet's own selected-page read, the path it takes for a file's offset index) instead of the whole column chunk:
 * the same pages, decoded by the same code, so the same values.
 *
 * The walk reads one small slice per page (its header) and refuses (null) anything it can't vouch for: a header it
 * can't parse, an index page, a dictionary page after a data page, rows not adding up to the row group's, or a walk not
 * ending exactly at the chunk's end. A refused chunk is read whole, as before.
 *
 * What the walk finds can be kept in a page-location cache (encodePageCache): one file per source file and row group,
 * valid only for the source file's size and mtime and the row group's chunk spans, with a checksum; a file that doesn't
 * fit is ignored and the pages are walked again.
 */
import { createHash } from "node:crypto";

/** Bytes read for one page header; a longer header (large statistics) is read again with PAGE_HEADER_MAX. */
export const PAGE_HEADER_READ = 256;
export const PAGE_HEADER_MAX = 64 * 1024;

/** hyparquet's PageLocation (an offset index entry): `compressed_page_size` counts the header too. */
export interface PageLocation {
  offset: bigint;
  compressed_page_size: number;
  first_row_index: bigint;
}

export interface PageHead {
  type: "DATA_PAGE" | "INDEX_PAGE" | "DICTIONARY_PAGE" | "DATA_PAGE_V2";
  /** Length of the header itself. */
  headerBytes: number;
  /** The page's bytes after the header. */
  compressedSize: number;
  /** Rows in a data page (v1: num_values, which is the rows of a flat column; v2: num_rows); 0 for other pages. */
  rows: number;
}

const TYPES = ["DATA_PAGE", "INDEX_PAGE", "DICTIONARY_PAGE", "DATA_PAGE_V2"] as const;

class End extends Error {}

/** A minimal thrift compact-protocol reader: enough to walk a PageHeader and skip what it doesn't need. */
class Compact {
  i = 0;
  constructor(private readonly b: Uint8Array) {}
  byte(): number {
    if (this.i >= this.b.length) throw new End();
    return this.b[this.i++];
  }
  varint(): number {
    let r = 0;
    let mul = 1;
    for (let k = 0; k < 10; k++) {
      const x = this.byte();
      r += (x & 0x7f) * mul;
      if (!(x & 0x80)) return r;
      mul *= 128;
    }
    throw new Error("varint too long");
  }
  zigzag(): number {
    const n = this.varint();
    return n % 2 ? -(n + 1) / 2 : n / 2;
  }
  skip(type: number, depth = 0): void {
    if (depth > 32) throw new Error("thrift nesting too deep");
    switch (type) {
      case 1: // bool true
      case 2: // bool false
        return;
      case 3: // byte
        this.byte();
        return;
      case 4: // i16
      case 5: // i32
      case 6: // i64
        this.varint();
        return;
      case 7: // double
        this.need(8);
        return;
      case 8: // binary
        this.need(this.varint());
        return;
      case 9: // list
      case 10: {
        // set
        const h = this.byte();
        let n = h >> 4;
        const et = h & 15;
        if (n === 15) n = this.varint();
        for (let k = 0; k < n; k++) {
          if (et === 1 || et === 2) this.byte();
          else this.skip(et, depth + 1);
        }
        return;
      }
      case 11: {
        // map
        const n = this.varint();
        if (n === 0) return;
        const kv = this.byte();
        for (let k = 0; k < n; k++) {
          this.skip(kv >> 4, depth + 1);
          this.skip(kv & 15, depth + 1);
        }
        return;
      }
      case 12:
        this.struct(() => false, depth + 1);
        return;
      default:
        throw new Error(`thrift type ${type}`);
    }
  }
  need(n: number): void {
    if (this.i + n > this.b.length) throw new End();
    this.i += n;
  }
  /** Reads a struct's fields; `field` consumes the ones it wants (returning true), the rest are skipped. */
  struct(field: (id: number, type: number) => boolean, depth = 0): void {
    let id = 0;
    for (;;) {
      const h = this.byte();
      if (h === 0) return;
      const delta = h >> 4;
      const type = h & 15;
      id = delta ? id + delta : this.zigzag();
      if (!field(id, type)) this.skip(type, depth);
    }
  }
}

/** The page header at the start of `bytes`, or null when the bytes end before it does or are not a page header. */
export function pageHeader(bytes: Uint8Array): PageHead | null {
  const r = new Compact(bytes);
  let type = -1;
  let usize = -1;
  let csize = -1;
  let rows = -1;
  try {
    r.struct((id, t) => {
      if (t === 5 && id >= 1 && id <= 3) {
        const v = r.zigzag();
        if (id === 1) type = v;
        else if (id === 2) usize = v;
        else csize = v;
        return true;
      }
      // data_page_header (num_values: 1) and data_page_header_v2 (num_rows: 3)
      if (t === 12 && (id === 5 || id === 8)) {
        r.struct((j, tt) => {
          if (tt === 5 && j === (id === 5 ? 1 : 3)) {
            rows = r.zigzag();
            return true;
          }
          return false;
        });
        return true;
      }
      return false;
    });
  } catch {
    return null;
  }
  if (type < 0 || type >= TYPES.length || usize < 0 || csize < 0) return null;
  const kind = TYPES[type];
  const isData = kind === "DATA_PAGE" || kind === "DATA_PAGE_V2";
  if (isData && rows < 0) return null;
  return { type: kind, headerBytes: r.i, compressedSize: csize, rows: isData ? rows : 0 };
}

/** One column chunk to walk: its byte span in the file and the row group's row count. */
export interface PageWalkChunk {
  start: number;
  end: number;
  rows: number;
}

/**
 * The data pages of a flat column chunk (offset, size with header, first row), read header by header with `read(at,
 * n)` (at most n bytes at `at`). Null when anything does not add up (the caller then reads the chunk whole).
 */
export async function walkPages(read: (at: number, n: number) => Promise<Uint8Array>, chunk: PageWalkChunk): Promise<PageLocation[] | null> {
  const pages: PageLocation[] = [];
  let at = chunk.start;
  let rows = 0;
  try {
    while (at < chunk.end) {
      let h = pageHeader(await read(at, Math.min(PAGE_HEADER_READ, chunk.end - at)));
      if (!h && chunk.end - at > PAGE_HEADER_READ) h = pageHeader(await read(at, Math.min(PAGE_HEADER_MAX, chunk.end - at)));
      if (!h) return null;
      const size = h.headerBytes + h.compressedSize;
      if (h.type === "INDEX_PAGE") return null;
      if (h.type === "DICTIONARY_PAGE") {
        if (pages.length) return null;
      } else {
        pages.push({ offset: BigInt(at), compressed_page_size: size, first_row_index: BigInt(rows) });
        rows += h.rows;
      }
      at += size;
    }
  } catch {
    return null;
  }
  return at === chunk.end && rows === chunk.rows && pages.length > 0 ? pages : null;
}

// ── the page-location cache: what the walk found, kept on disk so a later process skips the walk ──

/** Bump when the cache file's layout or meaning changes: older files are then ignored (walked again). */
export const PAGE_CACHE_FORMAT = 1;

/** What a cache file is valid for: the source file as it is now (size, mtime) and one row group of it. */
export interface PageCacheKey {
  size: number;
  mtimeMs: number;
  group: number;
  rows: number;
  /** A hash of the row group's metadata in the file's footer (every chunk's offsets, sizes, value counts, encodings). */
  meta: string;
}

/** One column chunk's cached pages: [offset, size with header, first row] each. */
export interface CachedChunk {
  start: number;
  end: number;
  pages: Array<[number, number, number]>;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const bodyOf = (key: PageCacheKey, columns: Record<string, CachedChunk>) =>
  JSON.stringify({ format: PAGE_CACHE_FORMAT, size: key.size, mtimeMs: key.mtimeMs, group: key.group, rows: key.rows, meta: key.meta, columns });

/** A cache file's text: the key, the chunks' pages, and a checksum of both. */
export function encodePageCache(key: PageCacheKey, columns: Record<string, { start: number; end: number; pages: PageLocation[] }>): string {
  const cols: Record<string, CachedChunk> = {};
  for (const [name, c] of Object.entries(columns)) cols[name] = { start: c.start, end: c.end, pages: c.pages.map((p) => [Number(p.offset), p.compressed_page_size, Number(p.first_row_index)]) };
  const body = bodyOf(key, cols);
  return JSON.stringify({ body: JSON.parse(body), sum: sha256(body) });
}

/** The chunks of a cache file's text when it is whole (its checksum holds) and for `key`; null otherwise. Never throws. */
export function decodePageCache(text: string, key: PageCacheKey): Record<string, CachedChunk> | null {
  try {
    const f = JSON.parse(text) as { body?: { format?: unknown; size?: unknown; mtimeMs?: unknown; group?: unknown; rows?: unknown; meta?: unknown; columns?: unknown }; sum?: unknown };
    const b = f.body;
    if (!b || typeof f.sum !== "string" || b.format !== PAGE_CACHE_FORMAT) return null;
    if (b.size !== key.size || b.mtimeMs !== key.mtimeMs || b.group !== key.group || b.rows !== key.rows || b.meta !== key.meta) return null;
    const columns = b.columns as Record<string, CachedChunk>;
    if (!columns || typeof columns !== "object" || sha256(bodyOf(key, columns)) !== f.sum) return null;
    return columns;
  } catch {
    return null;
  }
}

/** A cached chunk's pages when they fit `chunk` (same span; contiguous from its start to its end; rows rising from 0 below the group's); else null. */
export function cachedPages(c: CachedChunk | undefined, chunk: PageWalkChunk): PageLocation[] | null {
  if (!c || c.start !== chunk.start || c.end !== chunk.end || !Array.isArray(c.pages) || !c.pages.length) return null;
  const int = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
  let at = -1;
  let row = -1;
  for (const p of c.pages) {
    if (!Array.isArray(p) || p.length !== 3 || !p.every(int)) return null;
    const [offset, size, first] = p;
    if (at < 0 ? offset < chunk.start || first !== 0 : offset !== at || first <= row) return null;
    if (size <= 0 || first >= chunk.rows) return null;
    at = offset + size;
    row = first;
  }
  if (at !== chunk.end) return null;
  return c.pages.map(([offset, size, first]) => ({ offset: BigInt(offset), compressed_page_size: size, first_row_index: BigInt(first) }));
}
