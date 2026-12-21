import { createHash, X509Certificate } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { log } from "./log.ts";

type Fetch = typeof fetch;

/** Find the certificate Caddy obtained for `host` (any ACME issuer directory). */
export function findCaddyCertificate(certDir: string, host: string): { cert: string; key: string } | null {
  if (!existsSync(certDir)) return null;
  for (const issuer of readdirSync(certDir)) {
    const dir = join(certDir, issuer, host);
    const cert = join(dir, `${host}.crt`);
    const key = join(dir, `${host}.key`);
    if (existsSync(cert) && existsSync(key) && statSync(cert).size > 0) return { cert, key };
  }
  return null;
}

/** A renewed certificate waits for RTMPS publishers to leave, but never past this close to expiry. */
export const RENEW_ANYWAY_MS = 24 * 3600_000;

/** When the certificate file expires (epoch ms); 0 when it is missing or unreadable. */
export function certificateExpiry(certFile: string) {
  try {
    return new X509Certificate(readFileSync(certFile)).validToDate.getTime();
  } catch {
    return 0;
  }
}

type GlobalConfig = {
  rtmp?: boolean;
  rtmpEncryption?: string;
  rtmpServerCert?: string;
  rtmpServerKey?: string;
};

/**
 * RTMPS uses the same certificate Caddy gets for the node's hostname. MediaMTX starts with RTMP off
 * (it can't start an RTMPS listener without a certificate); this copies Caddy's certificate into the
 * shared volume and switches RTMPS on through the control API. When Caddy renews the certificate, the
 * new one is applied once no RTMPS publisher is connected (reloading the listener would drop them;
 * a hostname's certificate renews weeks before expiry, so there is usually plenty of time to wait). An
 * IP address certificate lasts about six days and renews about two days before expiry, so a node with a
 * stream that never stops would run out: within RENEW_ANYWAY_MS of expiry the new certificate is applied
 * anyway, and connected RTMPS publishers reconnect.
 */
export class RtmpsCertificates {
  private applied: string | null = null;
  private readonly caddyCertDir: string;
  private readonly outDir: string;
  private readonly host: string;
  private readonly mediamtxApiUrl: string;
  private readonly fetchImpl: Fetch;
  private readonly expiryOf: (certFile: string) => number;

  constructor(opts: {
    caddyCertDir: string;
    outDir: string;
    host: string;
    mediamtxApiUrl: string;
    fetchImpl?: Fetch;
    /** Reads a certificate's expiry (epoch ms); tests replace it. */
    expiryOf?: (certFile: string) => number;
  }) {
    this.caddyCertDir = opts.caddyCertDir;
    this.outDir = opts.outDir;
    this.host = opts.host;
    this.mediamtxApiUrl = opts.mediamtxApiUrl;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.expiryOf = opts.expiryOf ?? certificateExpiry;
  }

  private async api(method: string, path: string, body?: unknown) {
    const res = await this.fetchImpl(`${this.mediamtxApiUrl}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`MediaMTX ${method} ${path}: ${res.status}`);
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }

  /** Returns true when RTMPS is on with the current certificate. */
  async sync(rtmpsPublishers: number, now = Date.now()): Promise<boolean> {
    const found = findCaddyCertificate(this.caddyCertDir, this.host);
    if (!found) return false;
    const digest = createHash("sha256").update(readFileSync(found.cert)).digest("hex").slice(0, 12);
    const cert = join(this.outDir, `rtmps-${digest}.crt`);
    const key = join(this.outDir, `rtmps-${digest}.key`);
    const config = (await this.api("GET", "/v3/config/global/get")) as GlobalConfig;
    const active = config.rtmp && config.rtmpEncryption === "strict" && config.rtmpServerCert === cert;
    if (active) {
      this.applied = digest;
      return true;
    }
    // A renewed certificate waits until nobody is publishing over RTMPS, unless the one in use is about
    // to expire; a fresh start doesn't wait.
    const running = Boolean(config.rtmp && config.rtmpServerCert);
    const expiring = running && this.expiryOf(config.rtmpServerCert!) - now < RENEW_ANYWAY_MS;
    if (running && rtmpsPublishers > 0 && !expiring) return true;
    if (!existsSync(cert)) copyFileSync(found.cert, cert);
    if (!existsSync(key)) copyFileSync(found.key, key);
    await this.api("PATCH", "/v3/config/global/patch", {
      rtmp: true,
      rtmpEncryption: "strict",
      rtmpServerCert: cert,
      rtmpServerKey: key,
    });
    for (const f of readdirSync(this.outDir))
      if (/^rtmps-[0-9a-f]{12}\.(crt|key)$/.test(f) && !f.startsWith(`rtmps-${digest}.`))
        rmSync(join(this.outDir, f), { force: true });
    log("info", running ? "RTMPS certificate renewed" : "RTMPS enabled", {
      digest,
      ...(running && rtmpsPublishers > 0 ? { reconnecting: rtmpsPublishers } : {}),
    });
    this.applied = digest;
    return true;
  }

  get appliedDigest() {
    return this.applied;
  }
}
