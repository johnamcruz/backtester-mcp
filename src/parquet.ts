import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import * as zlib from "node:zlib";
import { asyncBufferFromFile, parquetMetadataAsync, parquetRead, type AsyncBuffer, type FileMetaData } from "hyparquet";
import { cachedPages, decodePageCache, encodePageCache, walkPages, type CachedChunk, type PageCacheKey, type PageLocation } from "./pageindex.js";

/**
 * Reading the local order-book parquet files one row group (one ET day) at a
 * time, with hyparquet (pure JS, no native code) and Node's own zstd
 * (`zlib.zstdDecompressSync`, Node 22.15+). A month is never loaded whole: a
 * call decodes one row group's columns. A row range inside a row group reads
 * only the pages holding it (pageindex.ts: the files have no offset index, so
 * the pages are found from their headers); otherwise, or when the page walk
 * doesn't add up, the whole column chunks are read, as before.
 */

type Zstd = (buf: Uint8Array) => Buffer;
const zstd = (zlib as unknown as { zstdDecompressSync?: Zstd }).zstdDecompressSync;

/** hyparquet decompressor table: ZSTD from node:zlib (SNAPPY and UNCOMPRESSED are built in). */
export function compressors(z: Zstd | null = zstd ?? null) {
  return {
    ZSTD: (input: Uint8Array) => {
      if (!z) throw new Error(`reading zstd parquet needs Node 22.15 or later (node:zlib zstdDecompressSync); this is Node ${process.versions.node}`);
      const b = z(input);
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    },
  };
}

export interface RowGroupInfo {
  index: number;
  /** First row of the group in the file. */
  rowStart: number;
  rows: number;
}

/** Decoded columns of a row range: timestamps as µs numbers, everything else as numbers. */
export type Columns = Record<string, Float64Array>;

export class ParquetFile {
  /** Bytes read from the file so far (metadata, page headers, pages): what a cold read costs on a slow disk. */
  bytesRead = 0;
  /** Column chunks whose pages were walked (pageLocations). */
  pagesWalked = 0;
  /** Column chunks whose pages came from the page-location cache. */
  pagesCached = 0;
  /** Page locations per "group.column" (null: refused, read whole). */
  private readonly pages = new Map<string, PageLocation[] | null>();

  private constructor(
    readonly path: string,
    private readonly file: AsyncBuffer,
    readonly metadata: FileMetaData,
    readonly rowGroups: RowGroupInfo[],
    /** The source file's size and mtime when opened (the cache's key). */
    private readonly fileStat: { size: number; mtimeMs: number },
    /** Where the page-location cache is kept; null: none (every process walks the pages). */
    private readonly pageCacheDir: string | null,
  ) {}

  /** `pageCacheDir`: a folder for the page-location cache (created when first written); null or absent: no cache. */
  static async open(path: string, opts: { pageCacheDir?: string | null } = {}): Promise<ParquetFile> {
    const st = await stat(path);
    const raw = await asyncBufferFromFile(path);
    let counted = 0;
    // Every read of the file is counted (bytesRead), the metadata's included.
    const file: AsyncBuffer = {
      byteLength: raw.byteLength,
      slice: async (start: number, end?: number) => {
        const b = await raw.slice(start, end);
        counted += b.byteLength;
        if (pf) pf.bytesRead += b.byteLength;
        return b;
      },
    };
    let pf: ParquetFile | null = null;
    const metadata = await parquetMetadataAsync(file);
    let rowStart = 0;
    const groups = metadata.row_groups.map((g, index) => {
      const info = { index, rowStart, rows: Number(g.num_rows) };
      rowStart += info.rows;
      return info;
    });
    pf = new ParquetFile(path, file, metadata, groups, { size: st.size, mtimeMs: st.mtimeMs }, opts.pageCacheDir ?? null);
    pf.bytesRead = counted;
    return pf;
  }

  /**
   * The data pages of the named columns of row group `group`, per column path, from the files' page headers
   * (pageindex.ts#walkPages); a column the walk refuses (or one that isn't a flat top-level column) is left out and
   * read whole. Null when none could be walked.
   */
  async pageLocations(group: number, columns: string[]): Promise<Record<string, PageLocation[]> | null> {
    const g = this.metadata.row_groups[group];
    if (!g) return null;
    const rows = Number(g.num_rows);
    const out: Record<string, PageLocation[]> = {};
    const todo = g.columns.filter((c) => c.meta_data && c.meta_data.path_in_schema.length === 1 && columns.includes(c.meta_data.path_in_schema[0]));
    const flat = (name: string) => {
      const e = this.metadata.schema.find((s, i) => i > 0 && s.name === name);
      return !!e && !e.num_children && e.repetition_type !== "REPEATED" && e.type !== undefined;
    };
    const chunkOf = (c: (typeof todo)[number]) => {
      const m = c.meta_data!;
      const start = Number(m.dictionary_page_offset || m.data_page_offset);
      return { start, end: start + Number(m.total_compressed_size), rows };
    };
    let fresh = todo.filter((c) => !this.pages.has(`${group}.${rows}.${c.meta_data!.path_in_schema[0]}`));
    // The cache first: a column whose cached pages fit its chunk now is not walked.
const key = this.cacheKey(group);
    const cacheFile = fresh.length ? this.cacheFileOf(group) : null;
    let cached: Record<string, CachedChunk> | null = null;
    if (cacheFile) {
      try {
        cached = decodePageCache(readFileSync(cacheFile, "utf8"), key);
      } catch {
        cached = null;
      }
      fresh = fresh.filter((c) => {
        const name = c.meta_data!.path_in_schema[0];
        const p = flat(name) && !c.file_path ? cachedPages(cached?.[name], chunkOf(c)) : null;
        if (p) {
          this.pagesCached++;
          this.pages.set(`${group}.${rows}.${name}`, p);
        }
        return !p;
      });
    }
    const walked = fresh.length;
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = fresh.length ? await open(this.path, "r") : null;
    } catch {
      fh = null; // no walk: those columns are read whole
    }
    try {
      // The columns' walks run side by side (each is a chain of small reads; a slow disk serves them together).
      await Promise.all(
        fresh.map(async (c) => {
          const m = c.meta_data!;
          const name = m.path_in_schema[0];
          let found: PageLocation[] | null = null;
          if (fh && flat(name) && !c.file_path) {
            this.pagesWalked++;
            found = await walkPages(
              async (at, n) => {
                const buf = new Uint8Array(n);
                const { bytesRead } = await fh.read(buf, 0, n, at);
                this.bytesRead += bytesRead;
                return buf.subarray(0, bytesRead);
              },
              chunkOf(c),
            );
          }
          this.pages.set(`${group}.${rows}.${name}`, found);
        }),
      );
    } finally {
      await fh?.close();
    }
    for (const c of todo) {
      const p = this.pages.get(`${group}.${rows}.${c.meta_data!.path_in_schema[0]}`);
      if (p) out[c.meta_data!.path_in_schema.join(".")] = p;
    }
    // Keep what was walked (with what the cache already held) for the next process; a failed write only costs a walk.
    if (cacheFile && walked) {
      const keep: Record<string, { start: number; end: number; pages: PageLocation[] }> = {};
      for (const c of g.columns) {
        const name = c.meta_data?.path_in_schema[0];
        if (!name || c.meta_data!.path_in_schema.length !== 1) continue;
        const p = this.pages.get(`${group}.${rows}.${name}`) ?? cachedPages(cached?.[name], chunkOf(c));
        if (p) keep[name] = { ...chunkOf(c), pages: p };
      }
      try {
        mkdirSync(this.pageCacheDir as string, { recursive: true });
        const tmp = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        writeFileSync(tmp, encodePageCache(key, keep));
        renameSync(tmp, cacheFile);
      } catch {
        // no cache this time
      }
    }
    return Object.keys(out).length ? out : null;
  }

  /** Drops the page locations of row group `group`, here and in the page-location cache (best effort). */
  private forgetPages(group: number): void {
    for (const k of [...this.pages.keys()]) if (k.startsWith(`${group}.`)) this.pages.delete(k);
    const f = this.cacheFileOf(group);
    if (f) rmSync(f, { force: true });
  }

  /** What a page-location cache file of row group `group` must match: the file's size and mtime, the group, its rows and its metadata. */
  cacheKey(group: number): PageCacheKey {
    const g = this.metadata.row_groups[group];
    const meta = createHash("sha256")
      .update(JSON.stringify(g, (_k, v) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)))
      .digest("hex");
    return { size: this.fileStat.size, mtimeMs: this.fileStat.mtimeMs, group, rows: Number(g.num_rows), meta };
  }

  private cacheFileOf(group: number): string | null {
    return this.pageCacheDir ? join(this.pageCacheDir, `${basename(this.path)}.${createHash("sha256").update(this.path).digest("hex").slice(0, 12)}.rg${group}.json`) : null;
  }

  /** Column names of the file's schema (top level). */
  get columnNames(): string[] {
    return this.metadata.schema.slice(1).map((s) => s.name);
  }

  /**
   * The smallest and largest `ts` of row group `group`, UTC ms, from the file's
   * column statistics (no rows read); null when the file has none for it.
   * Statistics give milliseconds (a Date: the µs floored) or µs (a bigint: floored here too).
   */
  tsRange(group: number): { min: number; max: number } | null {
    const col = this.metadata.row_groups[group]?.columns.find((c) => c.meta_data?.path_in_schema.join(".") === "ts");
    const s = col?.meta_data?.statistics;
    const ms = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === "bigint" ? Math.floor(Number(v) / 1000) : NaN);
    const min = ms(s?.min_value ?? s?.min);
    const max = ms(s?.max_value ?? s?.max);
    return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  }

  /**
   * Rows [from, to) of row group `group` (relative to the group), the named
   * columns as Float64Array. INT64 timestamps (µs since the epoch) stay exact:
   * they are below 2^53.
   */
  async read(group: number, columns: string[], from = 0, to?: number): Promise<Columns> {
    const g = this.rowGroups[group];
    if (!g) throw new Error(`${this.path}: no row group ${group}`);
    const end = Math.min(to ?? g.rows, g.rows);
    const rowStart = g.rowStart + Math.max(0, from);
    const rowEnd = g.rowStart + end;
    const out: Columns = {};
    for (const c of columns) out[c] = new Float64Array(Math.max(0, rowEnd - rowStart));
    if (rowEnd <= rowStart) return out;
    const missing = columns.filter((c) => !this.columnNames.includes(c));
    if (missing.length) throw new Error(`${this.path}: no column ${missing.join(", ")}`);
    // Inside the group: only the pages holding the rows (hyparquet's selected-page read, given the page locations as it
    // takes them from an offset index); the whole group: the column chunks, as always.
    const narrowed = rowStart > g.rowStart || rowEnd < g.rowStart + g.rows;
    const pages = narrowed ? await this.pageLocations(group, columns) : null;
    const pageLocationsByGroup = pages ? this.metadata.row_groups.map((_, i) => (i === group ? pages : {})) : undefined;
    const filled: Record<string, number> = {};
    const run = (byGroup: typeof pageLocationsByGroup) =>
      parquetRead({
        ...(byGroup ? ({ pageLocationsByGroup: byGroup } as object) : {}),
        file: this.file,
        metadata: this.metadata,
        columns,
        rowStart,
        rowEnd,
        compressors: compressors(),
        parsers: { timestampFromMicroseconds: (x: bigint) => x, timestampFromMilliseconds: (x: bigint) => x * 1000n },
        onChunk: ({ columnName, columnData, rowStart: cs }) => {
          const dst = out[columnName];
          // A chunk may cover rows outside the requested range: copy the overlap only.
          const lo = Math.max(cs, rowStart);
          const hi = Math.min(cs + columnData.length, rowEnd);
          for (let r = lo; r < hi; r++) dst[r - rowStart] = Number(columnData[r - cs] as number | bigint);
          if (hi > lo) filled[columnName] = (filled[columnName] ?? 0) + (hi - lo);
        },
      });
    let ok = true;
    try {
      await run(pageLocationsByGroup);
      // Every row asked must have been decoded exactly once.
      ok = columns.every((c) => filled[c] === rowEnd - rowStart);
    } catch (e) {
      if (!pageLocationsByGroup) throw e;
      ok = false;
    }
    if (!ok) {
      // Pages that don't decode, or don't cover the rows (a cache that lied, a file changed under us): the whole chunks,
      // as without them; the group's page locations are forgotten (in memory and in the cache) so they are walked again.
      for (const c of columns) out[c].fill(0);
      this.forgetPages(group);
      await run(undefined);
    }
    return out;
  }
}
