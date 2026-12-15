import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { EtDate } from "./calendar.js";

/**
 * The trade tape of one ET day (BACKTESTER_FILL_MODEL "queue", README "Queue fills"): every print the flow engine read,
 * in the data's order, with the side it inferred (flowengine.ts#inferSide), so the fill loop can fill and stamp a
 * resting order at the print that reached it (time in ms, exact to the data's µs / 1000). Written by build-store beside
 * the day's flow file (`derived/<ROOT>/tape/<date>.bin.gz`), read synchronously by the fill loop, one decoded day held
 * per contract root.
 *
 * Binary layout (gzip): a 4-byte little-endian header length, the header JSON ({ format, root, date, l1, prints }), then
 * the columns: t (Float64, ms), price (Float64), size (Uint32), side (Int8: 1 buy aggressor, -1 sell, 0 not inferred,
 * 2 an opening auction print: no side, not a gap; format 2).
 */

export const TAPE_FORMAT = 2;

export interface TapeRef {
  file: string;
  rowGroup: number;
  rows: number;
}

export interface Tape {
  format: number;
  root: string;
  date: EtDate;
  /** The L1 source the prints came from (the day file's l1 ref): a tape is current only while the day's l1 is the same. */
  l1: TapeRef | null;
  t: Float64Array;
  price: Float64Array;
  size: Uint32Array;
  side: Int8Array;
}

export const tapePath = (dataDir: string, root: string, date: EtDate) => join(dataDir, "derived", root, "tape", `${date}.bin.gz`);

/** Collects prints while the flow engine runs (flowengine.ts onPrint), then encodes them. */
export class TapeWriter {
  private readonly t: number[] = [];
  private readonly price: number[] = [];
  private readonly size: number[] = [];
  private readonly side: number[] = [];

  print(tUs: number, price: number, size: number, side: "buy" | "sell" | null, auction = false): void {
    this.t.push(tUs / 1000);
    this.price.push(price);
    this.size.push(size);
    this.side.push(side === "buy" ? 1 : side === "sell" ? -1 : auction ? 2 : 0);
  }

  get length(): number {
    return this.t.length;
  }

  encode(root: string, date: EtDate, l1: TapeRef | null): Buffer {
    return encodeTape({ format: TAPE_FORMAT, root, date, l1, t: Float64Array.from(this.t), price: Float64Array.from(this.price), size: Uint32Array.from(this.size), side: Int8Array.from(this.side) });
  }
}

export function encodeTape(tape: Tape): Buffer {
  const n = tape.t.length;
  const header = Buffer.from(JSON.stringify({ format: tape.format, root: tape.root, date: tape.date, l1: tape.l1, prints: n }), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length, 0);
  const cols = [Buffer.from(tape.t.buffer, tape.t.byteOffset, n * 8), Buffer.from(tape.price.buffer, tape.price.byteOffset, n * 8), Buffer.from(tape.size.buffer, tape.size.byteOffset, n * 4), Buffer.from(tape.side.buffer, tape.side.byteOffset, n)];
  return gzipSync(Buffer.concat([len, header, ...cols]));
}

export function decodeTape(data: Buffer): Tape {
  const raw = gunzipSync(data);
  const hl = raw.readUInt32LE(0);
  const h = JSON.parse(raw.subarray(4, 4 + hl).toString("utf8")) as { format: number; root: string; date: EtDate; l1: TapeRef | null; prints: number };
  const n = h.prints;
  let at = 4 + hl;
  // Copy each column into its own aligned buffer (the header's length puts them at any offset).
  const take = (bytes: number) => {
    const b = new ArrayBuffer(bytes);
    new Uint8Array(b).set(raw.subarray(at, at + bytes));
    at += bytes;
    return b;
  };
  const t = new Float64Array(take(n * 8));
  const price = new Float64Array(take(n * 8));
  const size = new Uint32Array(take(n * 4));
  const side = new Int8Array(take(n));
  if (at !== raw.length) throw new Error(`tape ${h.date}: ${raw.length - at} bytes past its ${n} prints`);
  return { format: h.format, root: h.root, date: h.date, l1: h.l1, t, price, size, side };
}

/** A day's tape when it is there, of this format and from `l1` (the day file's), else null. Never throws. */
export function readTape(dataDir: string, root: string, date: EtDate, l1: TapeRef | null): Tape | null {
  const p = tapePath(dataDir, root, date);
  if (!existsSync(p)) return null;
  try {
    const tape = decodeTape(readFileSync(p));
    return tapeCurrent(tape, l1) ? tape : null;
  } catch {
    return null;
  }
}

const sameRef = (a: TapeRef | null, b: TapeRef | null) => (a === null || b === null ? a === b : a.file === b.file && a.rowGroup === b.rowGroup && a.rows === b.rows);

/** Whether a tape is current for a day whose L1 source is `l1`. */
export function tapeCurrent(tape: Tape | null, l1: TapeRef | null): boolean {
  return !!tape && tape.format === TAPE_FORMAT && sameRef(tape.l1, l1);
}

/** The first print at or after `ms` (binary search). */
export function firstAt(tape: Tape, ms: number): number {
  let lo = 0;
  let hi = tape.t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tape.t[mid] < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
