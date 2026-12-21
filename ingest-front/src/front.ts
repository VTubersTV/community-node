import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { isIP, type Socket } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import type { Duplex } from "node:stream";
import { findCaddyCertificate } from "../../agent/src/certs.ts";
import { log } from "../../agent/src/log.ts";

/**
 * The RTMPS ingest front: the one RTMPS address creators put in their encoders. It holds the
 * certificate for that address, decrypts each encoder connection and passes it, encrypted again, to
 * a healthy streaming node's RTMPS port. It never reads the stream key: the node checks it with
 * VTubers.TV as for any direct publish, and the control plane records which node the stream reached.
 *
 * VTubers.TV staff run it; community node operators don't need it.
 */

type Fetch = typeof fetch;

export type Target = { nodeId: string; host: string; region: string; tier: number };

export type FrontConfig = {
  controlPlaneUrl: string;
  secret: string;
  frontHost: string;
  region: string | null;
  listenPort: number;
  statusPort: number;
  caddyCertDir: string;
  refreshMs: number;
};

export function loadFrontConfig(env: NodeJS.ProcessEnv = process.env): FrontConfig {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is required.`);
    return v;
  };
  const controlPlaneUrl = need("CONTROL_PLANE_URL").replace(/\/$/, "");
  if (!controlPlaneUrl.startsWith("https://") && env.ALLOW_INSECURE_CONTROL_PLANE !== "true")
    throw new Error("CONTROL_PLANE_URL must use https.");
  const secret = need("INGEST_FRONT_SECRET");
  if (secret.length < 32) throw new Error("INGEST_FRONT_SECRET must be at least 32 characters.");
  return {
    controlPlaneUrl,
    secret,
    frontHost: need("FRONT_HOST").toLowerCase(),
    region: env.FRONT_REGION?.trim() || null,
    listenPort: Number(env.LISTEN_PORT ?? 443),
    statusPort: Number(env.STATUS_PORT ?? 9100),
    caddyCertDir: env.CADDY_CERT_DIR?.trim() || "/caddy-data/caddy/certificates",
    refreshMs: Number(env.REFRESH_SEC ?? 10) * 1000,
  };
}

/** Nodes that may take a new encoder, refreshed from the control plane. */
export class TargetList {
  private list: Target[] = [];
  private port = 1936;
  private fetchedAt = 0;
  /** A list older than this is not trusted: nodes in it may be gone or full. */
  static readonly STALE_MS = 120_000;

  private readonly cfg: Pick<FrontConfig, "controlPlaneUrl" | "secret" | "region">;
  private readonly fetchImpl: Fetch;

  constructor(cfg: Pick<FrontConfig, "controlPlaneUrl" | "secret" | "region">, fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
  }

  async refresh(now = Date.now()) {
    const q = this.cfg.region ? `?region=${encodeURIComponent(this.cfg.region)}` : "";
    const res = await this.fetchImpl(`${this.cfg.controlPlaneUrl}/api/nodes/v1/ingest-targets${q}`, {
      headers: { authorization: `Bearer ${this.cfg.secret}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`ingest targets: ${res.status}`);
    const body = (await res.json()) as { port: number; targets: Target[] };
    this.list = body.targets;
    this.port = body.port;
    this.fetchedAt = now;
  }

  /** Current targets; empty when the list hasn't been refreshed recently. */
  current(now = Date.now()) {
    return now - this.fetchedAt > TargetList.STALE_MS ? [] : this.list;
  }

  get nodePort() {
    return this.port;
  }
}

/**
 * The next node to try: one of the best-scoring nodes not tried yet, at random, so new encoders
 * spread across equally good nodes instead of all landing on the first between refreshes.
 */
export function pickTarget(targets: Target[], tried: Set<string>, random = Math.random): Target | null {
  const left = targets.filter((t) => !tried.has(t.nodeId));
  if (!left.length) return null;
  const best = Math.min(...left.map((t) => t.tier));
  const tier = left.filter((t) => t.tier === best);
  return tier[Math.floor(random() * tier.length)] ?? null;
}

type Connect = (host: string, port: number) => Duplex;

/** Encrypted connection to a node's RTMPS port, checked against the node's own certificate. */
export const connectToNode: Connect = (host, port) =>
  tlsConnect({ host, port, servername: isIP(host) ? undefined : host, timeout: 10_000 });

/**
 * Passes one decrypted encoder connection to a node: tries up to `attempts` nodes until one accepts
 * the connection, then pipes both ways until either side closes. The encoder's first bytes wait
 * (paused) until a node is connected, so nothing is lost.
 */
export function handleEncoder(
  client: Duplex,
  opts: { targets: () => Target[]; port: () => number; connect?: Connect; attempts?: number },
): Promise<Target | null> {
  const connect = opts.connect ?? connectToNode;
  const attempts = opts.attempts ?? 3;
  const tried = new Set<string>();
  client.pause();
  return new Promise((resolve) => {
    let done = false;
    const fail = () => {
      if (done) return;
      done = true;
      client.destroy();
      resolve(null);
    };
    client.once("close", () => {
      if (!done) fail();
    });
    const attempt = () => {
      if (done) return;
      const target = tried.size < attempts ? pickTarget(opts.targets(), tried) : null;
      if (!target) {
        log("warn", "no node accepted the encoder", { tried: tried.size });
        return fail();
      }
      tried.add(target.nodeId);
      const upstream = connect(target.host, opts.port());
      // A TLS connection is ready once its handshake (and the node's certificate check) succeeds.
      const ready = (upstream as { encrypted?: boolean }).encrypted ? "secureConnect" : "connect";
      const onError = (err: Error) => {
        upstream.destroy();
        log("warn", "node unreachable", { node: target.nodeId, err: String(err) });
        attempt();
      };
      upstream.once("error", onError);
      upstream.once("timeout", () => onError(new Error("timeout")));
      upstream.once(ready, () => {
        upstream.off("error", onError);
        (upstream as Socket).setTimeout?.(0);
        done = true;
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream.destroy());
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
        log("info", "encoder connected", { node: target.nodeId });
        resolve(target);
      });
    };
    attempt();
  });
}

/** Starts the front: certificate watch, target refresh, the RTMPS listener and /healthz. */
export async function startFront(cfg: FrontConfig, fetchImpl: Fetch = fetch) {
  const targets = new TargetList(cfg, fetchImpl);
  let certDigest: string | null = null;
  let server: TlsServer | null = null;
  let lastError: string | null = null;

  const refresh = async () => {
    try {
      await targets.refresh();
      lastError = null;
    } catch (err) {
      lastError = String(err);
      log("warn", "couldn't refresh ingest targets", { err: lastError });
    }
  };

  // The certificate comes from Caddy (see Caddyfile), renewed there; reload it when it changes.
  const syncCert = () => {
    const found = findCaddyCertificate(cfg.caddyCertDir, cfg.frontHost);
    if (!found) return;
    const cert = readFileSync(found.cert);
    const digest = createHash("sha256").update(cert).digest("hex").slice(0, 12);
    if (digest === certDigest) return;
    const key = readFileSync(found.key);
    if (server) {
      server.setSecureContext({ cert, key });
      log("info", "certificate renewed", { digest });
    } else {
      server = createTlsServer({ cert, key }, (socket) => {
        socket.setKeepAlive(true, 30_000);
        socket.setNoDelay(true);
        void handleEncoder(socket, { targets: () => targets.current(), port: () => targets.nodePort });
      });
      server.on("tlsClientError", () => {});
      server.listen(cfg.listenPort, () => log("info", "RTMPS front listening", { port: cfg.listenPort }));
    }
    certDigest = digest;
  };

  await refresh();
  syncCert();
  const timers = [setInterval(refresh, cfg.refreshMs), setInterval(syncCert, 30_000)];

  const status: HttpServer = createHttpServer((req, res) => {
    if (req.url !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    const n = targets.current().length;
    const ok = Boolean(certDigest) && n > 0;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok, certificate: Boolean(certDigest), targets: n, lastError }));
  });
  status.listen(cfg.statusPort);

  return {
    targets,
    close() {
      timers.forEach(clearInterval);
      status.close();
      (server as TlsServer | null)?.close();
    },
  };
}
