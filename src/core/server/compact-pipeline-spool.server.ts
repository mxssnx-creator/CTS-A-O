import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import type { CompactTradeTape } from "../pipeline/compact-tapes.ts";
import type { PipelineArchive, RankedConfig } from "../pipeline/pipeline.ts";

type Slot = { offset: number; size: number };

/** Append-only V8 record archive for an exhaustive pipeline; only its small ID indexes stay resident. */
export class CompactPipelineSpool implements PipelineArchive {
  private readonly directory = mkdtempSync(join(tmpdir(), "cts-pipeline-"));
  private readonly path = join(this.directory, "records.bin");
  private readonly fd = openSync(this.path, "w+");
  private readonly tapes = new Map<string, Slot>();
  private readonly ranked = new Map<string, Slot>();
  private offset = 0;
  private disposed = false;
  private readonly onExit = () => this.dispose();

  constructor() {
    process.once("exit", this.onExit);
  }

  get size() { return this.tapes.size; }

  private append(id: string, value: unknown, index: Map<string, Slot>) {
    if (this.disposed) throw new Error("exhaustive pipeline spool is closed");
    const payload = serialize(value);
    let written = 0;
    while (written < payload.length) {
      const n = writeSync(this.fd, payload, written, payload.length - written, this.offset + written);
      if (!n) throw new Error("could not write exhaustive pipeline spool record");
      written += n;
    }
    index.set(id, { offset: this.offset, size: payload.length });
    this.offset += payload.length;
  }

  private read<T>(slot: Slot): T {
    if (this.disposed) throw new Error("exhaustive pipeline spool is closed");
    const payload = Buffer.allocUnsafe(slot.size);
    let received = 0;
    while (received < payload.length) {
      const n = readSync(this.fd, payload, received, payload.length - received, slot.offset + received);
      if (!n) throw new Error("truncated exhaustive pipeline spool record");
      received += n;
    }
    return deserialize(payload) as T;
  }

  putTape(tape: CompactTradeTape) { this.append(tape.id, tape, this.tapes); }
  get(id: string) {
    if (this.disposed) throw new Error("exhaustive pipeline spool is closed");
    const slot = this.tapes.get(id);
    return slot ? this.read<CompactTradeTape>(slot) : undefined;
  }
  has(id: string) { return this.tapes.has(id); }
  keys() { return this.tapes.keys(); }

  putRanked(config: RankedConfig) { this.append(config.id, config, this.ranked); }
  getRanked(id: string) {
    if (this.disposed) throw new Error("exhaustive pipeline spool is closed");
    const slot = this.ranked.get(id);
    return slot ? this.read<RankedConfig>(slot) : undefined;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener("exit", this.onExit);
    closeSync(this.fd);
    rmSync(this.directory, { recursive: true, force: true });
    this.tapes.clear();
    this.ranked.clear();
  }
}
