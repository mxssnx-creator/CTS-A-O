import type { Trade } from "../domain/types.ts";

const REASONS = ["tp", "sl", "trail", "time", "disarm", "be"] as const;
const KINDS = ["normal", "trailing", "trailing-only", "exit", "dca", "dca-active", "axis", "block"] as const;
const WIDTH = 9;
const KNOWN = new Set([
  "cfg", "sym", "side", "entryT", "exitT", "entry", "exit", "r", "reason", "bars", "mfe", "mae",
  "entryStopMax", "kind", "vol", "level", "unitR", "mult", "blockVol", "coordVol", "relateVol", "relateBase",
  "volFactor", "hedgeVol", "rangeVol", "relateMeasured", "hedge", "markedOpen", "blockAttribution",
  "relateParts", "legs", "blockLevels", "blockEffectiveLevels", "blockSampleCounts",
]);
const EXTRA_NUMBERS = [
  "vol", "level", "unitR", "mult", "blockVol", "coordVol", "relateVol", "relateBase", "volFactor", "hedgeVol", "rangeVol",
] as const;
const EXTRA_BOOLEANS = ["relateMeasured", "hedge", "markedOpen"] as const;
const EXTRA_OBJECTS = ["blockAttribution", "relateParts", "legs", "blockLevels", "blockEffectiveLevels", "blockSampleCounts"] as const;
type NumberKey = (typeof EXTRA_NUMBERS)[number];
type BooleanKey = (typeof EXTRA_BOOLEANS)[number];
type ObjectKey = (typeof EXTRA_OBJECTS)[number];
interface NumberColumn { readonly key: NumberKey; readonly values: Float64Array; /** 0 absent, 1 value, 2 null, 3 undefined */ readonly state: Uint8Array }
interface BooleanColumn { readonly key: BooleanKey; /** 0 absent, 1 false, 2 true, 3 undefined */ readonly state: Uint8Array }
interface ObjectColumn { readonly key: ObjectKey; readonly values: unknown[]; readonly present: Uint8Array }

/** Columnar form for a config's historical tape; avoids retaining one JS object per closed trade. */
export interface CompactTradeTape {
  readonly id: string;
  readonly symbols: readonly string[];
  /** entryT, exitT, entry, exit, return, bars, MFE, MAE, optional entryStopMax */
  readonly values: Float64Array;
  readonly symbolIndex: Uint16Array;
  readonly side: Int8Array;
  readonly reasonIndex: Uint8Array;
  /** -1 means the source trade had no kind property. */
  readonly kindIndex: Int8Array;
  /** Optional execution provenance is stored in columns instead of one heap object per trade. */
  readonly extraNumbers: readonly NumberColumn[];
  readonly extraBooleans: readonly BooleanColumn[];
  readonly extraObjects: readonly ObjectColumn[];
  /** Source-row indexes that passed the config's own Last-N admission gates. */
  readonly gatedIndexes?: Uint32Array;
  readonly extras: ReadonlyMap<number, Readonly<Record<string, unknown>>>;
}

/** Minimal read view used by exhaustive runs that keep packed tapes outside the JS heap. */
export interface CompactTradeTapeReader {
  readonly size: number;
  get(id: string): CompactTradeTape | undefined;
  has(id: string): boolean;
  keys(): IterableIterator<string>;
}

export function compactTradeTape(id: string, trades: readonly Trade[], gatedTrades?: readonly Trade[]): CompactTradeTape {
  const symbols: string[] = [];
  const symbolSlots = new Map<string, number>();
  const values = new Float64Array(trades.length * WIDTH);
  const symbolIndex = new Uint16Array(trades.length);
  const side = new Int8Array(trades.length);
  const reasonIndex = new Uint8Array(trades.length);
  const kindIndex = new Int8Array(trades.length);
  kindIndex.fill(-1);
  const activeNumbers = new Set<NumberKey>();
  const activeBooleans = new Set<BooleanKey>();
  const activeObjects = new Set<ObjectKey>();
  for (const trade of trades) {
    for (const key in trade) {
      if ((EXTRA_NUMBERS as readonly string[]).includes(key)) activeNumbers.add(key as NumberKey);
      else if ((EXTRA_BOOLEANS as readonly string[]).includes(key)) activeBooleans.add(key as BooleanKey);
      else if ((EXTRA_OBJECTS as readonly string[]).includes(key)) activeObjects.add(key as ObjectKey);
    }
  }
  const extraNumbers: NumberColumn[] = [...activeNumbers].map((key) => ({
    key, values: new Float64Array(trades.length), state: new Uint8Array(trades.length),
  }));
  const extraBooleans: BooleanColumn[] = [...activeBooleans].map((key) => ({ key, state: new Uint8Array(trades.length) }));
  const extraObjects: ObjectColumn[] = [...activeObjects].map((key) => ({
    key, values: new Array<unknown>(trades.length), present: new Uint8Array(trades.length),
  }));
  const extras = new Map<number, Readonly<Record<string, unknown>>>();
  let gatedIndexes: Uint32Array | undefined;
  if (gatedTrades !== undefined) {
    const sourceIndex = new Map<Trade, number>();
    for (let i = 0; i < trades.length; i++) sourceIndex.set(trades[i], i);
    gatedIndexes = new Uint32Array(gatedTrades.length);
    for (let i = 0; i < gatedTrades.length; i++) {
      const source = sourceIndex.get(gatedTrades[i]);
      if (source === undefined) throw new RangeError("gated tape contains a trade outside its source rows");
      gatedIndexes[i] = source;
    }
  }
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    if (t.cfg !== id) throw new RangeError("compact tape contains a different config identity");
    let si = symbolSlots.get(t.sym);
    if (si === undefined) {
      si = symbols.length;
      if (si > 0xffff) throw new RangeError("compact tape has too many symbols");
      symbols.push(t.sym);
      symbolSlots.set(t.sym, si);
    }
    const ri = (REASONS as readonly string[]).indexOf(t.reason);
    if (ri < 0) throw new RangeError(`compact tape has an unknown exit reason: ${t.reason}`);
    const ki = t.kind === undefined ? -1 : (KINDS as readonly string[]).indexOf(t.kind);
    if (t.kind !== undefined && ki < 0) throw new RangeError(`compact tape has an unknown trade kind: ${t.kind}`);
    symbolIndex[i] = si;
    side[i] = t.side;
    reasonIndex[i] = ri;
    kindIndex[i] = ki;
    const at = i * WIDTH;
    values[at] = t.entryT;
    values[at + 1] = t.exitT;
    values[at + 2] = t.entry;
    values[at + 3] = t.exit;
    values[at + 4] = t.r;
    values[at + 5] = t.bars;
    values[at + 6] = t.mfe;
    values[at + 7] = t.mae;
    values[at + 8] = t.entryStopMax ?? Number.NaN;
    let extra: Record<string, unknown> | undefined;
    for (const key in t) {
      if (KNOWN.has(key)) continue;
      (extra ??= {})[key] = (t as unknown as Record<string, unknown>)[key];
    }
    if (extra) extras.set(i, extra);
    for (const column of extraNumbers) {
      if (!Object.prototype.propertyIsEnumerable.call(t, column.key)) continue;
      const value = (t as unknown as Record<string, unknown>)[column.key];
      if (value === null) column.state[i] = 2;
      else if (value === undefined) column.state[i] = 3;
      else if (typeof value === "number") {
        column.values[i] = value;
        column.state[i] = 1;
      } else {
        (extra ??= {})[column.key] = value;
      }
    }
    for (const column of extraBooleans) {
      if (!Object.prototype.propertyIsEnumerable.call(t, column.key)) continue;
      const value = (t as unknown as Record<string, unknown>)[column.key];
      if (value === undefined) column.state[i] = 3;
      else if (typeof value === "boolean") column.state[i] = value ? 2 : 1;
      else (extra ??= {})[column.key] = value;
    }
    for (const column of extraObjects) {
      if (!Object.prototype.propertyIsEnumerable.call(t, column.key)) continue;
      column.values[i] = (t as unknown as Record<string, unknown>)[column.key];
      column.present[i] = 1;
    }
    if (extra) extras.set(i, extra);
  }
  return {
    id, symbols, values, symbolIndex, side, reasonIndex, kindIndex, extraNumbers, extraBooleans, extraObjects, extras,
    ...(gatedIndexes && { gatedIndexes }),
  };
}

export function expandTradeTape(packed: CompactTradeTape, selected?: Uint32Array): Trade[] {
  const { id, values, symbols, symbolIndex, side, reasonIndex, kindIndex, extraNumbers, extraBooleans, extraObjects, extras } = packed;
  const indexes = selected;
  const count = indexes?.length ?? symbolIndex.length;
  const out = new Array<Trade>(count);
  for (let i = 0; i < count; i++) {
    const source = indexes ? indexes[i] : i;
    if (source >= symbolIndex.length) throw new RangeError("compact tape index is outside its source rows");
    const at = source * WIDTH;
    const trade: Trade = {
      cfg: id,
      sym: symbols[symbolIndex[source]],
      side: side[source] as Trade["side"],
      entryT: values[at],
      exitT: values[at + 1],
      entry: values[at + 2],
      exit: values[at + 3],
      r: values[at + 4],
      reason: REASONS[reasonIndex[source]],
      bars: values[at + 5],
      mfe: values[at + 6],
      mae: values[at + 7],
      ...(Number.isNaN(values[at + 8]) ? {} : { entryStopMax: values[at + 8] }),
      ...(kindIndex[source] < 0 ? {} : { kind: KINDS[kindIndex[source]] }),
    };
    for (const column of extraNumbers) {
      const state = column.state[source];
      if (state === 1) (trade as unknown as Record<string, unknown>)[column.key] = column.values[source];
      else if (state === 2) (trade as unknown as Record<string, unknown>)[column.key] = null;
      else if (state === 3) (trade as unknown as Record<string, unknown>)[column.key] = undefined;
    }
    for (const column of extraBooleans) {
      const state = column.state[source];
      if (state === 1) (trade as unknown as Record<string, unknown>)[column.key] = false;
      else if (state === 2) (trade as unknown as Record<string, unknown>)[column.key] = true;
      else if (state === 3) (trade as unknown as Record<string, unknown>)[column.key] = undefined;
    }
    for (const column of extraObjects) {
      if (column.present[source]) (trade as unknown as Record<string, unknown>)[column.key] = column.values[source];
    }
    const extra = extras.get(source);
    if (extra) Object.assign(trade, extra);
    out[i] = trade;
  }
  return out;
}

/** Read-only Map facade that expands only the requested config tape. */
export class CompactTradeTapeMap extends Map<string, Trade[]> {
  private readonly packed: CompactTradeTapeReader;
  constructor(packed: CompactTradeTapeReader) { super(); this.packed = packed; }

  override get size(): number { return this.packed.size; }
  override get(id: string): Trade[] | undefined {
    const tape = this.packed.get(id);
    return tape ? expandTradeTape(tape) : undefined;
  }
  override has(id: string): boolean { return this.packed.has(id); }
  override *keys(): MapIterator<string> { yield* this.packed.keys(); }
  override *values(): MapIterator<Trade[]> {
    for (const id of this.packed.keys()) yield this.get(id)!;
  }
  override *entries(): MapIterator<[string, Trade[]]> {
    for (const id of this.packed.keys()) yield [id, this.get(id)!];
  }
  override [Symbol.iterator](): MapIterator<[string, Trade[]]> { return this.entries(); }
  override forEach(callbackfn: (value: Trade[], key: string, map: Map<string, Trade[]>) => void, thisArg?: unknown): void {
    for (const id of this.packed.keys()) callbackfn.call(thisArg, this.get(id)!, id, this);
  }
  override set(_id: string, _tape: Trade[]): this { throw new TypeError("compact tape map is read-only"); }
  override delete(_id: string): boolean { throw new TypeError("compact tape map is read-only"); }
  override clear(): void { throw new TypeError("compact tape map is read-only"); }
}
