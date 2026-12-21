/** Agent settings, all from environment variables (see community-node/.env.example). */
export type AgentConfig = {
  /** The node id issued when the application was submitted. Empty until then. */
  nodeId: string;
  /** Base URL of the VTubers.TV control plane, e.g. https://vtubers.tv */
  controlPlaneUrl: string;
  /** Where the node's Ed25519 private key is kept (inside the agent's data volume). */
  keyFile: string;
  /** MediaMTX control API, reachable only inside the compose network. */
  mediamtxApiUrl: string;
  /** Port of the auth hook and health endpoint (compose network only, except /healthz via Caddy). */
  listenPort: number;
  /** Password MediaMTX presents to the auth hook. */
  hookSecret: string;
  /** Public hostname, used to find the TLS certificate Caddy obtained for RTMPS. */
  publicHost: string;
  /** Caddy's certificate storage, mounted read-only. */
  caddyCertDir: string;
  /** Shared volume MediaMTX reads the RTMPS certificate and key from. */
  rtmpsCertDir: string;
  /** Record streams locally (only for nodes staff approved to record; others are never asked for recordings). */
  record: boolean;
  /** Where MediaMTX writes recordings (the same volume, mounted in both containers). */
  recordingsDir: string;
  version: string;
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is not set. See .env.example.`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const controlPlaneUrl = required(env, "CONTROL_PLANE_URL").replace(/\/$/, "");
  const url = new URL(controlPlaneUrl);
  if (url.protocol !== "https:" && env.ALLOW_INSECURE_CONTROL_PLANE !== "true")
    throw new Error("CONTROL_PLANE_URL must use https.");
  return {
    nodeId: env.NODE_ID?.trim() ?? "",
    controlPlaneUrl,
    keyFile: env.NODE_KEY_FILE?.trim() || "/data/node.key",
    mediamtxApiUrl: (env.MEDIAMTX_API_URL?.trim() || "http://mediamtx:9997").replace(/\/$/, ""),
    listenPort: Number(env.AGENT_PORT ?? 9000),
    hookSecret: required(env, "AGENT_HOOK_SECRET"),
    publicHost: env.NODE_PUBLIC_HOST?.trim() ?? "",
    caddyCertDir: env.CADDY_CERT_DIR?.trim() || "/caddy-data/caddy/certificates",
    rtmpsCertDir: env.RTMPS_CERT_DIR?.trim() || "/certs",
    record: env.RECORD?.trim() === "on",
    recordingsDir: env.RECORDINGS_DIR?.trim() || "/recordings",
    version: "1.1.0",
  };
}
