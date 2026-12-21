import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { log } from "./log.ts";

const STREAM_PATH = /^live\/[a-z0-9]{8,32}$/;

/**
 * Local recordings, on nodes staff trust to record (RECORD=on). MediaMTX writes every stream to
 * RECORDINGS_DIR/<path>/. The control plane downloads what it wants through the playback server,
 * then sends PURGE. A stream whose channel doesn't want a VOD is deleted here as soon as it ends,
 * and MediaMTX deletes anything older than two days on its own (recordDeleteAfter).
 */
export class Recordings {
  private readonly dir: string;
  readonly enabled: boolean;
  /** Paths recording now that nobody wants kept. */
  private readonly unwanted = new Set<string>();

  constructor(dir: string, enabled: boolean) {
    this.dir = dir;
    this.enabled = enabled;
  }

  /** From a publish authorization: whether the control plane wants this broadcast recorded. */
  setWanted(streamPath: string, wanted: boolean) {
    if (!this.enabled) return;
    if (wanted) this.unwanted.delete(streamPath);
    else this.unwanted.add(streamPath);
  }

  /** Paths that stopped being live: delete the recordings nobody wanted. */
  async ended(paths: string[], now = new Date()) {
    for (const p of paths) {
      if (!this.unwanted.has(p)) continue;
      this.unwanted.delete(p);
      await this.purge(p, now).catch((err) =>
        log("warn", "deleting a recording failed", { path: p, err: String(err) }),
      );
    }
  }

  /** Delete the recording files of `streamPath` last written before `before`. Returns how many. */
  async purge(streamPath: string, before = new Date()): Promise<number> {
    if (!STREAM_PATH.test(streamPath)) return 0;
    const dir = path.join(this.dir, streamPath);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    let n = 0;
    for (const name of names) {
      const file = path.join(dir, name);
      const s = await stat(file).catch(() => null);
      if (!s?.isFile() || s.mtimeMs >= before.getTime()) continue;
      await rm(file, { force: true });
      n++;
    }
    if (n) log("info", "recording deleted", { path: streamPath, files: n });
    return n;
  }
}
