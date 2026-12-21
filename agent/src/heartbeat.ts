import { cpus } from "node:os";
import { ControlPlaneError, type ControlPlane } from "./control.ts";
import { log } from "./log.ts";
import { protocolOf, type MediaMtx, type MtxPath } from "./mediamtx.ts";
import type { Recordings } from "./recordings.ts";

export type HeartbeatPath = {
  path: string;
  ready: boolean;
  protocol?: string;
  tracks?: string[];
  bitrateKbps?: number;
  readers?: number;
};

type Command = {
  id: string;
  kind: "KICK" | "KICK_ALL" | "PULL" | "UNPULL" | "PURGE" | "RECORD_ON" | "RECORD_OFF";
  path: string | null;
  /** PULL: the origin node's stream URL, with a token for it. */
  source?: string;
  /** PURGE: only files last written before this time. */
  before?: string;
};
type Response = { status: string; accepting: boolean; heartbeatIntervalSec: number; commands: Command[] };

const STREAM_PATH = /^live\/[a-z0-9]{8,32}$/;
/** Same tolerance as the control plane: encoders overshoot a little. */
const BITRATE_TOLERANCE = 1.25;
/** Consecutive rejected heartbeats before the node assumes it was revoked and drops its publishers. */
const REVOKED_AFTER = 3;

/** CPU use across all cores since the previous sample, 0..100. */
export function cpuSampler() {
  let prev = cpus().map((c) => c.times);
  return () => {
    const now = cpus().map((c) => c.times);
    let idle = 0;
    let total = 0;
    now.forEach((t, i) => {
      const p = prev[i] ?? t;
      const d = (k: keyof typeof t) => t[k] - p[k];
      idle += d("idle");
      total += d("user") + d("nice") + d("sys") + d("idle") + d("irq");
    });
    prev = now;
    return total > 0 ? Math.round((1000 * (total - idle)) / total) / 10 : 0;
  };
}

/** Turns MediaMTX byte counters into rates between two samples. */
export class PathMeter {
  private last = new Map<string, { inB: number; outB: number; at: number }>();

  sample(paths: MtxPath[], now = Date.now()) {
    const out: HeartbeatPath[] = [];
    let inKbps = 0;
    let outKbps = 0;
    const seen = new Set<string>();
    for (const p of paths) {
      if (!STREAM_PATH.test(p.name)) continue;
      seen.add(p.name);
      const inB = p.inboundBytes ?? p.bytesReceived ?? 0;
      const outB = p.outboundBytes ?? p.bytesSent ?? 0;
      const prev = this.last.get(p.name);
      this.last.set(p.name, { inB, outB, at: now });
      const secs = prev ? (now - prev.at) / 1000 : 0;
      const rate = (a: number, b: number) =>
        secs > 0 && a >= b ? Math.round(((a - b) * 8) / 1000 / secs) : 0;
      const bitrateKbps = prev ? rate(inB, prev.inB) : undefined;
      const sentKbps = prev ? rate(outB, prev.outB) : 0;
      inKbps += bitrateKbps ?? 0;
      outKbps += sentKbps;
      out.push({
        path: p.name,
        ready: Boolean(p.ready),
        protocol: protocolOf(p.source?.type),
        tracks: p.tracks ?? [],
        bitrateKbps,
        readers: p.readers?.length ?? 0,
      });
    }
    for (const k of this.last.keys()) if (!seen.has(k)) this.last.delete(k);
    return { paths: out, bandwidthInKbps: inKbps, bandwidthOutKbps: outKbps };
  }
}

export type HeartbeatState = {
  lastOkAt: number | null;
  status: string | null;
  accepting: boolean;
  rejectedInARow: number;
};

/**
 * One heartbeat: report health and live paths, carry out the commands that come back, and enforce
 * the bitrate cap locally (the control plane enforces it too, a heartbeat later).
 */
export class Heartbeat {
  readonly state: HeartbeatState = { lastOkAt: null, status: null, accepting: false, rejectedInARow: 0 };
  intervalSec = 10;
  private acks: string[] = [];
  private overCap = new Map<string, number>();
  private readonly meter = new PathMeter();
  private readonly cpu = cpuSampler();
  private readonly control: ControlPlane;
  private readonly mtx: MediaMtx;
  private readonly caps: Map<string, number>;
  private readonly version: string;
  private readonly recordings: Recordings | null;
  /** Paths this node pulls from another node as an edge (not published here). */
  readonly pulled = new Set<string>();
  private wasReady = new Set<string>();

  constructor(
    control: ControlPlane,
    mtx: MediaMtx,
    caps: Map<string, number>,
    version: string,
    recordings: Recordings | null = null,
  ) {
    this.control = control;
    this.mtx = mtx;
    this.caps = caps;
    this.version = version;
    this.recordings = recordings;
  }

  async tick(now = Date.now()) {
    const raw = await this.mtx.paths();
    const sample = this.meter.sample(raw, now);
    await this.enforceCaps(sample.paths, raw);
    const ready = new Set(sample.paths.filter((p) => p.ready).map((p) => p.path));
    await this.recordings?.ended(
      [...this.wasReady].filter((p) => !ready.has(p)),
      new Date(now),
    );
    this.wasReady = ready;
    let res: Response;
    try {
      ({ body: res } = await this.control.post<Response>("/api/nodes/v1/heartbeat", {
        agentVersion: this.version,
        cpuPercent: this.cpu(),
        bandwidthInKbps: sample.bandwidthInKbps,
        bandwidthOutKbps: sample.bandwidthOutKbps,
        paths: sample.paths,
        acks: this.acks,
      }));
    } catch (err) {
      if (err instanceof ControlPlaneError && err.status === 401) {
        this.state.rejectedInARow += 1;
        log("error", "heartbeat rejected: check NODE_ID and the node key, or the node was revoked", {
          inARow: this.state.rejectedInARow,
        });
        if (this.state.rejectedInARow === REVOKED_AFTER) {
          const n = await this.mtx.kickAllPublishers().catch(() => 0);
          log("error", "no longer trusted by the control plane; disconnected all publishers", {
            publishers: n,
          });
        }
      } else log("warn", "heartbeat failed", { err: String(err) });
      return;
    }
    this.acks = [];
    this.state.rejectedInARow = 0;
    this.state.lastOkAt = now;
    if (res.status !== this.state.status)
      log("info", "node status", { status: res.status, accepting: res.accepting });
    this.state.status = res.status;
    this.state.accepting = res.accepting;
    this.intervalSec = Math.min(Math.max(res.heartbeatIntervalSec || 10, 5), 60);
    for (const c of res.commands) await this.run(c, raw);
  }

  private async run(c: Command, paths: MtxPath[]) {
    try {
      if (c.kind === "KICK" && c.path) {
        await this.mtx.kickPublisher(c.path, paths);
        log("info", "publisher disconnected on request", { path: c.path });
      } else if (c.kind === "KICK_ALL") {
        const n = await this.mtx.kickAllPublishers();
        log("info", "all publishers disconnected on request", { publishers: n });
      } else if (c.kind === "PULL" && c.path && c.source) {
        await this.mtx.pull(c.path, c.source);
        this.pulled.add(c.path);
        log("info", "serving a stream as an edge", { path: c.path });
      } else if (c.kind === "UNPULL" && c.path) {
        await this.mtx.unpull(c.path);
        this.pulled.delete(c.path);
        log("info", "stopped serving a stream as an edge", { path: c.path });
      } else if (c.kind === "PURGE" && c.path) {
        await this.recordings?.purge(c.path, c.before ? new Date(c.before) : new Date());
      }
      // RECORD_ON / RECORD_OFF are no longer sent: a recording node records everything, and the
      // control plane decides what to keep.
      this.acks.push(c.id);
    } catch (err) {
      log("warn", "command failed; will retry", { kind: c.kind, err: String(err) });
    }
  }

  private async enforceCaps(paths: HeartbeatPath[], raw: MtxPath[]) {
    for (const p of paths) {
      if (this.pulled.has(p.path)) continue;
      const cap = this.caps.get(p.path);
      if (!cap || !p.ready || p.bitrateKbps === undefined) continue;
      if (p.bitrateKbps > cap * BITRATE_TOLERANCE) {
        const strikes = (this.overCap.get(p.path) ?? 0) + 1;
        this.overCap.set(p.path, strikes);
        // Two samples in a row, so one burst (a scene change) doesn't cut a stream.
        if (strikes >= 2) {
          await this.mtx.kickPublisher(p.path, raw).catch(() => false);
          this.overCap.delete(p.path);
          log("warn", "publisher over the bitrate cap disconnected", {
            path: p.path,
            kbps: p.bitrateKbps,
            cap,
          });
        }
      } else this.overCap.delete(p.path);
    }
  }
}
