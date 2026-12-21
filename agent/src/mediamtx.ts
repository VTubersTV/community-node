type Fetch = typeof fetch;

export type MtxPath = {
  name: string;
  ready?: boolean;
  source?: { type: string; id: string } | null;
  tracks?: string[];
  inboundBytes?: number;
  outboundBytes?: number;
  bytesReceived?: number;
  bytesSent?: number;
  readers?: Array<{ type: string; id: string }>;
};

/** Control API collection for each kind of publisher, to disconnect it. */
const KICK_ENDPOINT: Record<string, string> = {
  rtmpConn: "rtmpconns",
  rtmpsConn: "rtmpsconns",
  webRTCSession: "webrtcsessions",
};

/** How the publisher connected, in the control plane's terms. */
export function protocolOf(sourceType: string | undefined): string | undefined {
  if (!sourceType) return undefined;
  if (sourceType.startsWith("webRTC")) return "webrtc";
  if (sourceType.startsWith("rtmps")) return "rtmps";
  if (sourceType.startsWith("rtmp")) return "rtmp";
  return sourceType;
}

/** The MediaMTX control API (private to the compose network). */
export class MediaMtx {
  private readonly base: string;
  private readonly fetchImpl: Fetch;
  constructor(base: string, fetchImpl: Fetch = fetch) {
    this.base = base;
    this.fetchImpl = fetchImpl;
  }

  private async call(method: string, path: string, body?: unknown) {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`MediaMTX ${method} ${path}: ${res.status}`);
    const text = await res.text();
    return res.status === 404 || !text ? null : (JSON.parse(text) as unknown);
  }

  async paths(): Promise<MtxPath[]> {
    const out: MtxPath[] = [];
    for (let page = 0; ; page++) {
      const res = (await this.call("GET", `/v3/paths/list?itemsPerPage=200&page=${page}`)) as {
        items?: MtxPath[];
        pageCount?: number;
      } | null;
      out.push(...(res?.items ?? []));
      if (!res || page + 1 >= (res.pageCount ?? 0)) break;
    }
    return out;
  }

  /** Disconnect whoever is publishing to `path`. Returns whether there was a publisher. */
  async kickPublisher(path: string, paths?: MtxPath[]): Promise<boolean> {
    const item = (paths ?? (await this.paths())).find((p) => p.name === path);
    const endpoint = item?.source ? KICK_ENDPOINT[item.source.type] : undefined;
    if (!item?.source || !endpoint) return false;
    await this.call("POST", `/v3/${endpoint}/kick/${item.source.id}`);
    return true;
  }

  async kickAllPublishers(): Promise<number> {
    const paths = await this.paths();
    let n = 0;
    for (const p of paths) if (await this.kickPublisher(p.name, paths)) n++;
    return n;
  }

  /** Point the RTMPS listener at a certificate and key (reloads the listener). */
  async setRtmpsCertificate(certFile: string, keyFile: string) {
    await this.call("PATCH", "/v3/config/global/patch", { rtmpServerCert: certFile, rtmpServerKey: keyFile });
  }
}
