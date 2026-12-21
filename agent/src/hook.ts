import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { ControlPlane } from "./control.ts";
import type { TokenVerifier } from "./jwt.ts";
import { log } from "./log.ts";
import type { Recordings } from "./recordings.ts";

/** What MediaMTX sends its HTTP auth hook. */
export type HookRequest = {
  action: string;
  path: string;
  protocol?: string;
  id?: string | null;
  ip?: string;
  query?: string;
  token?: string;
  user?: string;
  password?: string;
};

const STREAM_PATH = /^live\/[a-z0-9]{8,32}$/;

export type HookDeps = {
  nodeId: string;
  tokens: TokenVerifier;
  control: ControlPlane | null;
  /** Per-path bitrate caps learned from publish authorizations, for local enforcement. */
  caps: Map<string, number>;
  /** Local recordings, when this node records (RECORD=on). */
  recordings?: Recordings;
};

/**
 * Decide one MediaMTX request. Reads are checked locally against the viewer token. Publishes are
 * always asked of the control plane, which checks the stream key and the node's standing; if it
 * can't be reached the publish is refused (fail closed).
 */
export async function decide(req: HookRequest, deps: HookDeps): Promise<boolean> {
  if (!STREAM_PATH.test(req.path)) return false;
  if (req.action === "read" || req.action === "playback") {
    const q = new URLSearchParams(req.query ?? "");
    const token = req.token || q.get("jwt") || q.get("token");
    // A viewer token doesn't open the recordings: downloading one needs a "playback" token.
    return deps.tokens.allows(token, deps.nodeId, req.path, req.action);
  }
  if (req.action !== "publish") return false;
  if (!deps.control) return false;
  try {
    const { body } = await deps.control.post<{
      allow: boolean;
      reason?: string;
      maxBitrateKbps?: number;
      record?: boolean;
    }>("/api/nodes/v1/authorize", {
      action: req.action,
      path: req.path,
      protocol: req.protocol ?? "",
      token: req.token ?? "",
      query: req.query ?? "",
      ip: req.ip ?? "",
      id: req.id ?? null,
    });
    if (body.allow && body.maxBitrateKbps) deps.caps.set(req.path, body.maxBitrateKbps);
    if (body.allow) deps.recordings?.setWanted(req.path, Boolean(body.record));
    if (!body.allow) log("info", "publish refused", { path: req.path, reason: body.reason });
    return Boolean(body.allow);
  } catch (err) {
    log("warn", "publish refused: control plane unavailable", { path: req.path, err: String(err) });
    return false;
  }
}

function secretMatches(header: string | undefined, secret: string) {
  if (!header?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const given = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
  const want = Buffer.from(secret);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The auth hook MediaMTX calls (POST /auth) and a health endpoint (GET /healthz). */
export function startHookServer(
  port: number,
  secret: string,
  deps: HookDeps,
  health: () => Record<string, unknown>,
): Server {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(health()));
        return;
      }
      if (req.method !== "POST" || req.url !== "/auth") {
        res.writeHead(404).end();
        return;
      }
      if (!secretMatches(req.headers.authorization, secret)) {
        res.writeHead(401).end();
        return;
      }
      const input = JSON.parse(await readBody(req)) as HookRequest;
      res.writeHead((await decide(input, deps)) ? 200 : 401).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(port);
  return server;
}
