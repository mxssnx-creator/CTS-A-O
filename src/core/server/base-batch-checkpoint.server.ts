import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { Bars } from "../domain/types.ts";
import type { ComboRun } from "../pipeline/pipeline.ts";

/** A completed worker reply is reusable only for the same immutable Base job. */
export function createBaseBatchCheckpoint(directory: string, revision: string) {
  const barKeys = new WeakMap<readonly Bars[], string>();
  function key(message: { bars: readonly Bars[] } & object): string {
    const { bars, ...settings } = message;
    let barKey = barKeys.get(bars);
    if (!barKey) {
      const hash = createHash("sha256");
      for (const bar of bars) {
        hash.update(JSON.stringify([bar.sym, bar.tfMin, bar.n, bar.lanes]) + "\n");
        for (const column of [bar.t, bar.o, bar.h, bar.l, bar.c, bar.v])
          hash.update(Buffer.from(column.buffer, column.byteOffset, bar.n * Float64Array.BYTES_PER_ELEMENT));
      }
      barKey = hash.digest("hex");
      barKeys.set(bars, barKey);
    }
    return createHash("sha256").update(JSON.stringify([1, revision, process.version, process.arch, barKey, settings])).digest("hex");
  }

  const file = (id: string) => join(directory, `${id}.jsonl.gz`);
  async function read(id: string): Promise<ComboRun[] | undefined> {
    const rows: ComboRun[] = [];
    let header = false;
    try {
      await pipeline(createReadStream(file(id)), createGunzip(), async source => {
        for await (const line of createInterface({ input: Readable.from(source) })) {
          if (!header) {
            if (line !== id) throw new Error("Base checkpoint identity mismatch");
            header = true;
            continue;
          }
          const batch = JSON.parse(line) as ComboRun[];
          if (!Array.isArray(batch)) throw new Error("Base checkpoint rows are invalid");
          rows.push(...batch);
        }
      });
      return header ? rows : undefined;
    } catch {
      // Missing or unreadable cache evidence leaves the exact batch in the work queue.
      return undefined;
    }
  }

  async function write(id: string, chunks: readonly string[]): Promise<void> {
    const destination = file(id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await mkdir(directory, { recursive: true });
      await pipeline(Readable.from((function* () {
        yield `${id}\n`;
        for (const chunk of chunks) { yield chunk; yield "\n"; }
      })()), createGzip({ level: 1 }), createWriteStream(temporary, { flags: "wx" }));
      await rename(temporary, destination);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      // A checkpoint is optional. Retain the completed in-memory result even if the disk is unavailable.
    }
  }

  return { key, read, write };
}
